-- 0070_relationship_network.sql の関数・制約・権限の検証。
-- ローカルDB（0001〜0070適用済み）で実行する。全体をトランザクションで包み最後にROLLBACKするので
-- データは残らない。本番では実行しないこと。
--   psql -v ON_ERROR_STOP=1 -d <localdb> -f supabase/tests/network_functions.test.sql
begin;

create or replace function pg_temp.assert(cond boolean, msg text) returns void language plpgsql as $$
begin
  if cond is distinct from true then raise exception 'ASSERT FAILED: %', msg; end if;
end $$;

do $$
declare
  r jsonb;
  taro uuid; hanako uuid; taro2 uuid; self_id uuid; mid uuid; rel uuid; n int; failed boolean;
begin
  select id into self_id from network_people where is_self;
  perform pg_temp.assert(self_id is not null, 'self row exists');

  -- 正規化 ---------------------------------------------------------------
  perform pg_temp.assert(network_norm('ﾀﾅｶ　タロウ') = 'たなかたろう', 'norm: halfwidth kana + fullwidth space');
  perform pg_temp.assert(network_norm(' Tanaka  Taro ') = 'tanakataro', 'norm: latin');
  perform pg_temp.assert(network_norm('  ') is null, 'norm: blank -> null');

  -- network_upsert_person -------------------------------------------------
  r := network_upsert_person('田中 太郎', 'たなか たろう', 'タロ', '慶應', 'ゼミ', null);
  perform pg_temp.assert(r->>'status' = 'created', 'person created: ' || r::text);
  taro := (r->>'id')::uuid;

  r := network_upsert_person('田中太郎', null, null, null, null, 'メモ追加');
  perform pg_temp.assert(r->>'status' = 'updated' and (r->>'id')::uuid = taro, 'matched by name: ' || r::text);
  perform pg_temp.assert((select notes from network_people where id = taro) = 'メモ追加', 'notes updated');
  perform pg_temp.assert((select group_name from network_people where id = taro) = '慶應', 'null arg keeps group');
  perform pg_temp.assert((select how_met from network_people where id = taro) = 'ゼミ', 'null arg keeps how_met');

  -- 名前としてカナを渡しても強い一致（既存の name_kana と一致）
  r := network_upsert_person('タナカ タロウ');
  perform pg_temp.assert(r->>'status' = 'updated' and (r->>'id')::uuid = taro, 'name arg matched existing kana: ' || r::text);
  perform pg_temp.assert((select 'タナカ タロウ' = any(aliases) from network_people where id = taro), 'different spelling appended to aliases');
  -- 2回目は aliases に重複追加しない
  perform network_upsert_person('タナカ タロウ');
  perform pg_temp.assert((select cardinality(aliases) from network_people where id = taro) = 1, 'alias not duplicated');

  -- ニックネームだけ一致 → 弱い一致で登録しない
  r := network_upsert_person('佐藤 花子', 'さとう はなこ', 'ハナ', '仕事', null, null);
  hanako := (r->>'id')::uuid;
  r := network_upsert_person('鈴木 花', null, 'ハナ', null, null, null);
  perform pg_temp.assert(r->>'status' = 'ambiguous' and r->>'reason' = 'weak_match', 'nickname-only -> weak_match: ' || r::text);
  perform pg_temp.assert(not exists (select 1 from network_people where name = '鈴木 花'), 'weak match wrote nothing');
  -- 別人として強制作成
  r := network_upsert_person('鈴木 花', null, 'ハナ', 'カナダ', null, null, null, true);
  perform pg_temp.assert(r->>'status' = 'created', 'force create: ' || r::text);

  -- 同姓同名を強制作成 → 以後その名前は曖昧
  r := network_upsert_person('田中 太郎', null, null, '仕事', null, null, null, true);
  taro2 := (r->>'id')::uuid;
  r := network_upsert_person('田中太郎');
  perform pg_temp.assert(r->>'status' = 'ambiguous' and r->>'reason' = 'multiple_matches'
    and jsonb_array_length(r->'candidates') = 2, 'same name twice -> ambiguous: ' || r::text);
  -- p_id で明示更新
  r := network_upsert_person('田中太郎', null, null, null, '前職の同僚', null, taro2);
  perform pg_temp.assert(r->>'status' = 'updated' and (r->>'id')::uuid = taro2, 'update by p_id');

  -- self はグループを変えられない
  perform network_upsert_person('遥希', null, null, '仕事', null, null);
  perform pg_temp.assert((select group_name from network_people where is_self) = '自分', 'self group unchanged');
  perform pg_temp.assert((select count(*) from network_people where is_self) = 1, 'still one self');

  -- network_upsert_relationship -------------------------------------------
  r := network_upsert_relationship('佐藤花子', '遥希', '同僚', 3, null);
  perform pg_temp.assert(r->>'status' = 'created', 'rel created: ' || r::text);
  rel := (r->>'id')::uuid;
  -- 逆順で再登録 → 同じ行を更新、intimacy null は既存を維持
  r := network_upsert_relationship('ハルキ', 'さとう はなこ', '友人', null, '飲み仲間');
  perform pg_temp.assert(r->>'status' = 'updated' and (r->>'id')::uuid = rel, 'reverse pair updates same row: ' || r::text);
  perform pg_temp.assert((select intimacy from network_relationships where id = rel) = 3, 'null intimacy keeps value');
  perform pg_temp.assert((select type from network_relationships where id = rel) = '友人', 'type updated');
  perform pg_temp.assert((select person_a_id < person_b_id from network_relationships where id = rel), 'stored ordered');

  -- 曖昧な名前を含むと何も書かない（未登録の人も作らない）
  select count(*) into n from network_people;
  r := network_upsert_relationship('田中太郎', '山田 一郎', '友人', 2, null);
  perform pg_temp.assert(r->>'status' = 'ambiguous', 'rel ambiguous: ' || r::text);
  perform pg_temp.assert((select count(*) from network_people) = n, 'ambiguous rel created nobody');
  -- idを名前の代わりに渡せる。未登録の人は作成される
  r := network_upsert_relationship(taro::text, '山田 一郎', '友人', 2, null);
  perform pg_temp.assert(r->>'status' = 'created' and jsonb_array_length(r->'created_people') = 1, 'rel by uuid + create missing: ' || r::text);
  perform pg_temp.assert((select group_name from network_people where name = '山田 一郎') = 'その他', 'auto-created person group');

  -- intimacy 範囲外はエラー
  failed := false;
  begin
    perform network_upsert_relationship('佐藤花子', '山田 一郎', '友人', 6, null);
  exception when others then failed := true;
  end;
  perform pg_temp.assert(failed, 'intimacy 6 rejected');

  -- 同一人物同士はエラー
  failed := false;
  begin
    perform network_upsert_relationship('佐藤花子', 'さとう はなこ', '友人', 1, null);
  exception when others then failed := true;
  end;
  perform pg_temp.assert(failed, 'self-pair rejected');

  -- 直接INSERTでも a-b / b-a の重複は弾かれる
  failed := false;
  begin
    insert into network_relationships (person_a_id, person_b_id, type)
    select person_b_id, person_a_id, 'x' from network_relationships where id = rel;
  exception when unique_violation then failed := true;
  end;
  perform pg_temp.assert(failed, 'reverse duplicate insert rejected');

  -- network_add_meeting ----------------------------------------------------
  r := network_add_meeting('2024-05-03', 'day', '渋谷', '飲み会', '久しぶりに集合', array['佐藤花子', '山田 一郎', '遥希'], false);
  perform pg_temp.assert(r->>'status' = 'created', 'meeting created: ' || r::text);
  mid := (r->>'id')::uuid;
  perform pg_temp.assert((select self_attended from network_meetings where id = mid), 'self in participants -> self_attended true');
  perform pg_temp.assert((select count(*) from network_meeting_participants where meeting_id = mid) = 2, 'self not stored as participant');

  -- 同じ日・同じ参加者（順不同・表記ゆれ）→ 追記
  r := network_add_meeting('2024-05-03', 'day', null, '二次会', 'カラオケ', array['山田一郎', 'サトウ ハナコ'], true);
  perform pg_temp.assert(r->>'status' = 'appended' and (r->>'id')::uuid = mid, 'same day same people -> appended: ' || r::text);
  perform pg_temp.assert((select episode from network_meetings where id = mid) = E'久しぶりに集合\n\nカラオケ', 'episode appended');
  -- 同じ文は2重に追記しない
  perform network_add_meeting('2024-05-03', 'day', null, null, 'カラオケ', array['山田一郎', 'サトウ ハナコ']);
  perform pg_temp.assert((select episode from network_meetings where id = mid) = E'久しぶりに集合\n\nカラオケ', 'same episode not duplicated');

  -- 参加者が違えば別記録
  r := network_add_meeting('2024-05-03', 'day', '渋谷', '飲み会', null, array['佐藤花子']);
  perform pg_temp.assert(r->>'status' = 'created' and (r->>'id')::uuid <> mid, 'different participants -> new');

  -- 精度で日付を切り詰める・他人同士の記録
  r := network_add_meeting('2019-08-17', 'month', 'バンクーバー', 'キャンプ', null, array['鈴木 花', '山田 一郎'], false);
  perform pg_temp.assert((select date from network_meetings where id = (r->>'id')::uuid) = '2019-08-01', 'month precision truncates');
  perform pg_temp.assert(not (select self_attended from network_meetings where id = (r->>'id')::uuid), 'others-only meeting');
  r := network_add_meeting('2019-11-30', 'year', null, '何か', null, array['鈴木 花']);
  perform pg_temp.assert((select date from network_meetings where id = (r->>'id')::uuid) = '2019-01-01', 'year precision truncates');

  -- 曖昧な参加者 → 何も書かない
  select count(*) into n from network_meetings;
  r := network_add_meeting('2024-06-01', 'day', null, 'ランチ', null, array['田中太郎', '新しい人']);
  perform pg_temp.assert(r->>'status' = 'ambiguous', 'meeting ambiguous');
  perform pg_temp.assert((select count(*) from network_meetings) = n, 'ambiguous meeting wrote nothing');
  perform pg_temp.assert(not exists (select 1 from network_people where name = '新しい人'), 'ambiguous meeting created nobody');

  -- 遥希だけの記録はエラー
  failed := false;
  begin
    perform network_add_meeting('2024-06-01', 'day', null, 'ひとり', null, array['遥希']);
  exception when others then failed := true;
  end;
  perform pg_temp.assert(failed, 'self-only meeting rejected');

  -- 不正な精度
  failed := false;
  begin
    perform network_add_meeting('2024-06-01', 'week', null, 'x', null, array['佐藤花子']);
  exception when others then failed := true;
  end;
  perform pg_temp.assert(failed, 'invalid precision rejected');

  -- network_save_meeting（アプリ用）----------------------------------------
  mid := network_save_meeting(null, '2024-07-07', 'day', '自宅', '七夕', null, true, array[hanako, self_id, hanako]);
  perform pg_temp.assert((select count(*) from network_meeting_participants where meeting_id = mid) = 1, 'save_meeting dedupes and drops self');
  perform network_save_meeting(mid, '2024-07-07', 'day', '自宅', '七夕', 'そうめん', false, array[taro, taro2]);
  perform pg_temp.assert((select count(*) from network_meeting_participants where meeting_id = mid and person_id in (taro, taro2)) = 2, 'save_meeting replaces participants');

  -- 検索 -----------------------------------------------------------------
  perform pg_temp.assert((select count(*) from network_search_people('田中')) = 2, 'search by name finds both taros');
  perform pg_temp.assert((select count(*) from network_search_people('ﾀﾅｶ')) = 1, 'search by kana (halfwidth katakana)');
  perform pg_temp.assert((select count(*) from network_search_people('haruki')) = 1, 'search alias');

  -- 人を消すと関係・参加も消える
  delete from network_people where id = hanako;
  perform pg_temp.assert(not exists (select 1 from network_relationships where id = rel), 'cascade rel');

  raise notice 'network function tests: ALL PASSED';
