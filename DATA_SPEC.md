# 人間関係ネットワーク データ仕様（DATA_SPEC）

アプリの「㉛ 人間関係」画面のデータ定義。マイグレーションは `supabase/migrations/0070_relationship_network.sql` と `0071_relationship_network_v2.sql`。
Claude のチャットから自動登録するときの運用ルールは [CHAT_SPEC.md](./CHAT_SPEC.md) にまとめてある（こちらは仕様の全体像）。

## アクセス制御

| 経路 | 可否 |
|---|---|
| アプリ（`/haruki/app` → ㉛ 人間関係） | 遥希の owner セッションだけ。API `/api/network/*` はアリサ・家族・キオスクのセッションにも 403 を返す |
| Supabase の anon / authenticated キー | テーブルは RLS 有効・ポリシー無しで、さらに権限を REVOKE 済み。network_* 関数の EXECUTE も REVOKE 済み |
| SQL Editor / Claude からの SQL 実行（postgres ロール） | 可（RLS をバイパスする管理経路） |
| アプリのサーバー（service_role） | 可（API の内部からだけ使う） |

データは AI 機能（アドバイザー・LINE 通知など）にはいっさい渡していない。

## テーブル

### network_people（人）

| カラム | 型 | 意味 |
|---|---|---|
| id | uuid PK | |
| name | text NOT NULL | 表示名（例: `田中 太郎`, `Arjun Mehta`） |
| name_kana | text | 読み。ひらがなでもカタカナでもよい（照合時に同一視する） |
| nickname | text | 普段の呼び名 |
| aliases | text[] | 別表記（英語名・旧姓・別のあだ名）。名前照合に使う |
| group_name | text NOT NULL, default `その他` | 色分けに使う主グループ。下の一覧を推奨 |
| tags | text[] | 主グループ以外の所属や趣味の中身（例: `{仕事,慶應}` `{ボルダリング,乗馬}`） |
| how_met | text | 知り合った経緯（旧来の項目）。画面では遥希との関係の how_met を優先して表示し、無いときだけこれを出す |
| notes | text | メモ |
| is_self | boolean | 中心ノード（遥希本人）。1行だけ。マイグレーションで作成済み（`坂 遥希`、別表記 `遥希` `Haruki` `自分`） |
| linked_person_id | uuid → people.id | 世帯共有の人物台帳（日記の人物抽出）との対応。今は UI 無し |
| created_at / updated_at | timestamptz | |

推奨 group_name（色が固定）: `家族` `アリサ側` `インド` `カナダ` `慶應` `仕事` `趣味` `その他`。
`趣味` は趣味・行きつけで知り合った人（ボルダリング、乗馬、ピアノ、行きつけの店など）。趣味の中身は tags に入れる。
これ以外の文字列も使える。その場合、色は名前から自動で決まる。

### network_relationships（関係）

| カラム | 型 | 意味 |
|---|---|---|
| id | uuid PK | |
| person_a_id / person_b_id | uuid → network_people | 2人。保存時にトリガーで `a < b` の順に並べ替える。入れる順はどちらでもよい |
| type | text NOT NULL | 夫婦 / 親子 / 兄弟姉妹 / 親戚 / 親友 / 友人 / 同級生 / 先輩 / 後輩 / 同僚 / 上司 / 部下 / 恋人 / 知人 など |
| intimacy | smallint 1〜5, **null = 不明** | 親密度＝主観的な近さ（基準は下）。線の太さ・距離に効く。不明は細線 |
| notes | text | |
| first_met | date | 知り合った時期。精度に合わせて保存時に切り詰める |
| first_met_precision | text `day`/`month`/`year` | first_met の精度。first_met が null なら null（保存時にトリガーで揃える） |
| how_met | text | 知り合った経緯（この2人の） |

- 一意制約 `(person_a_id, person_b_id)` により、a-b / b-a の重複は登録できない。1ペアにつき1行。
- 同じ人同士の関係は登録できない。

