-- 0070_relationship_network.sql / 0071_relationship_network_v2.sql / 0072_network_rename_person.sql の関数・制約・権限の検証。
-- ローカルDB（0001〜0072適用済み）で実行する。全体をトランザクションで包み最後にROLLBACKするので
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

  -- 同じ日・同じ参加者（順不同・表記ゆれ）・同じ場所（表記ゆれ）→ 追記
  r := network_add_meeting('2024-05-03', 'day', ' 渋谷 ', '二次会', 'カラオケ', array['山田一郎', 'サトウ ハナコ'], true);
  perform pg_temp.assert(r->>'status' = 'appended' and (r->>'id')::uuid = mid, 'same day same people same place -> appended: ' || r::text);
  perform pg_temp.assert((select episode from network_meetings where id = mid) = E'久しぶりに集合\n\nカラオケ', 'episode appended');
  -- 同じ文は2重に追記しない
  perform network_add_meeting('2024-05-03', 'day', '渋谷', null, 'カラオケ', array['山田一郎', 'サトウ ハナコ']);
  perform pg_temp.assert((select episode from network_meetings where id = mid) = E'久しぶりに集合\n\nカラオケ', 'same episode not duplicated');
  -- 同じ日・同じメンツでも場所が違えば別記録（ランチ@渋谷 と 夜飲み@恵比寿）
  r := network_add_meeting('2024-05-03', 'day', '恵比寿', '夜飲み', null, array['佐藤花子', '山田 一郎']);
  perform pg_temp.assert(r->>'status' = 'created' and (r->>'id')::uuid <> mid, 'different place -> new: ' || r::text);
  -- 場所 null は場所 null とだけ同じ
  r := network_add_meeting('2024-05-03', 'day', null, '電話', 'a', array['佐藤花子', '山田 一郎']);
  perform pg_temp.assert(r->>'status' = 'created' and (r->>'id')::uuid <> mid, 'null place is not 渋谷: ' || r::text);
  r := network_add_meeting('2024-05-03', 'day', '  ', null, 'b', array['佐藤花子', '山田 一郎']);
  perform pg_temp.assert(r->>'status' = 'appended', 'blank place = null place -> appended: ' || r::text);
  perform pg_temp.assert((select place from network_meetings where id = mid) = '渋谷', 'place of first meeting kept');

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

-- 0071: tags / 関係の時期・経緯 / 親密度の履歴 / 頻度の計算 ------------------------------
do $$
declare
  r jsonb;
  self_id uuid; ken uuid; mai uuid; rel uuid; rel2 uuid; rel3 uuid; n int; failed boolean; st record;
