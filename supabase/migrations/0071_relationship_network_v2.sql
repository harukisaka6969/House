-- 人間関係ネットワーク v2（0070 の改修）。
--   1. 会った記録の重複判定に場所を加える（日付+精度+参加者集合+正規化した場所。null は null とだけ同じ）
--   2. intimacy は「主観的な近さ」だけを表す。会う頻度は記録から計算する（network_relationship_stats）
--   3. 親密度の履歴 network_relationship_history（intimacy が変わるとトリガーで1行追加）
--   4. 関係ごとの知り合った時期・経緯（first_met / first_met_precision / how_met）
--   5. network_upsert_person に p_tags（既存の tags に重複なしで追加）
-- 「今日」は日本時間で数える（DBのタイムゾーンはUTC）。

-- ---------------------------------------------------------------------------
-- 共通ヘルパー
-- ---------------------------------------------------------------------------
create or replace function network_today()
returns date
language sql
stable
set search_path = public, pg_temp
as $$
  select (now() at time zone 'Asia/Tokyo')::date;
$$;

-- 精度に合わせて日付を切り詰める（month → 1日, year → 1月1日）
create or replace function network_date_trunc(d date, prec text)
returns date
language sql
immutable
set search_path = public, pg_temp
as $$
  select case prec
    when 'month' then date_trunc('month', d)::date
    when 'year' then date_trunc('year', d)::date
    else d
  end;
$$;

-- その精度の期間の最終日（2024年5月 → 2024-05-31、2019年 → 2019-12-31）
create or replace function network_period_end(d date, prec text)
returns date
language sql
immutable
set search_path = public, pg_temp
as $$
  select case prec
    when 'month' then (date_trunc('month', d) + interval '1 month' - interval '1 day')::date
    when 'year' then (date_trunc('year', d) + interval '1 year' - interval '1 day')::date
    else d
  end;
$$;

-- tags に重複なしで追加する（前後の空白を除き、正規化して同じものは足さない。順序は既存→追加順）
create or replace function network_merge_tags(existing text[], additions text[])
returns text[]
language plpgsql
immutable
set search_path = public, pg_temp
as $$
declare
  result text[] := coalesce(existing, '{}');
  t text;
begin
  foreach t in array coalesce(additions, '{}') loop
    t := btrim(t);
    continue when network_norm(t) is null;
    continue when exists (select 1 from unnest(result) e where network_norm(e) = network_norm(t));
    result := result || t;
  end loop;
  return result;
end;
$$;

-- ---------------------------------------------------------------------------
-- 4. 関係ごとの知り合った時期・経緯
-- ---------------------------------------------------------------------------
alter table network_relationships
  add column if not exists first_met date,
  add column if not exists first_met_precision text,
  add column if not exists how_met text;

alter table network_relationships drop constraint if exists network_relationships_first_met_precision_check;
alter table network_relationships add constraint network_relationships_first_met_precision_check
  check (first_met_precision in ('day', 'month', 'year'));
alter table network_relationships drop constraint if exists network_relationships_first_met_pair;
alter table network_relationships add constraint network_relationships_first_met_pair
  check ((first_met is null) = (first_met_precision is null));

-- 0070 の正規化トリガーに first_met の切り詰めを足す
create or replace function network_relationships_normalize()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
declare
  tmp uuid;
begin
  if new.person_a_id = new.person_b_id then
    raise exception '同じ人同士の関係は登録できません';
  end if;
  if new.person_a_id > new.person_b_id then
    tmp := new.person_a_id;
    new.person_a_id := new.person_b_id;
    new.person_b_id := tmp;
  end if;
  if new.first_met is null then
    new.first_met_precision := null;
  else
    new.first_met_precision := coalesce(new.first_met_precision, 'day');
    new.first_met := network_date_trunc(new.first_met, new.first_met_precision);
  end if;
  if tg_op = 'UPDATE' then
    new.updated_at := now();
  end if;
  return new;
end;
$$;

