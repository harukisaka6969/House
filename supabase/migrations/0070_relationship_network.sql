-- 人間関係ネットワーク（遥希専用）。
--
-- 0049 の people / person_aliases は世帯共有（アリサも見られる）の名寄せ台帳なので流用しない。
-- ここで作る network_* は遥希だけが見られる前提のデータで、
--   * アプリからは service role キー経由のサーバーAPI（遥希のセッション以外は403）でのみ読み書きする
--   * anon / authenticated キーからは、RLS（ポリシー無し）に加えて権限そのものをREVOKEして完全に遮断する
--   * Claudeのチャットからの自動登録は、下の network_* 関数を postgres ロールで呼ぶ（SQL実行）
-- という3経路だけを想定している。

-- ---------------------------------------------------------------------------
-- 共通: 名前照合用の正規化
-- NFKC（全角英数→半角、半角カナ→全角）→ カタカナをひらがなへ → 空白・中黒・ピリオド除去 → 小文字化。
-- 「ハルキ」「はるき」「ﾊﾙｷ」、「Tanaka Taro」「tanakataro」を同一視する。
-- ---------------------------------------------------------------------------
create or replace function network_norm(t text)
returns text
language sql
immutable
set search_path = public, pg_temp
as $$
  select nullif(
    lower(
      regexp_replace(
        translate(
          normalize(coalesce(t, ''), NFKC),
          'ァアィイゥウェエォオカガキギクグケゲコゴサザシジスズセゼソゾタダチヂッツヅテデトドナニヌネノハバパヒビピフブプヘベペホボポマミムメモャヤュユョヨラリルレロヮワヰヱヲンヴヵヶ',
          'ぁあぃいぅうぇえぉおかがきぎくぐけげこごさざしじすずせぜそぞただちぢっつづてでとどなにぬねのはばぱひびぴふぶぷへべぺほぼぽまみむめもゃやゅゆょよらりるれろゎわゐゑをんゔゕゖ'
        ),
        '[[:space:]・･.]', '', 'g'
      )
    ),
    ''
  );
$$;

create or replace function network_touch_updated_at()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

