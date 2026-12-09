# 人間関係ネットワーク 自動登録ルール（CHAT_SPEC）

Claude のチャットから、Supabase の SQL 実行で遥希の人間関係データを登録するときのルール。
データ定義の全体は [DATA_SPEC.md](./DATA_SPEC.md) を参照。

## 接続先

- Supabase project id: **`bieksxhqexoxotrinzsr`**（プロジェクト名 `House`）
- SQL 実行ツール（`execute_sql`）で、下の関数を `select` で呼ぶ
- テーブルに直接 INSERT / UPDATE / DELETE しない。必ず関数を使う。関数が名前の照合と重複判定を行う
- 中身は実在する人の個人情報。チャットの外（他のツール・外部サービス）には出さない

## 関数

### 0. 検索（登録の前に使う・部分一致）

```sql
select * from network_search_people('田中');
```

戻り値は id, name, name_kana, nickname, aliases, group_name, how_met, is_self の表。

### 1. network_upsert_person

```
network_upsert_person(
  p_name        text,                 -- 必須。表示名
  p_name_kana   text    default null, -- 読み（ひらがな/カタカナどちらでも）
  p_nickname    text    default null,
  p_group_name  text    default null, -- 新規作成時に null なら 'その他'
  p_how_met     text    default null,
  p_notes       text    default null,
  p_id          uuid    default null, -- 候補から選んだ既存の人を更新するとき
  p_force_create boolean default false -- 同姓同名の別人として新規作成するとき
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

```sql
select network_upsert_person('田中 太郎', 'たなか たろう', 'タロ', '慶應', 'ゼミ同期', null);
-- 候補から「既存の人を更新」と決めたら
select network_upsert_person('田中 太郎', null, null, null, null, '転職した', 'xxxxxxxx-....-uuid');
-- 候補とは「別人」と決めたら
select network_upsert_person('田中 太郎', 'たなか たろう', null, '仕事', '取引先', null, null, true);
```

### 2. network_upsert_relationship

```
network_upsert_relationship(
  p_name_a   text,                 -- 名前 または 人のid（uuid文字列）
  p_name_b   text,
  p_type     text,                 -- 夫婦/親子/兄弟姉妹/親戚/親友/友人/同級生/先輩/後輩/同僚/上司/部下/恋人/知人 など
  p_intimacy integer default null, -- 1〜5。null = 不明（更新時は「変更しない」）
  p_notes    text    default null
) returns jsonb
```

- 名前で人を解決する。見つからない人は group_name=`その他` で新規作成し、`created_people` に入れて返す。
- ペアは自動で正規化される（a-b と b-a は同じ1行）。既にあれば type を更新し、intimacy / notes は値を渡したときだけ更新する。
- 遥希本人は `'遥希'`（または `'自分'` `'Haruki'` `'坂 遥希'`）で指定する。

```sql
select network_upsert_relationship('遥希', '田中 太郎', '友人', 4, 'ゼミ同期');
select network_upsert_relationship('田中 太郎', '伊藤 葵', '同級生', 3, null);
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
- **重複扱い**: 同じ日付（精度で切り詰めた後）・同じ精度・同じ参加者集合（遥希を除く）の記録が既にあれば、新規作成しない。代わりに episode を追記して `appended` を返す（同じ文は2重に追記しない）。

```sql
select network_add_meeting('2025-11-22', 'day', '渋谷', 'ゼミ同窓会', '10年ぶりに集合', array['田中 太郎', '伊藤 葵'], true);
select network_add_meeting('2025-08-10', 'day', 'デリー', 'Arjunの結婚式', '遥希は行けなかった', array['Arjun Mehta', 'Rohan Gupta'], false);
```

## 戻り値と対応

| status | 意味 | 次にやること |
|---|---|---|
| `created` / `updated` / `appended` | 完了 | `created_people` が空でなければ、新しく作られた人を遥希に報告する。後で group_name などを補う |
| `ambiguous` | **何も登録されていない**（関係・記録の場合、未登録の人の作成も含めて何もしていない） | 候補一覧（id・name・name_kana・nickname・group_name・how_met）を遥希に見せて、どの人か確認する。決まったら、名前の代わりに id（uuid 文字列）を渡して呼び直す。人の場合は `p_id` / `p_force_create` を使う |
| エラー（例外） | 入力が不正（intimacy が範囲外、日付が不完全、参加者0人、同じ人同士 など） | 直して呼び直す |

## 自動登録の手順

1. 話に出た人ごとに `network_search_people` で探す。
2. 既存の人で済むなら、関係・記録の関数に名前をそのまま渡してよい（自動で解決される）。
3. 新しい人は、まず `network_upsert_person` で group_name・読み・経緯をつけて作る。関係・記録の関数に作らせると group_name が `その他` になってしまうため。
4. 関係は `network_upsert_relationship`、会った記録は `network_add_meeting` で登録する。
5. `ambiguous` が返ったら、推測で選ばずに遥希に確認する。
6. 最後に、登録・更新・追記した内容を短く報告する。

## group_name の一覧

| group_name | 対象 |
|---|---|
| `家族` | 遥希の家族・親戚、妻 |
| `アリサ側` | アリサの家族・親戚・友人 |
| `インド` | インド時代（8〜14歳）の知り合い |
| `カナダ` | カナダ時代（16〜18歳）の知り合い |
| `慶應` | 大学関係 |
| `仕事` | 仕事関係 |
| `その他` | 上のどれにも当てはまらない人 |

- 主グループは1つだけ選ぶ。それ以外の所属は、アプリの「ほかの所属（tags）」で付ける。
- 一覧にない新しいグループ名も使えるが、乱立させないこと。

## intimacy（親密度）の基準

| 値 | 基準 |
|---|---|
| 5 | 家族・親友 |
| 4 | 月1回くらい会う |
| 3 | 年に数回 |
| 2 | 知り合い |
| 1 | 一度会っただけ |
| null | 不明（推測で埋めない） |