親密度の基準（主観的な近さだけ。会う頻度は含めない）: **5** = 家族・親友 / **4** = 親しい / **3** = 普通に友達 / **2** = 知り合い / **1** = 顔見知り

intimacy を設定・変更すると、トリガーが `network_relationship_history` に1行残す（アプリからの編集でも関数経由でも同じ）。

### network_relationship_history（親密度の推移）

| カラム | 型 | 意味 |
|---|---|---|
| id | uuid PK | |
| relationship_id | uuid → network_relationships (cascade) | |
| as_of | date NOT NULL | いつ時点の値か。精度に合わせて保存時に切り詰める |
| as_of_precision | text `day`/`month`/`year` | |
| intimacy | smallint 1〜5 NOT NULL | その時点の親密度 |
| note | text | 変化のメモ |
| created_at | timestamptz | |

- 時点は `network_upsert_relationship` の `p_as_of` / `p_as_of_precision` で渡す。アプリからの編集や、関数を使わない直接 UPDATE では「今日（日本時間）」になる。
- 最新の履歴と同じ時点での変更は、行を増やさずその行を書き換える。直前の時点の値に戻した場合、その行は消す。
- intimacy を null（不明）に戻した変更は残さない。
- 0071 の適用時点で intimacy が入っていた関係には、関係の作成日付けで1行を入れてある（note=`履歴機能の追加前から登録されていた値`）。

### network_meetings（会った記録）

| カラム | 型 | 意味 |
|---|---|---|
| id | uuid PK | |
| date | date NOT NULL | 日付。精度に合わせて保存時に切り詰める（month → 1日、year → 1月1日） |
| date_precision | text `day`/`month`/`year`, default `day` | 表示: `2024/05/03` / `2024年5月` / `2024年` |
| place | text | 場所 |
| title | text NOT NULL | タイトル |
| episode | text | エピソード本文 |
| self_attended | boolean NOT NULL, default true | 遥希がその場にいたか。false で「他人同士の出来事」 |

同じ記録とみなすキー（`network_add_meeting` の重複判定）は、次の4つ:
1. 日付（精度で切り詰めた後）
2. 精度
3. 参加者集合（遥希を除く）
4. 正規化した場所（場所 null は場所 null とだけ同じ）

同じ日・同じメンツでも、場所が違えば別記録になる。

### network_meeting_participants（参加者）

| カラム | 型 | 意味 |
|---|---|---|
| meeting_id | uuid → network_meetings (cascade) | |
| person_id | uuid → network_people (cascade) | |
| PK (meeting_id, person_id) | | |

**遥希本人は参加者に入れない。** 遥希がいたかどうかは `self_attended` で表す。記録1件につき、遥希以外の参加者が1人以上必要。

### 会う頻度（計算値: `network_relationship_stats(p_today date default null)`）

テーブルには持たず、会った記録から計算する。関係ごとに1行返す。

| 列 | 意味 |
|---|---|
| relationship_id | |
| last_met / last_met_precision | 最後に会った記録の日付と精度 |
| meetings_12m | 直近12か月に会った回数 |
| meetings_total | 全期間の回数 |
| stale | intimacy 4以上なのに365日以上会っていない（記録0件は false） |

- 数える記録:
  - 遥希との関係 → 相手が参加していて `self_attended = true` の記録
  - 他人同士の関係 → 2人とも参加者に入っている記録
- 月・年精度の記録は、その期間の最終日に会ったとみなす（2024年5月 → 2024-05-31）。
- 未来の日付の記録は数えない。今日は日本時間。
- 画面では、関係の詳細パネルに「最後に会った・直近12か月・全期間」を出す。グラフでは stale の線を点線にする（2D・3D とも）。

### 画面に出る範囲

- 人をクリック:
  - 遥希本人 → `self_attended = true` の記録すべて
  - それ以外の人 → その人が参加者に入っている記録すべて（他人同士の記録も含む）
- 線をクリック:
  - 遥希との線 → 相手が参加していて、かつ `self_attended = true` の記録
  - 他人同士の線 → 2人とも参加者に入っている記録（遥希がいたかどうかは問わない）
  - あわせて、知り合った時期・経緯、会う頻度、親密度の推移（古い順）を出す

