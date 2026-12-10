# 人間関係ネットワーク 自動登録ルール（CHAT_SPEC）

Claude のチャットから、Supabase の SQL 実行で遥希の人間関係データを登録するときのルール。
データ定義の全体は [DATA_SPEC.md](./DATA_SPEC.md) を参照。

## 接続先

- Supabase project id: **`bieksxhqexoxotrinzsr`**（プロジェクト名 `House`）
- SQL 実行ツール（`execute_sql`）で、下の関数を `select` で呼ぶ
- テーブルに直接 INSERT / UPDATE / DELETE しない。必ず関数を使う。名前の照合・重複判定・親密度の履歴は関数とトリガーが行う
- 中身は実在する人の個人情報。チャットの外（他のツール・外部サービス）には出さない
- 引数が多い関数は **名前付き引数**（`p_how_met => '...'`）で渡す。位置で数えると取り違えやすい

## 関数

### 0. 検索（登録の前に使う・部分一致）

```sql
select * from network_search_people('田中');
```

戻り値は id, name, name_kana, nickname, aliases, group_name, how_met, is_self の表。
how_met は「遥希との関係の how_met」を優先して返す（無ければ人の how_met）。

### 0-2. 表示名の変更（network_rename_person）

```
network_rename_person(
  p_id       uuid,  -- 変える人の id（network_search_people で確認する）
  p_new_name text   -- 新しい表示名
) returns jsonb
```

- name を p_new_name に変え、**旧 name は aliases に移す**（旧名でも検索・照合できる）。新しい名前と同じ alias は aliases から外す。
- 空白・全角半角・カナの違いだけなら、表記だけ直して aliases には足さない。
- 他の人と同じ名前になっても変更はする。その人たちは `same_name_people` で返るので、遥希に知らせる。
- 戻り値: `{"status":"renamed","id":...,"name":...,"aliases":[...],"same_name_people":[...]}`。今と同じ名前なら `"unchanged"`。
- `network_upsert_person` は既存と違う表記の名前を aliases に足すだけで、name は変えない。**表示名を変えたいとき（結婚で姓が変わった、正式名が分かった など）はこの関数を使う。**

```sql
select network_rename_person('xxxxxxxx-....-uuid', '佐藤 花子');  -- 旧姓「田中 花子」は aliases に残る
```

### 1. network_upsert_person

```
network_upsert_person(
  p_name         text,                 -- 必須。表示名
  p_name_kana    text    default null, -- 読み（ひらがな/カタカナどちらでも）
  p_nickname     text    default null,
  p_group_name   text    default null, -- 新規作成時に null なら 'その他'
  p_how_met      text    default null, -- 通常は使わない（経緯は関係の p_how_met に入れる。下記）
  p_notes        text    default null,
  p_id           uuid    default null, -- 候補から選んだ既存の人を更新するとき
  p_force_create boolean default false,-- 同姓同名の別人として新規作成するとき
  p_tags         text[]  default null  -- 既存の tags に重複なしで追加（消さない）
) returns jsonb
```

照合規則（名前は正規化してから比較する: 全角/半角・カタカナ/ひらがな・空白は区別しない）:

| 状況 | 結果 |
|---|---|
| p_name が既存の人の name / name_kana / nickname / aliases と一致する人が1人 | その人を**更新** |
| 上の一致が複数人 | name が完全一致する人がちょうど1人ならその人を更新、それ以外は `ambiguous` |
| p_name は誰とも一致しないが、p_name_kana か p_nickname だけが誰かと一致する | `ambiguous`（reason=`weak_match`。同じ読み・同じあだ名の別人がありうるため） |
| どれとも一致しない | **新規作成** |

- 更新のとき、null の引数は「変更しない」という意味になる。値を消すことはできない。
- 既存と違う表記の p_name は name を上書きせず、aliases に追加する。
- p_tags は既存の tags に足すだけ。表記ゆれ（全角/半角・カナ）も含めて同じものは足さない。

```sql
select network_upsert_person('田中 太郎', 'たなか たろう', 'タロ', '慶應');
select network_upsert_person('木村 健', 'きむら けん', 'ケン', '趣味', p_tags => array['ボルダリング']);
-- 候補から「既存の人を更新」と決めたら
select network_upsert_person('田中 太郎', p_notes => '転職した', p_id => 'xxxxxxxx-....-uuid');
-- 候補とは「別人」と決めたら
select network_upsert_person('田中 太郎', 'たなか たろう', null, '仕事', p_force_create => true);
```

### 2. network_upsert_relationship