-- ---------------------------------------------------------------------------
-- 3. 親密度の履歴
-- ---------------------------------------------------------------------------
create table if not exists network_relationship_history (
  id uuid primary key default gen_random_uuid(),
  relationship_id uuid not null references network_relationships(id) on delete cascade,
  -- いつ時点の親密度か。精度に合わせて保存時に切り詰める
  as_of date not null,
  as_of_precision text not null default 'day' check (as_of_precision in ('day', 'month', 'year')),
  intimacy smallint not null check (intimacy between 1 and 5),
  note text,
  created_at timestamptz not null default now()
);
create index if not exists network_relationship_history_rel_idx on network_relationship_history (relationship_id, as_of);

create or replace function network_relationship_history_normalize()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
begin
  new.as_of := network_date_trunc(new.as_of, new.as_of_precision);
  return new;
end;
$$;

drop trigger if exists network_relationship_history_normalize on network_relationship_history;
create trigger network_relationship_history_normalize before insert or update on network_relationship_history
  for each row execute function network_relationship_history_normalize();

-- intimacy が設定・変更されたら履歴を1行足す（アプリからの編集でも、関数経由でも同じ）。
-- 「いつ時点か」は network_upsert_relationship がトランザクション内の設定
-- network.as_of / network.as_of_precision / network.history_note で渡す。無ければ今日（日本時間）。
-- 最新の履歴と同じ時点（as_of と精度が同じ）での変更は、行を増やさずその行を書き換える
-- （1日に何度か直しても推移は1行。直前の時点の値に戻したなら、その行は消す）。
-- intimacy を null（不明）に戻した変更は履歴に残さない。
create or replace function network_relationships_log_intimacy()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
declare
  prec text;
  d date;
  nt text;
  latest network_relationship_history;
  prev_intimacy smallint;
begin
  if new.intimacy is null then
    return null;
  end if;
  if tg_op = 'UPDATE' and new.intimacy is not distinct from old.intimacy then
    return null;
  end if;
  prec := coalesce(nullif(current_setting('network.as_of_precision', true), ''), 'day');
  d := network_date_trunc(coalesce(nullif(current_setting('network.as_of', true), '')::date, network_today()), prec);
  nt := nullif(current_setting('network.history_note', true), '');

  select * into latest from network_relationship_history
  where relationship_id = new.id
  order by as_of desc, created_at desc
  limit 1;

  if latest.id is not null and latest.as_of = d and latest.as_of_precision = prec then
    select h.intimacy into prev_intimacy from network_relationship_history h
    where h.relationship_id = new.id and h.id <> latest.id
    order by h.as_of desc, h.created_at desc
    limit 1;
    if prev_intimacy = new.intimacy then
      delete from network_relationship_history where id = latest.id;
    else
      update network_relationship_history set intimacy = new.intimacy, note = nt where id = latest.id;
    end if;
    return null;
  end if;

  insert into network_relationship_history (relationship_id, as_of, as_of_precision, intimacy, note)
  values (new.id, d, prec, new.intimacy, nt);
  return null;
end;
$$;

drop trigger if exists network_relationships_log_intimacy on network_relationships;
create trigger network_relationships_log_intimacy after insert or update of intimacy on network_relationships
  for each row execute function network_relationships_log_intimacy();

-- 既にある関係の現在値を履歴の起点として入れておく
insert into network_relationship_history (relationship_id, as_of, as_of_precision, intimacy, note)
select r.id, (r.created_at at time zone 'Asia/Tokyo')::date, 'day', r.intimacy, '履歴機能の追加前から登録されていた値'
from network_relationships r
where r.intimacy is not null
  and not exists (select 1 from network_relationship_history h where h.relationship_id = r.id);

-- ---------------------------------------------------------------------------
-- 表示用の「知り合った経緯」: 遥希との関係の how_met を優先し、無ければ people.how_met
-- ---------------------------------------------------------------------------
create or replace function network_how_met(p_person_id uuid)
returns text
language sql
stable
set search_path = public, pg_temp
as $$
  select coalesce(
    (select nullif(btrim(r.how_met), '')
       from network_relationships r
       join network_people s on s.is_self and s.id in (r.person_a_id, r.person_b_id)
      where p_person_id in (r.person_a_id, r.person_b_id) and p_person_id <> s.id
      limit 1),
    (select p.how_met from network_people p where p.id = p_person_id)
  );