-- ---------------------------------------------------------------------------
-- network_people
-- ---------------------------------------------------------------------------
create table if not exists network_people (
  id uuid primary key default gen_random_uuid(),
  name text not null check (btrim(name) <> ''),
  name_kana text,
  nickname text,
  -- 照合用の別表記（英語名・旧姓・あだ名の別バリエーションなど）。network_* 関数の名前解決にも使う。
  aliases text[] not null default '{}',
  -- 色分けに使う主グループ（"group"はSQLの予約語なのでgroup_name）。
  group_name text not null default 'その他' check (btrim(group_name) <> ''),
  -- 主グループ以外の所属（慶應かつ仕事、など）。
  tags text[] not null default '{}',
  how_met text,
  notes text,
  -- 中心ノード（遥希本人）。部分ユニーク索引で1行に限定する。
  is_self boolean not null default false,
  -- 世帯共有の人物台帳（0049 people）との対応。今はUI無し。
  linked_person_id uuid references people(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index if not exists network_people_single_self on network_people (is_self) where is_self;
create index if not exists network_people_name_norm_idx on network_people (network_norm(name));
create index if not exists network_people_kana_norm_idx on network_people (network_norm(name_kana));
create index if not exists network_people_nick_norm_idx on network_people (network_norm(nickname));
create index if not exists network_people_group_idx on network_people (group_name);
create index if not exists network_people_linked_idx on network_people (linked_person_id);

drop trigger if exists network_people_touch on network_people;
create trigger network_people_touch before update on network_people
  for each row execute function network_touch_updated_at();

-- ---------------------------------------------------------------------------
-- network_relationships
-- 1ペア1行。保存時にトリガーで person_a_id < person_b_id へ並べ替えるので、
-- INSERT側はどちらの順で入れてもよく、a-b / b-a の重複は一意制約で弾かれる。
-- ---------------------------------------------------------------------------
create table if not exists network_relationships (
  id uuid primary key default gen_random_uuid(),
  person_a_id uuid not null references network_people(id) on delete cascade,
  person_b_id uuid not null references network_people(id) on delete cascade,
  type text not null check (btrim(type) <> ''),
  -- 1〜5。null = 不明。
  intimacy smallint check (intimacy between 1 and 5),
  notes text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint network_relationships_ordered check (person_a_id < person_b_id),
  constraint network_relationships_pair_key unique (person_a_id, person_b_id)
);
create index if not exists network_relationships_b_idx on network_relationships (person_b_id);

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
  if tg_op = 'UPDATE' then
    new.updated_at := now();
  end if;
  return new;
end;
$$;

drop trigger if exists network_relationships_normalize on network_relationships;
create trigger network_relationships_normalize before insert or update on network_relationships
  for each row execute function network_relationships_normalize();

-- ---------------------------------------------------------------------------
-- network_meetings / network_meeting_participants
-- 遥希は参加者テーブルには入れない。遥希が居合わせたかどうかは self_attended で持つ
-- （他人同士の出来事も記録できるようにするため）。
-- date は date_precision に合わせて保存時に切り詰める（month → 1日, year → 1月1日）。
-- ---------------------------------------------------------------------------
create table if not exists network_meetings (
  id uuid primary key default gen_random_uuid(),
  date date not null,
  date_precision text not null default 'day' check (date_precision in ('day', 'month', 'year')),
  place text,
  title text not null check (btrim(title) <> ''),
  episode text,
  self_attended boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists network_meetings_date_idx on network_meetings (date desc);

create or replace function network_meetings_normalize()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
begin
  if new.date_precision = 'month' then
    new.date := date_trunc('month', new.date)::date;
  elsif new.date_precision = 'year' then
    new.date := date_trunc('year', new.date)::date;
  end if;
  if tg_op = 'UPDATE' then
    new.updated_at := now();
  end if;
  return new;
end;
$$;

drop trigger if exists network_meetings_normalize on network_meetings;
create trigger network_meetings_normalize before insert or update on network_meetings
  for each row execute function network_meetings_normalize();

create table if not exists network_meeting_participants (
  meeting_id uuid not null references network_meetings(id) on delete cascade,
  person_id uuid not null references network_people(id) on delete cascade,
  primary key (meeting_id, person_id)
);
create index if not exists network_meeting_participants_person_idx on network_meeting_participants (person_id);

-- 中心ノード（遥希本人）。構造上必要な1行だけを入れる。
insert into network_people (name, name_kana, nickname, aliases, group_name, is_self)
select '坂 遥希', 'さか はるき', 'ハルキ', array['遥希', 'Haruki', '自分'], '自分', true
where not exists (select 1 from network_people where is_self);

-- ---------------------------------------------------------------------------
-- 名前解決（内部用）
-- 入力がUUIDならそのidの人、そうでなければ name / name_kana / nickname / aliases の
-- いずれかと正規化後に完全一致する人を返す。部分一致はしない（勝手な名寄せを防ぐ）。
-- ---------------------------------------------------------------------------
create or replace function network_resolve(p_name text)
returns setof network_people
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  k text := network_norm(p_name);
begin
  if k is null then
    return;
  end if;
  if btrim(p_name) ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    return query select * from network_people where id = btrim(p_name)::uuid;
    return;
  end if;
  return query
    select * from network_people p
    where network_norm(p.name) = k
       or network_norm(p.name_kana) = k
       or network_norm(p.nickname) = k
       or exists (select 1 from unnest(p.aliases) a where network_norm(a) = k)
    order by p.created_at;
end;
$$;

-- 候補一覧のJSON表現（曖昧なときに返す）
create or replace function network_candidates_json(p_ids uuid[])
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', p.id, 'name', p.name, 'name_kana', p.name_kana, 'nickname', p.nickname,
    'group_name', p.group_name, 'how_met', p.how_met
  ) order by p.created_at), '[]'::jsonb)
  from network_people p where p.id = any(p_ids);
$$;

-- 名前を1人に解決する。0人なら作成（p_create=true のとき）、2人以上なら null と候補を返す。
create or replace function network_resolve_one(p_name text, p_create boolean, out person_id uuid, out created boolean, out candidates jsonb)
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  ids uuid[];
begin
  created := false;
  candidates := null;
  select array_agg(r.id) into ids from network_resolve(p_name) r;
  if ids is null or cardinality(ids) = 0 then
    if not p_create then
      person_id := null;
      return;
    end if;
    if network_norm(p_name) is null then
      raise exception '名前が空です';
    end if;
    insert into network_people (name) values (btrim(p_name)) returning id into person_id;
    created := true;
  elsif cardinality(ids) = 1 then
    person_id := ids[1];
  else
    person_id := null;
    candidates := network_candidates_json(ids);
  end if;