begin
  select id into self_id from network_people where is_self;

  -- tags: 重複なし（表記ゆれも同一視）で追加。null は変更しない
  r := network_upsert_person('木村 健', 'きむら けん', null, '趣味', null, null, p_tags => array['ボルダリング', ' ', 'ボルダリング']);
  ken := (r->>'id')::uuid;
  perform pg_temp.assert((select tags from network_people where id = ken) = array['ボルダリング'], 'tags on create deduped');
  perform network_upsert_person('木村 健', p_tags => array['ﾎﾞﾙﾀﾞﾘﾝｸﾞ', '乗馬']);
  perform pg_temp.assert((select tags from network_people where id = ken) = array['ボルダリング', '乗馬'], 'tags appended without dup: '
    || (select tags::text from network_people where id = ken));
  perform network_upsert_person('木村 健', null, null, null, null, 'メモ');
  perform pg_temp.assert((select cardinality(tags) from network_people where id = ken) = 2, 'null tags keeps tags');

  -- 関係: 新規作成時に type は必須（人も作らない）
  failed := false;
  begin
    perform network_upsert_relationship('遥希', '誰か 新人');
  exception when others then failed := true;
  end;
  perform pg_temp.assert(failed, 'type required on create');
  perform pg_temp.assert(not exists (select 1 from network_people where name = '誰か 新人'), 'no person created when type missing');

  -- 関係: 作成時の intimacy は履歴の1行目になる（as_of は精度で切り詰め）
  r := network_upsert_relationship('遥希', '木村 健', '友人', 3, null,
    p_as_of => '2020-04-15', p_as_of_precision => 'year',
    p_first_met => '2019-06-20', p_first_met_precision => 'month', p_how_met => 'ボルダリングジムで隣の壁', p_history_note => '最初');
  perform pg_temp.assert(r->>'status' = 'created' and r->>'history' = 'added', 'rel with history created: ' || r::text);
  rel := (r->>'id')::uuid;
  perform pg_temp.assert((select count(*) from network_relationship_history where relationship_id = rel) = 1, 'one history row');
  perform pg_temp.assert((select as_of = '2020-01-01' and as_of_precision = 'year' and intimacy = 3 and note = '最初'
    from network_relationship_history where relationship_id = rel), 'history row truncated by precision');
  perform pg_temp.assert((select first_met = '2019-06-01' and first_met_precision = 'month' and how_met = 'ボルダリングジムで隣の壁'
    from network_relationships where id = rel), 'first_met truncated, how_met saved');

  -- 同じ intimacy → 履歴は増えない。type null は変更しない、first_met/how_met も null は変更しない
  r := network_upsert_relationship('木村健', 'ハルキ', null, 3, 'メモ');
  perform pg_temp.assert(r->>'history' = 'none', 'same intimacy -> no history: ' || r::text);
  perform pg_temp.assert((select type = '友人' and first_met = '2019-06-01' and how_met is not null and notes = 'メモ'
    from network_relationships where id = rel), 'null args keep type/first_met/how_met');

  -- 変更 → 今日（日本時間）付けで履歴が増え、現在値も変わる
  r := network_upsert_relationship('遥希', '木村 健', null, 5);
  perform pg_temp.assert(r->>'history' = 'added', 'changed intimacy -> history added: ' || r::text);
  perform pg_temp.assert((select intimacy from network_relationships where id = rel) = 5, 'current intimacy updated');
  perform pg_temp.assert((select max(as_of) from network_relationship_history where relationship_id = rel) = network_today(), 'as_of default today (JST)');

  -- 同じ日にもう一度変える → 行は増えず今日の行が書き換わる。直前の値に戻すと今日の行は消える
  r := network_upsert_relationship('遥希', '木村 健', null, 4, null, p_history_note => '言い直し');
  perform pg_temp.assert(r->>'history' = 'added', 'same-day change reported: ' || r::text);
  perform pg_temp.assert((select count(*) from network_relationship_history where relationship_id = rel) = 2, 'same-day change merged');
  perform pg_temp.assert((select intimacy = 4 and note = '言い直し' from network_relationship_history where relationship_id = rel and as_of = network_today()), 'same-day row rewritten');
  perform network_upsert_relationship('遥希', '木村 健', null, 3);
  perform pg_temp.assert((select count(*) from network_relationship_history where relationship_id = rel) = 1, 'revert to previous value removes same-day row');
  perform network_upsert_relationship('遥希', '木村 健', null, 5);
  perform pg_temp.assert((select count(*) from network_relationship_history where relationship_id = rel) = 2, 'back to 5');

  -- 最新より前の時点 → 履歴にだけ追加、現在値は変えない。同じものは2重に入れない
  r := network_upsert_relationship('遥希', '木村 健', null, 4, null, p_as_of => '2023-06-10', p_as_of_precision => 'month');
  perform pg_temp.assert(r->>'history' = 'past_added', 'past as_of -> past_added: ' || r::text);
  perform pg_temp.assert((select intimacy from network_relationships where id = rel) = 5, 'past value does not change current');
  r := network_upsert_relationship('遥希', '木村 健', null, 4, null, p_as_of => '2023-06-25', p_as_of_precision => 'month');
  perform pg_temp.assert(r->>'history' = 'none', 'same past value not duplicated: ' || r::text);
  perform pg_temp.assert((select count(*) from network_relationship_history where relationship_id = rel) = 3, 'three history rows');

  -- 不正な精度
  failed := false;
  begin
    perform network_upsert_relationship('遥希', '木村 健', null, 4, null, p_as_of_precision => 'week');
  exception when others then failed := true;
  end;
  perform pg_temp.assert(failed, 'invalid as_of precision rejected');

  -- 表示用の経緯: 遥希との関係の how_met を優先
  perform pg_temp.assert((select how_met from network_search_people('木村')) = 'ボルダリングジムで隣の壁', 'search shows relationship how_met');
  r := network_upsert_person('松本 舞', 'まつもと まい', 'マイ', '趣味', 'ピアノ教室', null);
  mai := (r->>'id')::uuid;
  perform pg_temp.assert((select how_met from network_search_people('松本')) = 'ピアノ教室', 'falls back to people.how_met');
  r := network_upsert_person('木村 健', null, 'マイ', null, null, null, p_force_create => true);
  perform pg_temp.assert(r->>'status' = 'created', 'force create for candidates check');
  r := network_upsert_person('木村 健');
  perform pg_temp.assert(r->>'status' = 'ambiguous' and r->'candidates'->0->>'how_met' = 'ボルダリングジムで隣の壁',
    'candidates show relationship how_met: ' || r::text);

  -- 頻度の計算（今日を 2026-12-09 に固定）---------------------------------------
  -- 遥希―木村（intimacy 5）: 遥希が居合わせた 2025年（年精度 → 2025-12-31 扱い）だけ
  perform network_add_meeting('2025-03-01', 'year', 'ジム', 'セッション', null, array[ken::text]);
  -- 遥希がいなかった記録は遥希との線に数えない
  perform network_add_meeting('2026-11-01', 'day', 'ジム', '2人で', null, array[ken::text, mai::text], false);
  -- 未来の記録は数えない
  perform network_add_meeting('2027-01-10', 'day', 'ジム', '予定', null, array[ken::text]);
  select * into st from network_relationship_stats('2026-12-09') s where s.relationship_id = rel;
  perform pg_temp.assert(st.last_met = '2025-01-01' and st.last_met_precision = 'year', 'self edge last_met: ' || st::text);
  perform pg_temp.assert(st.meetings_12m = 1 and st.meetings_total = 1, 'year-precision counted within 12m by period end: ' || st::text);
  perform pg_temp.assert(not st.stale, 'not stale (period end 2025-12-31 is < 365 days ago)');
  -- 1年後から見ると stale
  select * into st from network_relationship_stats('2027-01-05') s where s.relationship_id = rel;
  perform pg_temp.assert(st.stale and st.meetings_12m = 0 and st.meetings_total = 1, 'stale from 2027-01-05 (2025 is outside 12m, future meeting 2027-01-10 not yet counted): ' || st::text);

  -- 他人同士（木村―松本, intimacy 4）: 2人とも参加した記録だけ。遥希の在不在は問わない
  r := network_upsert_relationship(ken::text, mai::text, '友人', 4);
  rel2 := (r->>'id')::uuid;
  select * into st from network_relationship_stats('2026-12-09') s where s.relationship_id = rel2;
  perform pg_temp.assert(st.last_met = '2026-11-01' and st.meetings_12m = 1 and st.meetings_total = 1 and not st.stale, 'others edge: ' || st::text);
  select * into st from network_relationship_stats('2028-01-01') s where s.relationship_id = rel2;
  perform pg_temp.assert(st.stale, 'others edge stale after a year');

  -- 遥希―松本（intimacy 4）: 遥希がいた記録が無い → 記録0件は stale にしない
  r := network_upsert_relationship('遥希', '松本 舞', '友人', 4);
  rel3 := (r->>'id')::uuid;
  select * into st from network_relationship_stats('2026-12-09') s where s.relationship_id = rel3;
  perform pg_temp.assert(st.last_met is null and st.meetings_total = 0 and not st.stale, 'no meetings -> not stale: ' || st::text);
  -- intimacy 3 以下は会っていなくても stale にしない
  perform network_add_meeting('2020-01-01', 'day', '駅', '偶然', null, array[mai::text]);
  update network_relationships set intimacy = 3 where id = rel3;
  select * into st from network_relationship_stats('2026-12-09') s where s.relationship_id = rel3;
  perform pg_temp.assert(st.meetings_total = 1 and not st.stale, 'intimacy 3 never stale: ' || st::text);
  -- 全関係が1行ずつ返る
  perform pg_temp.assert((select count(*) from network_relationship_stats()) = (select count(*) from network_relationships), 'one row per relationship');

  -- 直接UPDATE（アプリ経路）でも履歴に残る（今日作った行と同じ時点なので1行のまま 3 に書き換わる）。null に戻すのは残さない
  perform pg_temp.assert((select count(*) = 1 and max(intimacy) = 3 from network_relationship_history where relationship_id = rel3), 'direct update logged: '
    || (select count(*) from network_relationship_history where relationship_id = rel3));
  update network_relationships set intimacy = null where id = rel3;
  perform pg_temp.assert((select count(*) from network_relationship_history where relationship_id = rel3) = 1, 'null not logged');

  -- 関係を消すと履歴も消える
  delete from network_relationships where id = rel;
  perform pg_temp.assert(not exists (select 1 from network_relationship_history where relationship_id = rel), 'history cascade');

  raise notice 'network v2 tests: ALL PASSED';