$$;

create or replace function network_candidates_json(p_ids uuid[])
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', p.id, 'name', p.name, 'name_kana', p.name_kana, 'nickname', p.nickname,
    'group_name', p.group_name, 'tags', p.tags, 'how_met', network_how_met(p.id)
  ) order by p.created_at), '[]'::jsonb)
  from network_people p where p.id = any(p_ids);
$$;

create or replace function network_search_people(p_query text)
returns table (id uuid, name text, name_kana text, nickname text, aliases text[], group_name text, how_met text, is_self boolean)
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select p.id, p.name, p.name_kana, p.nickname, p.aliases, p.group_name, network_how_met(p.id), p.is_self
  from network_people p
  where network_norm(p_query) is not null
    and (
      network_norm(p.name) like '%' || network_norm(p_query) || '%'
      or network_norm(p.name_kana) like '%' || network_norm(p_query) || '%'
      or network_norm(p.nickname) like '%' || network_norm(p_query) || '%'
      or exists (select 1 from unnest(p.aliases) a where network_norm(a) like '%' || network_norm(p_query) || '%')
    )
  order by p.name;
$$;

-- ---------------------------------------------------------------------------
-- 5. network_upsert_person に p_tags を追加（照合規則は 0070 と同じ）
-- ---------------------------------------------------------------------------
drop function if exists network_upsert_person(text, text, text, text, text, text, uuid, boolean);