## 名前の照合規則

`network_norm()` で正規化してから比較する。正規化の中身:
1. NFKC（全角英数→半角、半角カナ→全角）
2. カタカナをひらがなへ
3. 空白・中黒・ピリオドを除去
4. 小文字化

この結果、「ﾀﾅｶ　タロウ」「たなか たろう」「タナカタロウ」はすべて同じ扱いになる。

## 追加の手順（重複を作らないために）

基本は **関数経由** で入れる。関数が名前照合と重複判定を代行する。詳細と呼び出し例は CHAT_SPEC.md を参照。

### 1. まず検索する（部分一致）

```sql
select * from network_search_people('田中');
```

`network_search_people()` は name / name_kana / nickname / aliases を部分一致で探す。返す how_met は、遥希との関係の how_met を優先したもの。

### 2. 人の追加・更新

```sql
select network_upsert_person('田中 太郎', 'たなか たろう', 'タロ', '慶應', p_tags => array['ゼミ']);
```

- 戻り値が `{"status":"created"|"updated","id":...}` → 完了。
- 戻り値が `{"status":"ambiguous", ...}` → **何も登録されていない。** 候補の id を確認してから次のどちらかで呼び直す:
  - 既存の人を更新する: 7番目の引数 `p_id` に候補の id を渡す
  - 別人として新しく作る: 8番目の引数 `p_force_create` を `true` にする
- `p_tags`（9番目）は既存の tags に重複なしで追加する。

### 3. 関係の追加・更新

```sql
select network_upsert_relationship('遥希', '田中 太郎', '友人', 4,
  p_first_met => '2012-04-01', p_first_met_precision => 'month', p_how_met => 'ゼミの同期');
```

- 新規作成時は type 必須。更新時は null の引数は変更しない。
- intimacy の時点は `p_as_of` / `p_as_of_precision`（省略時は今日）。既存の履歴より前の時点なら、履歴にだけ追加して現在値は変えない。

### 4. 会った記録と参加者の追加

```sql
select network_add_meeting('2025-11-22', 'day', '渋谷', 'ゼミ同窓会', 'エピソード…', array['田中 太郎', '伊藤 葵'], true);
```

### 生SQLで直接入れる場合（関数を使わないとき）

```sql
-- 人: 同名がいないときだけ入れる
insert into network_people (name, name_kana, group_name, how_met)
select '田中 太郎', 'たなか たろう', '慶應', 'ゼミ同期'
where not exists (select 1 from network_people where network_norm(name) = network_norm('田中 太郎'));

-- 関係: 名前で id を引く。順番は気にしなくてよい（intimacy の履歴はトリガーが今日付けで残す）
insert into network_relationships (person_a_id, person_b_id, type, intimacy)
select a.id, b.id, '友人', 4
from network_people a, network_people b
where a.is_self and network_norm(b.name) = network_norm('田中 太郎')
on conflict (person_a_id, person_b_id) do nothing;

-- 会った記録と参加者（1トランザクションで）
with m as (
  insert into network_meetings (date, date_precision, place, title, episode, self_attended)
  values ('2024-03-01', 'month', '東京', '来日', '浅草を案内', true)
  returning id
)
insert into network_meeting_participants (meeting_id, person_id)
select m.id, p.id from m, network_people p
where network_norm(p.name) in (network_norm('Liam Chen'));
```

生SQLの場合、同姓同名の扱いと重複記録の判定（場所を含む）は自分で行う必要がある。履歴の時点も今日固定になる。そのため関数経由を推奨する。

## 検証

- `supabase/tests/network_functions.test.sql` が関数・制約・権限のテスト。ローカル DB 専用で、全体を ROLLBACK するのでデータは残らない。本番では実行しないこと。
- `tests/networkGraph.test.ts` が画面側ロジックのテスト（抽出規則・フィルタ・ホップ・権限・頻度の表示・経緯の優先順位）。