end $$;

-- 権限: anon / authenticated からはテーブルも関数も使えない ------------------------
do $$
declare
  t text; f text;
begin
  foreach t in array array['network_people','network_relationships','network_meetings','network_meeting_participants'] loop
    if has_table_privilege('anon', t, 'select') or has_table_privilege('authenticated', t, 'select')
       or has_table_privilege('anon', t, 'insert') or has_table_privilege('authenticated', t, 'insert') then
      raise exception 'ASSERT FAILED: % readable/writable by anon/authenticated', t;
    end if;
    if not (select relrowsecurity from pg_class where oid = t::regclass) then
      raise exception 'ASSERT FAILED: RLS off on %', t;
    end if;
    if not has_table_privilege('service_role', t, 'select') then
      raise exception 'ASSERT FAILED: service_role cannot read %', t;
    end if;
  end loop;
  for f in select p.oid::regprocedure::text from pg_proc p join pg_namespace n on n.oid = p.pronamespace
           where n.nspname = 'public' and p.proname like 'network\_%' loop
    if has_function_privilege('anon', f, 'execute') or has_function_privilege('authenticated', f, 'execute') then
      raise exception 'ASSERT FAILED: % executable by anon/authenticated', f;
    end if;
  end loop;
  raise notice 'network privilege tests: ALL PASSED';
end $$;

-- service_role として実際に読み書きできる（アプリ経路）、anon は拒否される
set local role service_role;
insert into network_people (name, name_kana) values ('サービス 確認', 'さーびす');
select network_save_meeting(null, current_date, 'day', null, '確認', null, true,
  array[(select id from network_people where name = 'サービス 確認')]);
reset role;
set local role anon;
do $$
begin
  begin
    perform 1 from network_people;
    raise exception 'ASSERT FAILED: anon could read network_people';
  exception when insufficient_privilege then null;
  end;
  begin
    perform network_upsert_person('x');
    raise exception 'ASSERT FAILED: anon could execute network_upsert_person';
  exception when insufficient_privilege then null;
  end;
  raise notice 'anon denial tests: ALL PASSED';
end $$;
reset role;

rollback;