end $$;

-- 0072: 表示名の変更 -------------------------------------------------------
do $$
declare
  pid uuid;
  other uuid;
  res jsonb;
  p network_people;
begin
  select (network_upsert_person('改名 前子', 'かいめい まえこ', null, '慶應'))->>'id' into pid;
  update network_people set aliases = array['マエコ', '改名 新子'] where id = pid;

  -- 旧 name は aliases の末尾へ。新しい name と同じ alias は外れる
  res := network_rename_person(pid, ' 改名 新子 ');
  select * into p from network_people where id = pid;
  if res->>'status' <> 'renamed' or p.name <> '改名 新子' or p.aliases <> array['マエコ', '改名 前子'] then
    raise exception 'ASSERT FAILED: rename basic % %', res, p.aliases;
  end if;
  -- 旧名でも照合できる
  if (select count(*) from network_resolve('改名前子') r where r.id = pid) <> 1 then
    raise exception 'ASSERT FAILED: old name not resolvable after rename';
  end if;
  -- 同じ名前 → unchanged
  if network_rename_person(pid, '改名 新子')->>'status' <> 'unchanged' then
    raise exception 'ASSERT FAILED: rename unchanged';
  end if;
  -- 表記だけの違い（空白）→ name は直すが aliases は増えない
  res := network_rename_person(pid, '改名新子');
  select * into p from network_people where id = pid;
  if p.name <> '改名新子' or p.aliases <> array['マエコ', '改名 前子'] then
    raise exception 'ASSERT FAILED: rename spacing-only %', p.aliases;
  end if;
  -- 旧名に戻す → 旧名は aliases から外れ、直前の名前が入る（正規化で同じなら入らない）
  res := network_rename_person(pid, '改名 前子');
  select * into p from network_people where id = pid;
  if p.name <> '改名 前子' or p.aliases <> array['マエコ', '改名新子'] then
    raise exception 'ASSERT FAILED: rename back %', p.aliases;
  end if;
  -- 既に aliases にある旧名は2重に足さない
  update network_people set aliases = array['改名 前子2'] where id = pid;
  update network_people set name = '改名 前子2' where id = pid;
  res := network_rename_person(pid, '改名 三代目');
  select * into p from network_people where id = pid;
  if p.aliases <> array['改名 前子2'] then
    raise exception 'ASSERT FAILED: rename duplicate alias %', p.aliases;
  end if;
  -- 他の人と同じ名前 → 変更はするが same_name_people で知らせる
  select (network_upsert_person('改名 重複', p_force_create => true))->>'id' into other;
  res := network_rename_person(pid, '改名 重複');
  if res->>'status' <> 'renamed' or jsonb_array_length(res->'same_name_people') <> 1
     or (res->'same_name_people'->0->>'id')::uuid <> other then
    raise exception 'ASSERT FAILED: rename same_name_people %', res;
  end if;
  -- 不正な入力
  begin
    perform network_rename_person(pid, '  ');
    raise exception 'ASSERT FAILED: empty name accepted';
  exception when raise_exception then
    if sqlerrm like 'ASSERT FAILED%' then raise; end if;
  end;
  begin
    perform network_rename_person(gen_random_uuid(), '誰か');
    raise exception 'ASSERT FAILED: unknown id accepted';
  exception when raise_exception then
    if sqlerrm like 'ASSERT FAILED%' then raise; end if;
  end;
  -- security definer
  if not (select prosecdef from pg_proc where oid = 'network_rename_person(uuid,text)'::regprocedure) then
    raise exception 'ASSERT FAILED: rename not security definer';
  end if;
  raise notice 'network rename tests: ALL PASSED';