end;
$$;

-- ---------------------------------------------------------------------------
-- 検索（チャットから「追加する前に既存の人を探す」用。部分一致）
-- ---------------------------------------------------------------------------
create or replace function network_search_people(p_query text)
returns table (id uuid, name text, name_kana text, nickname text, aliases text[], group_name text, how_met text, is_self boolean)
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select p.id, p.name, p.name_kana, p.nickname, p.aliases, p.group_name, p.how_met, p.is_self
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
-- network_upsert_person
-- 既存の人の name / name_kana / nickname / aliases と（正規化後に）照合する。
--   強い一致: 引数 name が、既存の name / name_kana / nickname / aliases のどれかと一致
--   弱い一致: 引数 name_kana か nickname だけが一致（同じ読み・同じあだ名の別人がありうる）
-- 判定:
--   強い一致が1人 → その人を更新
--   強い一致が複数 → name が完全一致する人がちょうど1人ならその人を更新、それ以外は候補を返す（登録しない）
--   強い一致0・弱い一致あり → 登録せず候補を返す（reason=weak_match）
--   どれとも一致しない → 作成
-- 候補から選び直すときは p_id（その人を更新）、別人として作るときは p_force_create=true を渡す。
-- 更新時、null の引数は「変更しない」。既存と違う name は上書きせず aliases に足す。
-- 戻り値: {"status": "created"|"updated", "id": ...} または {"status": "ambiguous", "reason": ..., "candidates": [...]}
-- ---------------------------------------------------------------------------
create or replace function network_upsert_person(
  p_name text,
  p_name_kana text default null,
  p_nickname text default null,
  p_group_name text default null,
  p_how_met text default null,
  p_notes text default null,
  p_id uuid default null,
  p_force_create boolean default false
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
    insert into network_people (name, name_kana, nickname, group_name, how_met, notes)
    values (
      btrim(p_name), nullif(btrim(p_name_kana), ''), nullif(btrim(p_nickname), ''),
      coalesce(nullif(btrim(p_group_name), ''), 'その他'), nullif(btrim(p_how_met), ''), nullif(btrim(p_notes), '')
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
-- network_upsert_relationship
-- 2人を名前で解決（いなければ group_name='その他' で作成）し、ペアを正規化して upsert。
-- どちらかが曖昧なら何も書き込まずに候補を返す。
-- 更新時、p_intimacy / p_notes が null なら既存値を保つ。
-- ---------------------------------------------------------------------------
create or replace function network_upsert_relationship(
  p_name_a text,
  p_name_b text,
  p_type text,
  p_intimacy integer default null,
  p_notes text default null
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
  rel_id uuid;
  was_insert boolean;
begin
  if network_norm(p_type) is null then
    raise exception 'type は必須です';
  end if;
  if p_intimacy is not null and (p_intimacy < 1 or p_intimacy > 5) then
    raise exception 'intimacy は 1〜5 か null です';
  end if;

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

  insert into network_relationships (person_a_id, person_b_id, type, intimacy, notes)
  values (ra.person_id, rb.person_id, btrim(p_type), p_intimacy, nullif(btrim(p_notes), ''))
  on conflict (person_a_id, person_b_id) do update set
    type = excluded.type,
    intimacy = coalesce(excluded.intimacy, network_relationships.intimacy),
    notes = coalesce(excluded.notes, network_relationships.notes)
  returning id, (xmax = 0) into rel_id, was_insert;

  return jsonb_build_object(
    'status', case when was_insert then 'created' else 'updated' end,
    'id', rel_id,
    'created_people', created_people
  );
end;
$$;

-- ---------------------------------------------------------------------------
-- network_add_meeting
-- 参加者を名前で解決（いなければ作成）して記録する。参加者に遥希本人が含まれていたら
-- 参加者からは外して self_attended=true として扱う。
-- 同じ日付（精度で切り詰めた後）・同じ精度・同じ参加者集合の記録が既にあれば新規作成せず、
-- episode を追記（同じ文が既に入っていれば追記しない）。self_attended は OR、place は空なら補完。
-- 誰か1人でも曖昧なら何も書き込まずに候補を返す。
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
  d := case prec when 'month' then date_trunc('month', p_date)::date
                 when 'year' then date_trunc('year', p_date)::date
                 else p_date end;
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

  -- 重複判定: 同じ日付・精度で、参加者集合が完全に一致する記録
  select m.id into existing
  from network_meetings m
  where m.date = d and m.date_precision = prec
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
      self_attended = self_attended or self_att,
      place = coalesce(place, nullif(btrim(p_place), ''))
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
-- アプリ（サーバーAPI, service role）からの会った記録の保存。参加者をidで受け取り、
-- 記録と参加者の入れ替えを1トランザクションで行う。p_id が null なら新規作成。
-- ---------------------------------------------------------------------------
create or replace function network_save_meeting(
  p_id uuid,
  p_date date,
  p_date_precision text,
  p_place text,
  p_title text,
  p_episode text,
  p_self_attended boolean,
  p_participant_ids uuid[]
)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  mid uuid := p_id;
  self_id uuid;
  pids uuid[];
begin
  select id into self_id from network_people where is_self;
  select coalesce(array_agg(distinct x), '{}') into pids from unnest(coalesce(p_participant_ids, '{}')) x where x is distinct from self_id;
  if cardinality(pids) = 0 then
    raise exception '遥希以外の参加者が1人以上必要です';
  end if;
  if mid is null then
    insert into network_meetings (date, date_precision, place, title, episode, self_attended)
    values (p_date, coalesce(p_date_precision, 'day'), nullif(btrim(p_place), ''), btrim(p_title), nullif(btrim(p_episode), ''), coalesce(p_self_attended, true))
    returning id into mid;
  else
    update network_meetings set
      date = p_date, date_precision = coalesce(p_date_precision, 'day'), place = nullif(btrim(p_place), ''),
      title = btrim(p_title), episode = nullif(btrim(p_episode), ''), self_attended = coalesce(p_self_attended, true)
    where id = mid;
    if not found then
      raise exception 'meeting % は存在しません', mid;
    end if;
    delete from network_meeting_participants where meeting_id = mid;
  end if;
  insert into network_meeting_participants (meeting_id, person_id) select mid, x from unnest(pids) x;
  return mid;
end;
$$;

-- ---------------------------------------------------------------------------
-- 権限: 遥希以外（anon / authenticated = 公開キー経由）からは何もできないようにする
-- ---------------------------------------------------------------------------
alter table network_people enable row level security;
alter table network_relationships enable row level security;
alter table network_meetings enable row level security;
alter table network_meeting_participants enable row level security;

revoke all on network_people, network_relationships, network_meetings, network_meeting_participants from anon, authenticated;
grant select, insert, update, delete on network_people, network_relationships, network_meetings, network_meeting_participants to service_role;

revoke execute on function network_norm(text) from public, anon, authenticated;
revoke execute on function network_touch_updated_at() from public, anon, authenticated;
revoke execute on function network_relationships_normalize() from public, anon, authenticated;
revoke execute on function network_meetings_normalize() from public, anon, authenticated;
revoke execute on function network_resolve(text) from public, anon, authenticated;
revoke execute on function network_candidates_json(uuid[]) from public, anon, authenticated;
revoke execute on function network_resolve_one(text, boolean) from public, anon, authenticated;
revoke execute on function network_search_people(text) from public, anon, authenticated;
revoke execute on function network_upsert_person(text, text, text, text, text, text, uuid, boolean) from public, anon, authenticated;
revoke execute on function network_upsert_relationship(text, text, text, integer, text) from public, anon, authenticated;
revoke execute on function network_add_meeting(date, text, text, text, text, text[], boolean) from public, anon, authenticated;
revoke execute on function network_save_meeting(uuid, date, text, text, text, text, boolean, uuid[]) from public, anon, authenticated;

grant execute on function network_norm(text) to service_role;
grant execute on function network_search_people(text) to service_role;
grant execute on function network_save_meeting(uuid, date, text, text, text, text, boolean, uuid[]) to service_role;