create or replace function network_upsert_person(
  p_name text,
  p_name_kana text default null,
  p_nickname text default null,
  p_group_name text default null,
  p_how_met text default null,
  p_notes text default null,
  p_id uuid default null,
  p_force_create boolean default false,
  p_tags text[] default null
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  k_name text := network_norm(p_name);
  weak_keys text[];
  strong_ids uuid[];
  weak_ids uuid[];
  name_ids uuid[];
  target uuid;
  cur network_people;
  new_id uuid;
begin
  if k_name is null then
    raise exception 'name は必須です';
  end if;
  if p_id is not null and coalesce(p_force_create, false) then
    raise exception 'p_id と p_force_create は同時に指定できません';
  end if;

  if p_id is not null then
    target := p_id;
    if not exists (select 1 from network_people where id = p_id) then
      raise exception 'id % の人は存在しません', p_id;
    end if;
  elsif coalesce(p_force_create, false) then
    target := null;
  else
    select array_agg(r.id) into strong_ids from network_resolve(p_name) r;

    if strong_ids is not null and cardinality(strong_ids) = 1 then
      target := strong_ids[1];
    elsif strong_ids is not null and cardinality(strong_ids) > 1 then
      select array_agg(p.id) into name_ids from network_people p
      where p.id = any(strong_ids) and network_norm(p.name) = k_name;
      if name_ids is not null and cardinality(name_ids) = 1 then
        target := name_ids[1];
      else
        return jsonb_build_object('status', 'ambiguous', 'reason', 'multiple_matches', 'input', p_name,
          'candidates', network_candidates_json(strong_ids));
      end if;
    else
      weak_keys := array_remove(array[network_norm(p_name_kana), network_norm(p_nickname)], null);
      if cardinality(weak_keys) > 0 then
        select array_agg(p.id) into weak_ids
        from network_people p
        where network_norm(p.name_kana) = any(weak_keys)
           or network_norm(p.nickname) = any(weak_keys)
           or network_norm(p.name) = any(weak_keys)
           or exists (select 1 from unnest(p.aliases) a where network_norm(a) = any(weak_keys));
      end if;
      if weak_ids is not null then
        return jsonb_build_object('status', 'ambiguous', 'reason', 'weak_match', 'input', p_name,
          'candidates', network_candidates_json(weak_ids));
      end if;
      target := null;
    end if;
  end if;

  if target is null then
    insert into network_people (name, name_kana, nickname, group_name, how_met, notes, tags)
    values (
      btrim(p_name), nullif(btrim(p_name_kana), ''), nullif(btrim(p_nickname), ''),
      coalesce(nullif(btrim(p_group_name), ''), 'その他'), nullif(btrim(p_how_met), ''), nullif(btrim(p_notes), ''),
      network_merge_tags('{}', p_tags)
    )
    returning id into new_id;
    return jsonb_build_object('status', 'created', 'id', new_id, 'name', btrim(p_name));
  end if;

  select * into cur from network_people where id = target;
  update network_people set
    name_kana = coalesce(nullif(btrim(p_name_kana), ''), name_kana),
    nickname = coalesce(nullif(btrim(p_nickname), ''), nickname),
    group_name = case when is_self then group_name else coalesce(nullif(btrim(p_group_name), ''), group_name) end,
    how_met = coalesce(nullif(btrim(p_how_met), ''), how_met),
    notes = coalesce(nullif(btrim(p_notes), ''), notes),
    tags = network_merge_tags(tags, p_tags),
    aliases = case
      when network_norm(p_name) = network_norm(cur.name)
        or exists (select 1 from unnest(cur.aliases) a where network_norm(a) = network_norm(p_name))
      then aliases
      else aliases || btrim(p_name)
    end
  where id = target;
  return jsonb_build_object('status', 'updated', 'id', target, 'name', cur.name);
end;
$$;

-- ---------------------------------------------------------------------------
-- 3/4. network_upsert_relationship に時期・経緯・履歴の引数を追加
--   p_type        新規作成時は必須。更新時は null なら変更しない
--   p_as_of       intimacy が「いつ時点」の値か（default 今日=日本時間）。p_as_of_precision で精度
--   p_first_met   知り合った時期（p_first_met_precision で精度）。null は変更しない
--   p_how_met     知り合った経緯。null は変更しない
--   p_history_note 履歴の行に付けるメモ（なぜ変わったか など）
-- 履歴の扱い（戻り値の history: added / past_added / none）:
--   intimacy が変わったときだけ履歴に残す（トリガー。同じ時点の変更は1行にまとめる）。
--   p_as_of が既存の履歴の最新より前なら「過去の値の追記」とみなし、履歴だけ足して現在値は変えない。
-- ---------------------------------------------------------------------------
drop function if exists network_upsert_relationship(text, text, text, integer, text);

create or replace function network_upsert_relationship(
  p_name_a text,
  p_name_b text,
  p_type text default null,
  p_intimacy integer default null,
  p_notes text default null,
  p_as_of date default null,
  p_as_of_precision text default 'day',
  p_first_met date default null,
  p_first_met_precision text default 'day',
  p_how_met text default null,
  p_history_note text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  ra record;
  rb record;
  ambiguous jsonb := '[]'::jsonb;
  created_people jsonb := '[]'::jsonb;
  pa uuid;
  pb uuid;
  cur network_relationships;
  rel_id uuid;
  aprec text := coalesce(nullif(btrim(p_as_of_precision), ''), 'day');
  fprec text := coalesce(nullif(btrim(p_first_met_precision), ''), 'day');
  asof date;
  latest date;
  typ text := nullif(btrim(p_type), '');
  history text := 'none';
  was_insert boolean := false;
begin
  if p_intimacy is not null and (p_intimacy < 1 or p_intimacy > 5) then
    raise exception 'intimacy は 1〜5 か null です';
  end if;
  if aprec not in ('day', 'month', 'year') or fprec not in ('day', 'month', 'year') then
    raise exception 'precision は day / month / year のいずれかです';
  end if;
  asof := network_date_trunc(coalesce(p_as_of, network_today()), aprec);

  -- まず読み取りだけで両者を確認し、曖昧なら一切書き込まない
  select * into ra from network_resolve_one(p_name_a, false);
  select * into rb from network_resolve_one(p_name_b, false);
  if ra.candidates is not null then
    ambiguous := ambiguous || jsonb_build_object('input', p_name_a, 'candidates', ra.candidates);
  end if;
  if rb.candidates is not null then
    ambiguous := ambiguous || jsonb_build_object('input', p_name_b, 'candidates', rb.candidates);
  end if;
  if jsonb_array_length(ambiguous) > 0 then
    return jsonb_build_object('status', 'ambiguous', 'ambiguous', ambiguous);
  end if;

  -- 新規作成になるのに type が無いなら、人も作らずにエラーにする
  if ra.person_id is not null and rb.person_id is not null then
    select * into cur from network_relationships
    where person_a_id = least(ra.person_id, rb.person_id) and person_b_id = greatest(ra.person_id, rb.person_id);
  end if;
  if cur.id is null and typ is null then
    raise exception 'type は新規作成時は必須です';
  end if;

  if ra.person_id is null then
    select * into ra from network_resolve_one(p_name_a, true);
    created_people := created_people || jsonb_build_object('id', ra.person_id, 'name', btrim(p_name_a));
  end if;
  if rb.person_id is null then
    select * into rb from network_resolve_one(p_name_b, true);
    created_people := created_people || jsonb_build_object('id', rb.person_id, 'name', btrim(p_name_b));
  end if;
  if ra.person_id = rb.person_id then
    raise exception '「%」と「%」は同じ人です', p_name_a, p_name_b;
  end if;
  pa := least(ra.person_id, rb.person_id);
  pb := greatest(ra.person_id, rb.person_id);

  perform set_config('network.as_of', asof::text, true);
  perform set_config('network.as_of_precision', aprec, true);
  perform set_config('network.history_note', coalesce(btrim(p_history_note), ''), true);

  if cur.id is null then
    insert into network_relationships (person_a_id, person_b_id, type, intimacy, notes, first_met, first_met_precision, how_met)
    values (
      pa, pb, typ, p_intimacy, nullif(btrim(p_notes), ''),
      p_first_met, case when p_first_met is null then null else fprec end, nullif(btrim(p_how_met), '')
    )
    returning id into rel_id;
    was_insert := true;
    history := case when p_intimacy is null then 'none' else 'added' end;
  else
    rel_id := cur.id;
    select max(as_of) into latest from network_relationship_history where relationship_id = rel_id;

    if p_intimacy is not null and latest is not null and asof < latest then
      -- 過去の時点の値: 履歴にだけ足す（同じ時点・同じ値が既にあれば足さない）
      if not exists (
        select 1 from network_relationship_history
        where relationship_id = rel_id and as_of = asof and as_of_precision = aprec and intimacy = p_intimacy
      ) then
        insert into network_relationship_history (relationship_id, as_of, as_of_precision, intimacy, note)
        values (rel_id, asof, aprec, p_intimacy, nullif(btrim(p_history_note), ''));
        history := 'past_added';
      end if;
      update network_relationships set
        type = coalesce(typ, type),
        notes = coalesce(nullif(btrim(p_notes), ''), notes),
        first_met = case when p_first_met is null then first_met else p_first_met end,
        first_met_precision = case when p_first_met is null then first_met_precision else fprec end,
        how_met = coalesce(nullif(btrim(p_how_met), ''), how_met)
      where id = rel_id;
    else
      update network_relationships set
        type = coalesce(typ, type),
        intimacy = coalesce(p_intimacy, intimacy),
        notes = coalesce(nullif(btrim(p_notes), ''), notes),
        first_met = case when p_first_met is null then first_met else p_first_met end,
        first_met_precision = case when p_first_met is null then first_met_precision else fprec end,
        how_met = coalesce(nullif(btrim(p_how_met), ''), how_met)
      where id = rel_id;
      if p_intimacy is not null and p_intimacy is distinct from cur.intimacy then
        history := 'added';
      end if;
    end if;
  end if;

  perform set_config('network.as_of', '', true);
  perform set_config('network.as_of_precision', '', true);
  perform set_config('network.history_note', '', true);

  return jsonb_build_object(
    'status', case when was_insert then 'created' else 'updated' end,
    'id', rel_id,
    'history', history,
    'created_people', created_people
  );
end;
$$;

-- ---------------------------------------------------------------------------
-- 1. network_add_meeting: 重複判定に場所を加える
--   同じ日付（精度で切り詰めた後）・同じ精度・同じ参加者集合・同じ場所（正規化後。null は null とだけ同じ）
--   の記録があれば追記（appended）。場所が違えば同じ日・同じメンツでも別記録。
-- ---------------------------------------------------------------------------
create or replace function network_add_meeting(
  p_date date,
  p_date_precision text default 'day',
  p_place text default null,
  p_title text default null,
  p_episode text default null,
  p_participants text[] default '{}',
  p_self_attended boolean default true
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  prec text := coalesce(nullif(btrim(p_date_precision), ''), 'day');
  d date;
  nm text;
  r record;
  self_id uuid;
  self_att boolean := coalesce(p_self_attended, true);
  ambiguous jsonb := '[]'::jsonb;
  created_people jsonb := '[]'::jsonb;
  pids uuid[] := '{}';
  existing uuid;
  ep text := nullif(btrim(p_episode), '');
  new_id uuid;
begin
  if p_date is null then
    raise exception 'date は必須です';
  end if;
  if prec not in ('day', 'month', 'year') then
    raise exception 'date_precision は day / month / year のいずれかです';
  end if;
  d := network_date_trunc(p_date, prec);
  select id into self_id from network_people where is_self;

  -- 1周目: 読み取りだけで全員を確認
  foreach nm in array coalesce(p_participants, '{}') loop
    continue when network_norm(nm) is null;
    select * into r from network_resolve_one(nm, false);
    if r.candidates is not null then
      ambiguous := ambiguous || jsonb_build_object('input', nm, 'candidates', r.candidates);
    end if;
  end loop;
  if jsonb_array_length(ambiguous) > 0 then
    return jsonb_build_object('status', 'ambiguous', 'ambiguous', ambiguous);
  end if;

  -- 2周目: 未登録の人を作成しつつ id を集める
  foreach nm in array coalesce(p_participants, '{}') loop
    continue when network_norm(nm) is null;
    select * into r from network_resolve_one(nm, true);
    if r.created then
      created_people := created_people || jsonb_build_object('id', r.person_id, 'name', btrim(nm));
    end if;
    if r.person_id = self_id then
      self_att := true;
    elsif not (r.person_id = any(pids)) then
      pids := pids || r.person_id;
    end if;
  end loop;

  if cardinality(pids) = 0 then
    raise exception '遥希以外の参加者が1人以上必要です';
  end if;

  -- 重複判定: 同じ日付・精度・場所で、参加者集合が完全に一致する記録
  select m.id into existing
  from network_meetings m
  where m.date = d and m.date_precision = prec
    and network_norm(m.place) is not distinct from network_norm(p_place)
    and (select array_agg(mp.person_id order by mp.person_id) from network_meeting_participants mp where mp.meeting_id = m.id)
        = (select array_agg(x order by x) from unnest(pids) x)
  order by m.created_at
  limit 1;

  if existing is not null then
    update network_meetings set
      episode = case
        when ep is null then episode
        when episode is null or btrim(episode) = '' then ep
        when position(ep in episode) > 0 then episode
        else episode || E'\n\n' || ep
      end,
      self_attended = self_attended or self_att
    where id = existing;
    return jsonb_build_object('status', 'appended', 'id', existing, 'created_people', created_people);
  end if;

  insert into network_meetings (date, date_precision, place, title, episode, self_attended)
  values (
    d, prec, nullif(btrim(p_place), ''),
    coalesce(nullif(btrim(p_title), ''), nullif(btrim(p_place), ''), '会った記録'),
    ep, self_att
  )
  returning id into new_id;
  insert into network_meeting_participants (meeting_id, person_id)
  select new_id, x from unnest(pids) x;

  return jsonb_build_object('status', 'created', 'id', new_id, 'created_people', created_people);
end;
$$;

-- ---------------------------------------------------------------------------
-- 2. 会う頻度（記録からの計算）
-- 関係ごとに、対象になる記録から
--   last_met / last_met_precision : 最後に会った記録の日付と精度
--   meetings_12m                  : 直近12か月に会った回数
--   meetings_total                : 全期間の回数
--   stale                         : intimacy 4以上なのに365日以上会っていない（記録が1件も無いときは false）
-- 対象: 遥希との関係 → 相手が参加していて self_attended=true の記録
--       他人同士     → 2人とも参加している記録
-- 日付の精度が粗い記録は「その期間の最終日」に会ったとみなす（2024年5月 → 2024-05-31）。
-- 未来の日付の記録は数えない。p_today は省略時 今日（日本時間）。
-- ---------------------------------------------------------------------------
create or replace function network_relationship_stats(p_today date default null)
returns table (
  relationship_id uuid,
  last_met date,
  last_met_precision text,
  meetings_12m integer,
  meetings_total integer,
  stale boolean
)
language sql
stable
set search_path = public, pg_temp
as $$
  with t as (
    select coalesce(p_today, network_today()) as today
  ),
  s as (
    select id from network_people where is_self
  ),
  pair_meetings as (
    -- 他人同士: 同じ記録に参加している2人の組
    select least(x.person_id, y.person_id) as a, greatest(x.person_id, y.person_id) as b, x.meeting_id
    from network_meeting_participants x
    join network_meeting_participants y on y.meeting_id = x.meeting_id and x.person_id < y.person_id
    where x.person_id not in (select id from s) and y.person_id not in (select id from s)
    union
    -- 遥希との組: 遥希が居合わせた記録の参加者
    select least(s.id, mp.person_id), greatest(s.id, mp.person_id), mp.meeting_id
    from network_meeting_participants mp
    join network_meetings m on m.id = mp.meeting_id and m.self_attended
    cross join s
    where mp.person_id <> s.id
  ),
  rel_meetings as (
    select r.id as rid, m.date, m.date_precision, network_period_end(m.date, m.date_precision) as pend
    from network_relationships r
    join pair_meetings pm on pm.a = r.person_a_id and pm.b = r.person_b_id
    join network_meetings m on m.id = pm.meeting_id
    where m.date <= (select today from t)
  ),
  last as (
    select distinct on (rid) rid, date, date_precision, pend
    from rel_meetings
    order by rid, pend desc, date desc
  ),
  counts as (
    select rid,
      count(*) filter (where pend >= ((select today from t) - interval '12 months')::date)::integer as c12,
      count(*)::integer as total
    from rel_meetings
    group by rid
  )
  select r.id,
    l.date,
    l.date_precision,
    coalesce(c.c12, 0),
    coalesce(c.total, 0),
    coalesce(r.intimacy >= 4 and l.pend is not null and (select today from t) - l.pend >= 365, false)
  from network_relationships r
  left join last l on l.rid = r.id
  left join counts c on c.rid = r.id;
$$;

-- ---------------------------------------------------------------------------
-- 権限: 0070 と同じく anon / authenticated からは何もできないようにする
-- ---------------------------------------------------------------------------
alter table network_relationship_history enable row level security;
revoke all on network_relationship_history from anon, authenticated;
grant select, insert, update, delete on network_relationship_history to service_role;

-- network_* 関数はすべて public / anon / authenticated から EXECUTE を外す（新規作成分も含めて漏れなく）
do $$
declare
  f regprocedure;
begin
  for f in
    select p.oid::regprocedure from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname like 'network\_%'
  loop
    execute format('revoke execute on function %s from public, anon, authenticated', f);
  end loop;
end $$;

-- アプリ（service_role）が直接使うもの。トリガー内から呼ぶヘルパーも含む
-- （トリガー関数は書き込んだロールの権限で動くため）。
grant execute on function network_today() to service_role;
grant execute on function network_date_trunc(date, text) to service_role;
grant execute on function network_period_end(date, text) to service_role;
grant execute on function network_relationship_stats(date) to service_role;