end $$;

-- 権限: anon / authenticated からはテーブルも関数も使えない ------------------------
do $$
declare
  t text; f text;
begin
  foreach t in array array['network_people','network_relationships','network_meetings','network_meeting_participants','network_relationship_history'] loop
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
-- アプリ経路: 関係の作成・親密度の変更で履歴がトリガーで残る（ヘルパー関数の権限込み）
insert into network_relationships (person_a_id, person_b_id, type, intimacy, first_met, first_met_precision)
select s.id, p.id, '確認', 2, '2024-05-20', 'month' from network_people s, network_people p where s.is_self and p.name = 'サービス 確認';
update network_relationships set intimacy = 3
where person_b_id = (select id from network_people where name = 'サービス 確認') or person_a_id = (select id from network_people where name = 'サービス 確認');

select count(*) >= 1 as service_stats_ok from network_relationship_stats();
reset role;
do $$
begin
  -- 作成(2)→同じ日に3へ変更 → 今日の1行が3になっている
  if (select count(*) filter (where h.intimacy = 3) from network_relationship_history h join network_relationships r on r.id = h.relationship_id where r.type = '確認') <> 1
     or (select count(*) from network_relationship_history h join network_relationships r on r.id = h.relationship_id where r.type = '確認') <> 1 then
    raise exception 'ASSERT FAILED: service_role writes not logged to history';
  end if;
  if (select first_met from network_relationships where type = '確認') <> '2024-05-01' then
    raise exception 'ASSERT FAILED: first_met not truncated on service_role insert';
  end if;
  raise notice 'service_role tests: ALL PASSED';
end $$;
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
  begin
    perform 1 from network_relationship_history;
    raise exception 'ASSERT FAILED: anon could read network_relationship_history';
  exception when insufficient_privilege then null;
  end;
  begin
    perform * from network_relationship_stats();
    raise exception 'ASSERT FAILED: anon could execute network_relationship_stats';
  exception when insufficient_privilege then null;
  end;
  begin
    perform network_rename_person(gen_random_uuid(), 'x');
    raise exception 'ASSERT FAILED: anon could execute network_rename_person';
  exception when insufficient_privilege then null;
  end;
  raise notice 'anon denial tests: ALL PASSED';
end $$;
reset role;

rollback;