```
network_upsert_relationship(
  p_name_a              text,                 -- 名前 または 人のid（uuid文字列）
  p_name_b              text,
  p_type                text    default null, -- 新規作成時は必須。更新時は null なら変更しない
  p_intimacy            integer default null, -- 1〜5（基準は下）。null = 不明（更新時は「変更しない」）
  p_notes               text    default null,
  p_as_of               date    default null, -- p_intimacy が「いつ時点」の値か。null = 今日（日本時間）
  p_as_of_precision     text    default 'day',-- 'day' / 'month' / 'year'
  p_first_met           date    default null, -- 知り合った時期（完全な日付で渡す）
  p_first_met_precision text    default 'day',-- 'day' / 'month' / 'year'
  p_how_met             text    default null, -- 知り合った経緯
  p_history_note        text    default null  -- 親密度の変化のメモ（なぜ変わったか など）
) returns jsonb
```

- 名前で人を解決する。見つからない人は group_name=`その他` で新規作成し、`created_people` に入れて返す。
- ペアは自動で正規化される（a-b と b-a は同じ1行）。既にあれば、値を渡した項目だけ更新する（null は変更しない）。
- 遥希本人は `'遥希'`（または `'自分'` `'Haruki'` `'坂 遥希'`）で指定する。
- **知り合った時期・経緯は関係に入れる**。遥希と知り合った経緯は「遥希との関係」の p_how_met に入れる（画面の人の「知り合った経緯」は、遥希との関係の how_met を優先して表示する）。
- **親密度の履歴**: intimacy が変わると、`p_as_of` 時点の値として履歴に1行残る（同じ値なら残らない）。
  - 同じ時点（as_of と精度が同じ）で2回変えた場合、履歴は1行にまとまる。
  - `p_as_of` が既存の履歴の最新より前なら「過去の値」とみなし、**履歴にだけ追加して現在の intimacy は変えない**。昔の親密度を後から書き足せる。
  - 戻り値の `history`: `added`（現在値が変わった）/ `past_added`（過去の値として追加）/ `none`（変化なし）。

```sql
-- 新しい関係: 種類・親密度・知り合った時期と経緯
select network_upsert_relationship('遥希', '木村 健', '友人', 4,
  p_first_met => '2026-03-01', p_first_met_precision => 'month',
  p_how_met => 'ボルダリングジムで隣の壁を登っていた');
-- 他人同士
select network_upsert_relationship('田中 太郎', '伊藤 葵', '同級生', 3);
-- 親密度が変わった（今日時点）
select network_upsert_relationship('遥希', 'Liam Chen', p_intimacy => 3, p_history_note => '帰国して疎遠に');
-- 昔の親密度を書き足す（現在値は変わらない）
select network_upsert_relationship('遥希', 'Liam Chen', p_intimacy => 5,
  p_as_of => '2017-01-01', p_as_of_precision => 'year', p_history_note => 'カナダ時代は毎日一緒');
```

### 3. network_add_meeting

```
network_add_meeting(
  p_date           date,                 -- 必ず 'YYYY-MM-DD' の完全な日付で渡す（'2024-03' はエラー）
  p_date_precision text    default 'day', -- 'day' / 'month' / 'year'
  p_place          text    default null,
  p_title          text    default null, -- null なら場所、それも無ければ「会った記録」
  p_episode        text    default null,
  p_participants   text[]  default '{}',  -- 遥希以外の参加者の名前（または id）。1人以上必要
  p_self_attended  boolean default true   -- 遥希がその場にいたか
) returns jsonb
```

- 月までしか分からない → `('2024-03-01', 'month', ...)`。年だけ分かる → `('2019-01-01', 'year', ...)`。保存時に精度に合わせて切り詰める。
- 参加者に遥希を入れた場合は自動で除外され、`self_attended = true` として扱う。
- 遥希がいない他人同士の出来事（例: 友人同士の結婚式に遥希は行けなかった）は `p_self_attended = false` にする。
- 見つからない参加者は group_name=`その他` で新規作成する。
- **重複扱い**: 次の4つがすべて同じ記録が既にあれば新規作成しない。代わりに episode を追記して `appended` を返す（同じ文は2重に追記しない）。
  1. 日付（精度で切り詰めた後）
  2. 精度
  3. 参加者集合（遥希を除く）
  4. 場所（正規化して比較。場所 null は、場所 null の記録とだけ同じとみなす）
- そのため、同じ日・同じメンツでも、場所が違えば別の記録になる（ランチ@渋谷 と 夜飲み@恵比寿 は2件）。同じ集まりの続きを追記したいときは、最初と同じ場所を渡す。

```sql
select network_add_meeting('2025-11-22', 'day', '渋谷', 'ゼミ同窓会', '10年ぶりに集合', array['田中 太郎', '伊藤 葵'], true);
select network_add_meeting('2025-08-10', 'day', 'デリー', 'Arjunの結婚式', '遥希は行けなかった', array['Arjun Mehta', 'Rohan Gupta'], false);
```

### 4. 会う頻度（読み取り専用）

会う頻度は intimacy とは別に、会った記録から自動で計算する。登録は不要。

```sql
-- 親密度4以上なのに1年以上会っていない関係
select a.name, b.name, r.intimacy, s.last_met, s.last_met_precision, s.meetings_12m
from network_relationship_stats() s
join network_relationships r on r.id = s.relationship_id
join network_people a on a.id = r.person_a_id
join network_people b on b.id = r.person_b_id
where s.stale;
```

- 列: `last_met` / `last_met_precision`（最後に会った記録）、`meetings_12m`（直近12か月の回数）、`meetings_total`、`stale`。
- 数える記録: 遥希との関係なら相手が参加していて `self_attended = true` の記録。他人同士なら2人とも参加した記録。
- `stale` = intimacy 4以上なのに365日以上会っていない。記録が1件も無い関係は stale にならない。
- 日付が月・年精度の記録は、その期間の最終日に会ったとみなす。未来の日付の記録は数えない。

## 戻り値と対応

| status | 意味 | 次にやること |
|---|---|---|
| `created` / `updated` / `appended` | 完了 | `created_people` が空でなければ、新しく作られた人を遥希に報告する。後で group_name などを補う |
| `renamed` / `unchanged` | 表示名の変更の完了 / 変更なし | `same_name_people` が空でなければ、同じ名前の人がいることを遥希に知らせる |
| `ambiguous` | **何も登録されていない**（関係・記録の場合、未登録の人の作成も含めて何もしていない） | 候補一覧（id・name・name_kana・nickname・group_name・tags・how_met）を遥希に見せて、どの人か確認する。決まったら、名前の代わりに id（uuid 文字列）を渡して呼び直す。人の場合は `p_id` / `p_force_create` を使う |
| エラー（例外） | 入力が不正（intimacy が範囲外、日付が不完全、精度の値が不正、参加者0人、同じ人同士、新規の関係で type が無い、改名先が空、id が存在しない など） | 直して呼び直す |

## 自動登録の手順

1. 話に出た人ごとに `network_search_people` で探す。
2. 既存の人で済むなら、関係・記録の関数に名前をそのまま渡してよい（自動で解決される）。
3. 新しい人は、まず `network_upsert_person` で作る。group_name・読みを付け、趣味や所属の詳細は p_tags に入れる。関係・記録の関数に作らせると group_name が `その他` になってしまうため。
4. 関係は `network_upsert_relationship` で登録する。知り合った時期・経緯は p_first_met / p_how_met に入れる。
5. 会った記録は `network_add_meeting` で登録する。場所は分かる範囲で必ず入れる（重複判定に使う）。
6. 親密度が変わったと分かったら、`network_upsert_relationship` で p_intimacy を渡す。時期が分かれば p_as_of も渡す。
7. `ambiguous` が返ったら、推測で選ばずに遥希に確認する。
   - 表示名そのものを変えるとき（改姓・正式名が判明 など）は `network_rename_person` を使う。
8. 最後に、登録・更新・追記した内容を短く報告する（`history` が `added` / `past_added` なら親密度の推移に残ったことも書く）。

## group_name の一覧

| group_name | 対象 |
|---|---|
| `自分` | 遥希本人専用（最初から登録済み）。他の人には使わない |
| `家族` | 遥希とアリサ両方の家族・親戚（妻も含む） |
| `JAL` | JAL の同僚・関係者 |
| `インド` | インド時代（8〜14歳）の知り合い |
| `市川学園` | 市川学園の同級生・先輩後輩・先生 |
| `カナダ` | カナダ時代（16〜18歳）の知り合い |
| `慶應` | 大学関係 |
| `仕事` | 仕事関係（JAL 以外） |
| `趣味` | 趣味・行きつけで知り合った人（ボルダリング、乗馬、ピアノ、行きつけの店 など） |
| `その他` | 上のどれにも当てはまらない人 |

- `アリサ側` は廃止。アリサの家族・親戚は `家族` に入れる。アリサの友人は、知り合った場所のグループ（JAL など）か `その他` に入れる。
- 主グループは1つだけ選ぶ。
- それ以外の所属や、趣味の中身（`ボルダリング` `乗馬` `ピアノ` `店名` など）は p_tags で付ける。
- 一覧にない新しいグループ名も使えるが、固定色が付かない（名前から自動で色が決まる）。乱立させないこと。

## intimacy（親密度）の基準

intimacy は**主観的な近さだけ**を表す。会う頻度は記録から自動で計算するので、頻度から親密度を推測しないこと。

| 値 | 基準 |
|---|---|
| 5 | 家族・親友 |
| 4 | 親しい |
| 3 | 普通に友達 |
| 2 | 知り合い |
| 1 | 顔見知り |
| null | 不明（推測で埋めない） |
