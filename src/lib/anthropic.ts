import "server-only";
import Anthropic from "@anthropic-ai/sdk";
import { fetchOgImage } from "./ogImage";
import { rateLimit } from "./rateLimit";
import { extractJsonObject, toMealEstimate, type MealEstimate } from "./aiJson";
import { parseParkingResearch, type ParkingOption, type ParkingResearch } from "./parkingParse";
import { todayStrJST } from "./date";
import { normalizeReceiptDate } from "./receiptDate";

// spec §2 / §8: サーバー側でClaudeを呼ぶ。旧モデルID（claude-sonnet-4-6）がAnthropic側で
// 廃止され、LINEの写真・文章読み取りなど全てのAI機能が一斉に失敗するようになったため、
// 現行のSonnetモデルに更新した。
const MODEL = "claude-sonnet-5";

/** 速さが重要で、内容の難易度は高くない用途（駐車場検索など）で使う高速モデル。 */
const FAST_MODEL = "claude-haiku-4-5-20251001";

let client: Anthropic | null = null;
function anthropic(): Anthropic {
  if (client) return client;
  if (!process.env.ANTHROPIC_API_KEY) throw new Error("ANTHROPIC_API_KEY is not configured");
  client = new Anthropic();
  return client;
}

function stripFence(text: string): string {
  return text.replace(/```json|```/g, "").trim();
}

function joinText(content: Anthropic.ContentBlock[]): string {
  return content
    .filter((b): b is Anthropic.TextBlock => b.type === "text")
    .map((b) => b.text)
    .join("\n");
}

type SupportedImageMediaType = "image/jpeg" | "image/png" | "image/gif" | "image/webp";

/** LINEやブラウザから渡ってくるContent-Typeを、APIが受け付ける4種類に正規化する。
 * パラメータ付き（例: "image/jpeg;charset=binary"）やapplication/octet-streamのまま渡すと
 * リクエスト全体が400になり、写真の読み取りが必ず失敗するため、判別できない場合はjpeg扱いにする。 */
function normalizeImageMediaType(mediaType: string): SupportedImageMediaType {
  const base = (mediaType || "").split(";")[0].trim().toLowerCase();
  if (base === "image/png") return "image/png";
  if (base === "image/gif") return "image/gif";
  if (base === "image/webp") return "image/webp";
  return "image/jpeg";
}

/** 食事の栄養推定の共通処理。1回目はWeb検索あり（市販商品の栄養成分表示を調べられるように）。
 * 検索中の説明文が混ざる・トークン上限で途中で切れる等でJSONが取れなかった場合は、
 * 検索なしでもう一度だけ投げ直す（推定だけなら検索は必須ではないため、確実に記録できるようにする）。 */
async function requestMealEstimate(content: Anthropic.MessageParam["content"]): Promise<MealEstimate> {
  for (const useWebSearch of [true, false]) {
    try {
      const res = await anthropic().messages.create({
        model: MODEL,
        max_tokens: useWebSearch ? 2500 : 500,
        messages: [{ role: "user", content }],
        ...(useWebSearch ? { tools: [{ type: "web_search_20260209" as const, name: "web_search" }] } : {}),
      });
      const estimate = toMealEstimate(extractJsonObject(joinText(res.content)));
      if (estimate) return estimate;
      console.error(`meal estimate: no JSON in response (webSearch=${useWebSearch}, stop=${res.stop_reason})`);
    } catch (e) {
      console.error(`meal estimate request failed (webSearch=${useWebSearch})`, e);
    }
  }
  throw new Error("食事内容を読み取れませんでした。");
}

/** 口座推定ルール（parseExpenseText / extractExpensesFromJournal / ocrReceipt で共通利用）。
 * 外食は、普段の値段の必須の食事（朝食・昼食・夕食）はa1、それ以外（高額な食事・カフェ・喫茶店・
 * 間食やデザート・飲み会など嗜好性の高いもの）はa3として扱う。 */
function accountRuleText(acctList: string): string {
  return `口座候補: ${acctList}。内容から最も適切な口座を選ぶこと（日常の生活必需品はa1、ローン返済はa2、趣味・娯楽・交際・レジャーはa3、投資関連はa4。外食は、普段の値段の必須の食事（朝食・昼食・夕食）ならa1、それ以外（高額な食事、カフェ・喫茶店、間食・デザート、飲み会など嗜好性の高いもの）はa3として扱うこと。判断がつかなければa1）。`;
}

export interface OcrResult {
  date: string | null;
  store: string;
  total: number;
  category: string;
  account?: string;
  /** レシートに記載の通貨のISO 4217コード（例: USD, EUR, KRW）。日本円なら"JPY"。
   * totalは常にこの通貨での金額そのもの（円への換算はサーバーが別途行うため、AIは換算しない）。 */
  currency: string;
  /** レシートに割引（○%OFF、定価と割引後価格の併記など）が読み取れる場合のみ割引率(%)。読み取れなければnull。
   * 節約額そのものはAIに計算させず、サーバー側でtotal（支払額）とこの割引率から逆算する。 */
  discount_percent: number | null;
  /** ポイント・リワード・クーポン等で商品代金の全額または一部が相殺されている表示がある場合、その商品名。
   * 無ければnull（totalが0円のスターバックス「スター リワード」のような明細も、この項目で拾う）。 */
  redeemed_item: string | null;
  /** redeemed_itemの、ポイント等での相殺前の通常価格（レシート記載通貨のまま）。redeemed_itemがnullならnull。 */
  redeemed_original_price: number | null;
  /** 支払い方法の内訳として「ギフトカード」「eGift」等（商品代金の一部または全部の相殺ではなく、
   * 総合計に対する支払い手段の一つとして）で充当された金額（レシート記載通貨のまま）。
   * 例: 総合計579円のうち、Starbucks eGiftで500円・クレジットで79円、のような内訳。
   * 読み取れなければnull。redeemed_item（特定商品がポイント等で相殺される場合）とは別概念。 */
  gift_card_amount: number | null;
  /** レシートに記載の購入品ごとの{name, price}一覧（読み取れる範囲でベストエフォート）。
   * priceはその品目単体の価格（レシート記載通貨のまま）で、読み取れなければnull。
   * 「いつ何をいくらで買ったか」を後から検索・集計できるようにするための品目履歴の元データ。読み取れなければ空配列。 */
  items: { name: string; price: number | null }[];
  /** 支払い方法の手掛かり。カード番号の下4桁（マスクされていても末尾4桁が読めればその数字）。 */
  card_last4: string | null;
  /** 「VISA」「PayPay」「現金」など、レシートの支払い欄に書かれている支払い手段の文字列。 */
  payment_text: string | null;
}

/** レシート画像 → {date, store, total, category, account, currency, discount_percent, redeemed_item,
 * redeemed_original_price}（現行版 ocrReceipt を移植）。ポイント・リワード等で商品代金が相殺され、
 * 合計が0円になるような複雑なレシート（スターバックスの「スター リワード」等）にも対応する。 */
export async function ocrReceipt(
  base64: string,
  mediaType: string,
  categories: string[],
  accounts: { id: string; name: string }[]
): Promise<OcrResult> {
  const acctList = accounts.map((a) => `${a.id}=${a.name}`).join(", ");
  const today = todayStrJST();
  const res = await anthropic().messages.create({
    model: MODEL,
    max_tokens: 1000,
    messages: [
      {
        role: "user",
        content: [
          { type: "image", source: { type: "base64", media_type: normalizeImageMediaType(mediaType), data: base64 } },
          {
            type: "text",
            text: `このレシート画像を読み取り、次のJSONのみを返してください。前置きやコードブロックは不要です。
${accountRuleText(acctList)}
dateには、レシートに印字された購入日（取引日）をYYYY-MM-DD形式で入れてください。今日は${today}です。和暦（令和7年、R7など）は西暦に直し、「25/10/24」のような2桁の年は20XX年として扱い、年が印字されていなければ今日以前で一番近い日付になる年を補ってください。有効期限・発行日・返品期限など購入日以外の日付と取り違えないこと。読み取れなければnullにしてください。また、date_textにはレシートに印字されている日付の表記をそのまま（例:「2025年10月24日(金)」「R7.10.24」「25/10/24 18:32」）入れてください（無ければnull）。
海外のレシート（日本円以外の通貨）の場合、totalはレシートに印字された金額そのままの数値にしてください（円への換算は絶対に行わないでください。換算は別のシステムが行います）。currencyにはISO 4217の3文字コード（例: USD, EUR, KRW）を入れてください。日本円のレシートならcurrencyは"JPY"にしてください。
レシートに「○%OFF」「定価○○円→○○円」のような割引の表示がある場合は、discount_percentにその割引率（0〜99の数値）を入れてください。割引の表示が無ければdiscount_percentはnullにしてください。割引額そのものの計算は不要です（率だけでよい）。
レシートに「スター リワード」「ポイント」「クーポン」などで商品代金の全額または一部が相殺されている明細がある場合、その商品名をredeemed_item、相殺される前のその商品の通常価格をredeemed_original_priceに入れてください（無ければ両方null）。この場合でも、totalはレシートに印字された最終的な支払合計をそのまま入れてください（0円になっている場合はtotalも0にしてください。読み取り失敗ではありません）。
レシートの支払い方法の内訳に「ギフトカード」「eGift」「Starbucks Card」などギフトカード・プリペイドカードの類で総合計の一部または全部が充当されている行がある場合（例:「Starbucks eGift（つり銭なし）500」）、その充当された金額をgift_card_amountに入れてください（読み取れなければnull）。これは特定の商品の値引きではなく、総合計に対する支払い手段の内訳です。redeemed_itemとは別の項目なので、両方該当すれば両方入れてください。
レシートの支払い欄にクレジットカード番号（「****6725」「XXXX XXXX XXXX 6725」のようにマスクされていることが多い）が印字されていれば、その下4桁の数字だけをcard_last4に入れてください（読み取れなければnull）。合計金額など他の数字と取り違えないこと。末尾が4桁未満しか見えない場合（例「470881********15」）は、マスクの後ろに見えている末尾の数字だけ（例"15"）を入れ、先頭側の数字は入れないでください。
支払い手段の表記（「VISA」「クレジット」「PayPay」「現金」「Suica」「電子マネー」など）があれば、その文字列をそのままpayment_textに入れてください（読み取れなければnull）。
itemsには、レシートに記載されている購入品ごとに{"name":"商品名","price":その商品単体の価格の数値（読み取れなければnull）}を、読み取れる範囲でできるだけ具体的にすべて配列で入れてください。小計・割引・ポイント等の行そのものは含めないでください。読み取れなければ空配列にしてください。
{"date":"YYYY-MM-DD（不明ならnull）","date_text":"レシート上の日付表記そのまま、無ければnull","store":"店名","total":合計金額の数値（レシート記載通貨のまま、換算しない。0円の場合も0を入れる）,"category":"${categories.join("|")} のいずれか","account":"口座id","currency":"ISO 4217コード。日本円なら\\"JPY\\"","discount_percent":割引率の数値、読み取れなければnull,"redeemed_item":"ポイント等で相殺された商品名、無ければnull","redeemed_original_price":その商品の通常価格の数値、無ければnull,"gift_card_amount":ギフトカード等で充当された金額の数値、無ければnull,"items":[{"name":"購入品名","price":数値またはnull}, "..."],"card_last4":"カード下4桁の数字、読み取れなければnull","payment_text":"支払い手段の表記、読み取れなければnull"}`,
          },
        ],
      },
    ],
  });
  const text = stripFence(joinText(res.content));
  const parsed = JSON.parse(text) as Partial<OcrResult> & { date_text?: unknown };
  // AIの返す日付は形式が揺れる（2025/10/24、和暦、年なし等）ため、サーバー側で正規化・妥当性確認する。
  // 印字そのままの表記(date_text)は並び（海外式の日/月など）の手掛かりを残しているので優先し、
  // 読めなければAIが変換したdateを使う。
  const { date_text: dateText, ...rest } = parsed;
  const date = normalizeReceiptDate(dateText, today) ?? normalizeReceiptDate(parsed.date, today);
  const discount = Number(parsed.discount_percent);
  const redeemedOriginalPrice = Number(parsed.redeemed_original_price);
  const redeemedItem = typeof parsed.redeemed_item === "string" ? parsed.redeemed_item.trim() : "";
  const giftCardAmount = Number(parsed.gift_card_amount);
  const cardLast4 = typeof parsed.card_last4 === "string" ? parsed.card_last4.replace(/[^0-9]/g, "").slice(-4) : "";
  return {
    ...rest,
    date,
    card_last4: cardLast4.length >= 2 ? cardLast4 : null,
    payment_text: typeof parsed.payment_text === "string" && parsed.payment_text.trim() ? parsed.payment_text.trim() : null,
    currency: (parsed.currency || "JPY").toUpperCase(),
    discount_percent: Number.isFinite(discount) && discount > 0 && discount < 100 ? discount : null,
    redeemed_item: redeemedItem && Number.isFinite(redeemedOriginalPrice) && redeemedOriginalPrice > 0 ? redeemedItem : null,
    redeemed_original_price: redeemedItem && Number.isFinite(redeemedOriginalPrice) && redeemedOriginalPrice > 0 ? redeemedOriginalPrice : null,
    gift_card_amount: Number.isFinite(giftCardAmount) && giftCardAmount > 0 ? giftCardAmount : null,
    items: Array.isArray(parsed.items)
      ? (parsed.items as unknown as Record<string, unknown>[])
          .filter((i) => i && typeof i.name === "string" && (i.name as string).trim().length > 0)
          .map((i) => {
            const price = Number(i.price);
            return { name: (i.name as string).trim(), price: Number.isFinite(price) && price > 0 ? price : null };
          })
      : [],
  } as OcrResult;
}

export interface ParsedExpenseEntry {
  date?: string;
  account?: string;
  category?: string;
  amount?: number;
  memo?: string;
  /** 海外通貨での支出と読み取れた場合のISO 4217コード（例: USD）。日本円ならJPYまたは省略。
   * amountはこの通貨での金額そのもの（円への換算はサーバーが行うため、AIは換算しない）。 */
  currency?: string;
}

/** 文章 → 支出エントリ配列（現行版 parseExpenseText を移植。口座推定ルールは §8-2 準拠） */
export async function parseExpenseText(
  text: string,
  accounts: { id: string; name: string }[],
  categories: string[],
  todayStr: string
): Promise<ParsedExpenseEntry[]> {
  const acctList = accounts.map((a) => `${a.id}=${a.name}`).join(", ");
  const res = await anthropic().messages.create({
    model: MODEL,
    max_tokens: 1000,
    messages: [
      {
        role: "user",
        content: `次の日本語の文章から家計簿の支出エントリを抽出し、JSON配列のみを返してください。前置きやコードブロックは不要です。複数の支出が含まれる場合は複数要素にしてください。
今日の日付: ${todayStr}（「昨日」等の相対表現はここから計算）
${accountRuleText(acctList)}
カテゴリ候補: ${categories.join("|")}
海外通貨（ドル・ユーロ・ウォンなど）での支出と読み取れる場合、amountはその通貨での金額そのままにしてください（円への換算は絶対に行わないでください。換算は別のシステムが行います）。currencyにISO 4217の3文字コード（例: USD, EUR, KRW）を入れてください。日本円ならcurrencyは省略するか"JPY"にしてください。
人数での割り勘の指示（例「3人で夜ご飯を食べて50000円だった。2人分。」）が書かれていても、amountは割らずに支払った合計額そのまま（この例なら50000）にしてください。割り勘の計算は別のシステムが行います。
形式: [{"date":"YYYY-MM-DD","account":"口座id","category":"カテゴリ","amount":金額の数値（外貨ならその通貨のまま、換算しない）,"memo":"店名や品名","currency":"外貨の場合のみISO 4217コード"}]
文章: ${text}`,
      },
    ],
  });
  const t = stripFence(joinText(res.content));
  const arr = JSON.parse(t);
  return Array.isArray(arr) ? arr : [arr];
}

/** 入力中の項目（品名・メモ等）からカテゴリを推測する。フォームのどこからでも呼べる軽量な分類専用API。 */
export async function suggestCategory(text: string, options: string[] | null): Promise<string> {
  const instruction =
    options && options.length > 0
      ? `次の候補の中から最も適切なものを1つだけ選んでください: ${options.join("|")}`
      : `内容にふさわしい短い日本語のカテゴリ名を1つ考えてください（例: 食品、日用品、ペット用品 など。長い説明は不要）。`;
  const res = await anthropic().messages.create({
    model: MODEL,
    max_tokens: 30,
    messages: [
      {
        role: "user",
        content: `次の内容を分類してください。${instruction}\n回答はカテゴリ名のみを1行で返してください。前置き・記号・引用符・説明は一切不要です。\n内容: ${text}`,
      },
    ],
  });
  const raw = joinText(res.content).trim();
  const cleaned = raw.split("\n")[0].replace(/^["「『]+|["」』]+$/g, "").trim();
  if (options && options.length > 0) {
    return options.find((o) => o === cleaned) ?? options.find((o) => cleaned.includes(o)) ?? options[options.length - 1];
  }
  return cleaned || "その他";
}

/** その日の支出一覧から日記の下書き文章を作る。日記が空のときの自動下書き用。 */
export async function draftJournalFromExpenses(
  dateStr: string,
  expenses: { category: string; amount: number; memo: string }[]
): Promise<string> {
  const lines = expenses.map((e) => `- ${e.category} ${e.amount}円${e.memo ? `（${e.memo}）` : ""}`).join("\n");
  const res = await anthropic().messages.create({
    model: MODEL,
    max_tokens: 300,
    messages: [
      {
        role: "user",
        content: `次は${dateStr}に記録された支出の一覧です。これをもとに、その日にあったことを想像した自然な日本語の日記文（2〜4文、体言止めや箇条書きではなく普通の文章）を書いてください。金額を文中にそのまま書く必要はありません。前置きや説明、タイトルは不要で、日記本文のみを返してください。\n\n${lines}`,
      },
    ],
  });
  return joinText(res.content).trim();
}

/** 日記本文から、お金を使った・受け取ったことに関係する記述だけを短く抜き出す（分類の前段）。関係する記述がなければ空配列。 */
export async function extractMoneyMentions(text: string): Promise<string[]> {
  const res = await anthropic().messages.create({
    model: MODEL,
    max_tokens: 500,
    messages: [
      {
        role: "user",
        content: `次の日記本文から、その日お金を使った・受け取ったことに関係する記述だけを、元の文をもとに1件ずつ短く抜き出してください。世間話・感想・天気・体調などお金に無関係な部分は含めないでください。該当する記述が一つもなければ空配列を返してください。
JSON配列のみを返してください（例: ["カフェで800円払った", "友達に3000円貸した"]）。前置きやコードブロックは不要です。
日記本文: ${text}`,
      },
    ],
  });
  const t = stripFence(joinText(res.content));
  try {
    const arr = JSON.parse(t);
    return Array.isArray(arr) ? arr.filter((x): x is string => typeof x === "string" && x.trim().length > 0) : [];
  } catch {
    return [];
  }
}

export interface ExtractedMoneyEvent {
  category?: string;
  account?: string;
  amount?: number;
  memo?: string;
}

/** お金に関係する記述（extractMoneyMentionsの抜き出し結果など）を、口座・カテゴリ・金額に分類する。 */
export async function extractExpensesFromJournal(
  text: string,
  accounts: { id: string; name: string }[],
  categories: string[]
): Promise<ExtractedMoneyEvent[]> {
  const acctList = accounts.map((a) => `${a.id}=${a.name}`).join(", ");
  const res = await anthropic().messages.create({
    model: MODEL,
    max_tokens: 1000,
    messages: [
      {
        role: "user",
        content: `次の日記本文から、その日実際にお金を使った出来事だけを抽出し、JSON配列のみを返してください。前置きやコードブロックは不要です。
金額がはっきり書かれていない場合は、内容から常識的な金額を推測してください（多少の誤差は許容されます、推測できたら必ず金額を入れてください）。お金の動きが全くない内容なら空配列 [] を返してください。
${accountRuleText(acctList)}
カテゴリ候補: ${categories.join("|")}
形式: [{"account":"口座id","category":"カテゴリ","amount":金額の数値,"memo":"内容の要約（10文字程度）"}]
日記本文: ${text}`,
      },
    ],
  });
  const t = stripFence(joinText(res.content));
  try {
    const arr = JSON.parse(t);
    return Array.isArray(arr) ? arr : [arr];
  } catch {
    return [];
  }
}

export interface ExtractedJournalEncounter {
  person: string;
  summary: string;
}

/** 日記本文から、その日実際に会って何かをした人物ごとに{person, summary}を抽出する
 * （「○○と前回会ったのはいつ？」に後から答えられるようにするための裏データ）。
 * knownNamesに渡した表記と一致する人物が出てきたら、その表記をなるべくそのまま使うよう促す
 * （既存の人物台帳との名寄せ精度を上げるため）。単に名前が出てきただけで実際に会った描写が
 * 無い場合は含めない。該当が無ければ空配列。 */
export async function extractJournalEncounters(text: string, knownNames: string[]): Promise<ExtractedJournalEncounter[]> {
  const res = await anthropic().messages.create({
    model: MODEL,
    max_tokens: 800,
    messages: [
      {
        role: "user",
        content: `次の日記本文から、その日に実際に会った・一緒に何かをした人物ごとに、JSON配列のみを返してください。前置きやコードブロックは不要です。
形式: [{"person":"本文中の表記（既知の人物名候補と一致するならその表記を使う）","summary":"その人と何をしたかの短い要約（15字程度）"}]
単に名前が話題に出ただけで実際に会った描写が無い場合や、家族・世帯の同居人についての日常的な記述（一緒に暮らしているだけの内容）は含めないでください。該当が一つも無ければ空配列を返してください。
既知の人物名候補: ${knownNames.length > 0 ? knownNames.join("、") : "（なし）"}
日記本文: ${text}`,
      },
    ],
  });
  const t = stripFence(joinText(res.content));
  try {
    const arr = JSON.parse(t);
    if (!Array.isArray(arr)) return [];
    return arr
      .filter((x): x is { person?: unknown; summary?: unknown } => !!x && typeof x === "object")
      .map((x) => ({ person: typeof x.person === "string" ? x.person.trim() : "", summary: typeof x.summary === "string" ? x.summary.trim() : "" }))
      .filter((x) => x.person.length > 0);
  } catch {
    return [];
  }
}

export type { MealEstimate };

export type LinePhotoKind = "meal" | "receipt" | "amazon_order" | "gym" | "other";

/** LINEに送られてきた写真が「食事」「レシート」「Amazon等の注文詳細画面」「筋トレ・運動の記録」かそれ以外かを判定する（自動振り分け用）。 */
export async function classifyLinePhoto(base64: string, mediaType: string): Promise<LinePhotoKind> {
  const res = await anthropic().messages.create({
    model: MODEL,
    max_tokens: 24,
    messages: [
      {
        role: "user",
        content: [
          { type: "image", source: { type: "base64", media_type: normalizeImageMediaType(mediaType), data: base64 } },
          {
            type: "text",
            text: "この画像は「食事・料理の写真、または食べる市販食品のパッケージ・栄養成分表示ラベルの写真（缶詰・お菓子・飲料・プロテイン等）」「レシート・領収書」「Amazon等の通販サイトの注文詳細・注文履歴のスクリーンショット、またはお店・サービスからの注文確認・予約確認・決済完了のメールや画面、モバイルオーダー・アプリ決済・チケット購入完了・利用明細など、何かにお金を払ったことが分かる画面（紙のレシート以外で、品目や金額が表示されているもの）」「筋トレ・運動の記録（トレーニングノート、マシンの表示画面、ホワイトボード等）」「それ以外」のどれですか。商品パッケージに栄養成分表示が写っている場合はmealです（レシートと混同しないこと）。meal / receipt / amazon_order / gym / other のいずれか1単語のみを返してください。",
          },
        ],
      },
    ],
  });
  const text = stripFence(joinText(res.content)).toLowerCase();
  if (text.includes("amazon_order") || text.includes("amazon")) return "amazon_order";
  if (text.includes("meal")) return "meal";
  if (text.includes("receipt")) return "receipt";
  if (text.includes("gym")) return "gym";
  return "other";
}

export interface AmazonOrderOcrResult {
  /** 「Order placed」（注文日）が読み取れればYYYY-MM-DD、読み取れなければnull。 */
  date: string | null;
  category: string;
  account?: string;
  /** 画面に表示されている商品ごとの{name, price}。複数の配送グループに分かれるスクリーンショットの場合、
   * その画像に写っている分だけでよい（1メッセージ＝1件の支出として登録するため）。 */
  items: { name: string; price: number | null }[];
  /** 店名・サービス名（「Amazon」「〇〇洋菓子店」など）。読み取れなければnull。 */
  store: string | null;
  /** 支払い方法欄のカード番号の下4桁（「ending in 0926」「末尾0926」など）。読み取れなければnull。 */
  card_last4: string | null;
  /** 支払い方法欄の表記（「Visa」「Amazonギフトカード」など）。読み取れなければnull。 */
  payment_text: string | null;
  /** 実際に支払い・購入が完了した（または確定した）ことを示す画面か。商品ページ・カートなど未購入の画面はfalse。 */
  is_purchase: boolean;
}

/** Amazon等の通販サイトの注文詳細画面のスクリーンショット → {date, category, account, items}。
 * レシートと違い、画面全体の合計（Grand Total）が必ず表示されているとは限らないため、
 * 支出金額はAIに計算させず、サーバー側でitemsの価格を合計して確定する。 */
export async function ocrAmazonOrder(
  base64: string,
  mediaType: string,
  categories: string[],
  accounts: { id: string; name: string }[]
): Promise<AmazonOrderOcrResult> {
  const acctList = accounts.map((a) => `${a.id}=${a.name}`).join(", ");
  const res = await anthropic().messages.create({
    model: MODEL,
    max_tokens: 800,
    messages: [
      {
        role: "user",
        content: [
          { type: "image", source: { type: "base64", media_type: normalizeImageMediaType(mediaType), data: base64 } },
          {
            type: "text",
            text: `この画像（通販サイトの注文詳細画面、お店・サービスからの注文確認・予約確認・決済完了メール、モバイルオーダーの注文完了画面、アプリ決済・チケット購入の完了画面など、支払いが分かる画面）を読み取り、次のJSONのみを返してください。前置きやコードブロックは不要です。
${accountRuleText(acctList)}
「Order placed」「注文日」のような注文日の記載が読み取れればYYYY-MM-DD形式で、読み取れなければnullにしてください。
画面に表示されている商品ごとに{"name":"商品名","price":その商品の価格の数値（日本円、読み取れなければnull）}を、表示されている範囲ですべて配列で入れてください（送料・割引等の行そのものは含めない）。
店名・サービス名が分かればstoreに入れてください（読み取れなければnull）。
支払い方法（Payment method / Prepayment / お支払い方法 / 決済方法）の欄にカード番号の末尾（「Card ending in 2015」なども同じ）（「ending in 0926」「末尾 0926」「****0926」など）があれば、その下4桁の数字だけをcard_last4に入れてください（金額などほかの数字と取り違えないこと。読み取れなければnull）。「470881********15」のように末尾が4桁未満しか見えない場合は、マスク（*やX）の後ろに見えている末尾の数字だけ（この例なら"15"）を入れてください。先頭側の数字（この例の470881）は絶対に入れないこと。
画面が実際に支払い・購入・注文が完了（確定）したことを示すならis_purchaseをtrue、商品ページ・カート・見積もり・広告など、まだ払っていない画面ならfalseにしてください。支払い手段の表記（「Visa」「Mastercard」「Amazonギフトカード」など）があればpayment_textにそのまま入れてください（読み取れなければnull）。
{"date":"YYYY-MM-DD（不明ならnull）","category":"${categories.join("|")} のいずれか","account":"口座id","items":[{"name":"商品名","price":数値またはnull}, "..."],"store":"店名・サービス名、読み取れなければnull","card_last4":"カード下4桁の数字、読み取れなければnull","payment_text":"支払い手段の表記、読み取れなければnull","is_purchase":true または false}`,
          },
        ],
      },
    ],
  });
  const text = stripFence(joinText(res.content));
  const parsed = JSON.parse(text) as Partial<AmazonOrderOcrResult>;
  const cardLast4 = typeof parsed.card_last4 === "string" ? parsed.card_last4.replace(/[^0-9]/g, "").slice(-4) : "";
  return {
    // 末尾2〜3桁しか見えない画面もあるため、2桁以上なら残す（照合はresolvePaymentMethod側で行う）。
    card_last4: cardLast4.length >= 2 ? cardLast4 : null,
    is_purchase: parsed.is_purchase !== false,
    payment_text: typeof parsed.payment_text === "string" && parsed.payment_text.trim() ? parsed.payment_text.trim() : null,
    store: typeof parsed.store === "string" && parsed.store.trim() ? parsed.store.trim() : null,
    date: typeof parsed.date === "string" && parsed.date.trim() ? parsed.date.trim() : null,
    category: typeof parsed.category === "string" && parsed.category ? parsed.category : "その他",
    account: typeof parsed.account === "string" ? parsed.account : undefined,
    items: Array.isArray(parsed.items)
      ? (parsed.items as unknown as Record<string, unknown>[])
          .filter((i) => i && typeof i.name === "string" && (i.name as string).trim().length > 0)
          .map((i) => {
            const price = Number(i.price);
            return { name: (i.name as string).trim(), price: Number.isFinite(price) && price > 0 ? price : null };
          })
      : [],
  };
}

export type LineTextIntent = "meal" | "expense" | "income" | "smarthome" | "savings" | "gym" | "unknown";

/** LINEに送られてきた文章メッセージが「食事」「支出」「収入」「家電操作」「節約アクション」「筋トレ・運動」のどれについての話かを判定する（自動振り分け用）。 */
export async function classifyLineText(text: string): Promise<LineTextIntent> {
  const res = await anthropic().messages.create({
    model: MODEL,
    max_tokens: 10,
    messages: [
      {
        role: "user",
        content: `次のメッセージは「食事の内容」「支出（単に買い物などお金を使った内容）」「収入（お金が入った内容）」「家電の操作やシーンの実行（照明・エアコン・鍵など）」「節約アクション（工夫して支出を抑えた・安く買った・ポイントを使ったなど、節約につながる行動の報告）」「筋トレ・運動の記録（種目名と重量・回数、または時間・距離などの報告）」「それ以外」のどれに一番近いですか。単なる買い物の報告はexpense、割引で買った・自炊で節約した・ポイントで支払ったなど「工夫して安くした」という要素があればsavingsです。「ヨーグルト300グラム」「バナナ1本」のように、金額を伴わず食材名と分量・個数だけが書かれている（「食べた」等の動詞が無い）場合もmealです。meal / expense / income / smarthome / savings / gym / unknown のいずれか1単語のみを返してください。\nメッセージ: ${text}`,
      },
    ],
  });
  const t = stripFence(joinText(res.content)).toLowerCase().replace(/\s+/g, "");
  if (t.includes("smarthome")) return "smarthome";
  if (t.includes("savings")) return "savings";
  if (t.includes("gym")) return "gym";
  if (t.includes("meal")) return "meal";
  if (t.includes("expense")) return "expense";
  if (t.includes("income")) return "income";
  return "unknown";
}

/** 節約アクションの説明文が、既存の節約アクション一覧のどれかと同じ行動の繰り返しかどうかを判定する。
 * 一致すればそのidを、新しい種類の行動なら null を返す。既存の習慣を毎回別カード・別金額として
 * 登録してしまわないように、LINEからの登録時に使う（既存カードへの複製登録に振り分けるため）。 */
export async function matchSavingsAction(
  text: string,
  existing: { id: string; title: string; keywords: string[] }[]
): Promise<string | null> {
  if (existing.length === 0) return null;
  const listing = existing.map((e) => `${e.id}: ${e.title}（${e.keywords.join("、")}）`).join("\n");
  const res = await anthropic().messages.create({
    model: MODEL,
    max_tokens: 50,
    messages: [
      {
        role: "user",
        content: `次のメッセージが、下の「既存の節約アクション一覧」のどれかと同じ種類の行動の繰り返しだと判断できる場合は、そのidだけを返してください。厳密に同一である必要はなく、同じ習慣・同じ工夫の繰り返しとみなせれば一致とみなしてください。どれとも一致しない新しい種類の行動であれば、"none"とだけ返してください。id、または"none"以外の文字は一切含めないでください。

既存の節約アクション一覧:
${listing}

メッセージ: ${text}`,
      },
    ],
  });
  const raw = joinText(res.content).trim();
  const match = existing.find((e) => raw.includes(e.id));
  return match ? match.id : null;
}

/** 商品名・行動の内容を一目で表す絵文字を1つだけ選ぶ（割引購入カードなど、金額計算をAIに頼らない
 * 節約アクション登録経路で使う軽量な補助呼び出し）。 */
export async function pickEmoji(text: string): Promise<string> {
  const res = await anthropic().messages.create({
    model: MODEL,
    max_tokens: 20,
    messages: [
      {
        role: "user",
        content: `次の商品・行動の内容を一目で表す絵文字を1つだけ返してください。絵文字以外の文字は一切含めないでください。\n内容: ${text}`,
      },
    ],
  });
  const raw = joinText(res.content).trim();
  return raw.slice(0, 8) || "🏷️";
}

export interface SmartHomeCommandResult {
  type: "device" | "scene" | "unknown";
  id: string | null;
  command: string | null;
}

/** 家電操作の自然文 → 対象デバイス/シーンとコマンド。実在するデバイス・シーン一覧を渡して、その中から選ばせる（幻覚防止）。 */
export async function interpretSmartHomeCommand(
  text: string,
  devices: { id: string; name: string; type: string }[],
  scenes: { id: string; name: string }[]
): Promise<SmartHomeCommandResult> {
  const deviceList = devices.map((d) => `${d.id}=${d.name}(${d.type})`).join(", ") || "なし";
  const sceneList = scenes.map((s) => `${s.id}=${s.name}`).join(", ") || "なし";
  const res = await anthropic().messages.create({
    model: MODEL,
    max_tokens: 200,
    messages: [
      {
        role: "user",
        content: `次のメッセージが、下のデバイス一覧のどれかを操作したいのか、シーン一覧のどれかを実行したいのかを判定してください。
デバイス一覧（id=名前(種類)）: ${deviceList}
シーン一覧（id=名前）: ${sceneList}
デバイスの場合、コマンドは種類に応じて turnOn / turnOff / press / lock / unlock / open / close / pause のいずれかを選んでください（例: Curtainならopen/close、Lockならlock/unlock、それ以外は基本turnOn/turnOff）。
一覧の中に明確に一致するものが無ければtype:"unknown"にしてください。次のJSONのみを返してください。前置きやコードブロックは不要です。
{"type":"device"|"scene"|"unknown","id":"該当するid（無ければnull）","command":"デバイスの場合のコマンド（シーン・unknownならnull）"}
メッセージ: ${text}`,
      },
    ],
  });
  const t = stripFence(joinText(res.content));
  return JSON.parse(t) as SmartHomeCommandResult;
}

export interface ParsedIncomeEntry {
  name: string;
  amount: number;
}

/** 文章 → 収入エントリ（名前・金額）。LINEからの収入登録用。 */
export async function extractIncomeFromText(text: string): Promise<ParsedIncomeEntry> {
  const res = await anthropic().messages.create({
    model: MODEL,
    max_tokens: 200,
    messages: [
      {
        role: "user",
        content: `次の文章から収入の内容を抽出し、次のJSONのみを返してください。前置きやコードブロックは不要です。
{"name":"収入の名前（給料、副業、ボーナスなど。20文字程度）","amount":金額の数値}
文章: ${text}`,
      },
    ],
  });
  const t = stripFence(joinText(res.content));
  return JSON.parse(t) as ParsedIncomeEntry;
}

/** 食事写真 → {description, calories, protein_g, fat_g, carb_g}。大まかな推定であることを前提とする。 */
export async function estimateMealNutrition(base64: string, mediaType: string): Promise<MealEstimate> {
  return requestMealEstimate([
    { type: "image", source: { type: "base64", media_type: normalizeImageMediaType(mediaType), data: base64 } },
    {
      type: "text",
      text: `この写真から、食べた（食べる）ものの内容とおおよその栄養価を推定してください。厳密な計測ではなく大まかな目安でよいので、写真に何らかの食べ物・飲み物・食品が写っていれば必ず数値を返してください。料理名が特定できない場合でも、見た目から材料と量を推測して概算値を返すこと（「分からない」という回答は不可）。
市販食品のパッケージや栄養成分表示ラベルが写っている場合は、推測ではなくラベルに印字された数値をそのまま読み取ってください。「1缶当たり」「1袋当たり」ならその数値をそのまま使い、「100g当たり」表記で内容量が別に書かれている場合は内容量分に換算してください。descriptionには商品名（例:「シーチキンマイルド1缶」）を入れてください。
ラベルの数値が読み取れず、商品名だけが分かる市販商品の場合のみ、Web検索でその商品の栄養成分を調べてください。手料理や外食の写真では検索は不要です。
回答は次のJSONのみ。前置き・説明・コードブロックは一切付けないこと。
{"description":"料理名・商品名の簡潔な説明（15文字程度）","calories":総カロリーの数値(kcal),"protein_g":タンパク質の数値(g),"fat_g":脂質の数値(g),"carb_g":炭水化物の数値(g)}`,
    },
  ]);
}

/** 食事の文章の説明 → {description, calories, protein_g, fat_g, carb_g}。写真が無いときのテキスト入力用。
 * 外食は具体的に何を食べたか書くのが面倒・難しいことが多いため、店名＋満腹度（1〜10割）だけの
 * 報告にも対応する（例:「サイゼリヤで外食、満腹度8割」）。 */
export async function estimateMealNutritionFromText(description: string): Promise<MealEstimate> {
  return requestMealEstimate(`次の食事の説明から、内容とおおよその栄養価を推定してください。厳密な計測ではなく大まかな目安でよいので、必ず数値を返してください。
外食の店名だけが書かれていて具体的に何を食べたかの記載が無い場合（例:「サイゼリヤで外食した」）は、その店の一般的なメニュー構成・価格帯・提供カロリーの傾向から、その店で標準的な1食分の内容を推定してください。
「満腹度○割」「満腹度○/10」のように満腹度（1〜10割）の記載がある場合、10割をその店での標準的な1食分の満腹とみなし、その割合に比例させてカロリー・PFCを増減させてください（例: 満腹度6割なら標準的な1食分のおよそ6割の量として計算する）。満腹度の記載が無ければ10割（標準的な1食分）として計算してください。
プロテインパウダー・サプリメント・市販のパッケージ食品など、具体的な商品名・ブランド名が含まれていて、一般的な知識だけでは1食分（1スクープ・1袋など）あたりの正確なカロリー・PFCに自信が持てない場合は、Web検索でその商品の公式な栄養成分表示を調べてから数値を出してください。検索しても見つからない場合は、同種の商品の一般的な値で構わないので必ず数値は返してください。
回答は次のJSONのみ。前置き・説明・コードブロックは一切付けないこと。
{"description":"料理名や内容の簡潔な説明（15文字程度。店名だけの場合は店名と満腹度を含める）","calories":総カロリーの数値(kcal),"protein_g":タンパク質の数値(g),"fat_g":脂質の数値(g),"carb_g":炭水化物の数値(g)}
食事の説明: ${description}`);
}

export interface MealPrepEstimate {
  name: string;
  calories: number;
  protein_g: number;
  fat_g: number;
  carb_g: number;
}

/** 作り置き（まとめて作った料理）の説明文 → 総重量totalWeightGぶん全体の{name, calories, protein_g,
 * fat_g, carb_g}。estimateMealNutritionFromTextと違い「1食分」ではなく「指定した総重量まるごと」の
 * 合計値を出す点に注意（作り置きを登録するときに一度だけ計算し、以降は食べたグラム数で按分する）。 */
export async function estimateMealPrepNutrition(description: string, totalWeightG: number): Promise<MealPrepEstimate> {
  const res = await anthropic().messages.create({
    model: MODEL,
    max_tokens: 400,
    messages: [
      {
        role: "user",
        content: `次は、まとめて作り置きした料理の内容の説明です。1人前・1食分ではなく、合計${totalWeightG}g分（この量まるごと）のおおよその栄養価を推定してください。厳密な計測ではなく大まかな目安でよいので、必ず数値を返してください。次のJSONのみを返してください。前置きやコードブロックは不要です。
{"name":"料理名（15文字程度）","calories":合計${totalWeightG}g分の総カロリーの数値(kcal),"protein_g":合計${totalWeightG}g分のタンパク質の数値(g),"fat_g":合計${totalWeightG}g分の脂質の数値(g),"carb_g":合計${totalWeightG}g分の炭水化物の数値(g)}
作り置きの内容: ${description}`,
      },
    ],
  });
  const text = stripFence(joinText(res.content));
  return JSON.parse(text) as MealPrepEstimate;
}

/** 作り置きのできあがり全体の写真 → 総重量totalWeightGぶん全体の栄養価推定。 */
export async function estimateMealPrepNutritionFromPhoto(base64: string, mediaType: string, totalWeightG: number): Promise<MealPrepEstimate> {
  const res = await anthropic().messages.create({
    model: MODEL,
    max_tokens: 400,
    messages: [
      {
        role: "user",
        content: [
          { type: "image", source: { type: "base64", media_type: normalizeImageMediaType(mediaType), data: base64 } },
          {
            type: "text",
            text: `この写真は、まとめて作り置きした料理のできあがり全体です。写真の見た目と、これが合計${totalWeightG}g分（この量まるごと）であるという情報から、1人前・1食分ではなく総量ぶん全体のおおよその栄養価を推定してください。厳密な計測ではなく大まかな目安でよいので、必ず数値を返してください。次のJSONのみを返してください。前置きやコードブロックは不要です。
{"name":"料理名（15文字程度）","calories":合計${totalWeightG}g分の総カロリーの数値(kcal),"protein_g":合計${totalWeightG}g分のタンパク質の数値(g),"fat_g":合計${totalWeightG}g分の脂質の数値(g),"carb_g":合計${totalWeightG}g分の炭水化物の数値(g)}`,
          },
        ],
      },
    ],
  });
  const text = stripFence(joinText(res.content));
  return JSON.parse(text) as MealPrepEstimate;
}

/** 家計アドバイザー。system はサーバーが§5準拠で構築したコンテキスト。 */
export async function runAdvisor(
  system: string,
  messages: { role: "user" | "assistant"; content: string }[]
): Promise<string> {
  const res = await anthropic().messages.create({
    model: MODEL,
    max_tokens: 1200,
    system,
    messages,
  });
  return joinText(res.content) || "回答を生成できませんでした。";
}

export interface ExtractedRecord {
  category: string;
  date: string | null;
  title: string;
  metrics: { label: string; value: string }[];
}

function recordCategoryHint(existingCategories: string[]): string {
  return existingCategories.length > 0
    ? `既存のカテゴリ: ${existingCategories.join("、")}。内容が既存カテゴリのいずれかと明らかに同じ種類の記録であれば、そのカテゴリ名をそのまま使ってください（表記ゆれを作らない）。どれにも当てはまらなければ、短く分かりやすい新しいカテゴリ名を考えてください（例: 体組成、ランニング、ボルダリング、水泳 など）。`
    : `カテゴリが未登録なので、内容から短く分かりやすいカテゴリ名を考えてください（例: 体組成、ランニング、ボルダリング、水泳 など）。`;
}

function finalizeExtractedRecord(parsed: Partial<ExtractedRecord>): ExtractedRecord {
  return {
    category: (parsed.category || "その他").trim(),
    date: parsed.date ?? null,
    title: (parsed.title || "").trim(),
    metrics: Array.isArray(parsed.metrics) ? parsed.metrics.filter((m) => m && typeof m.label === "string" && typeof m.value === "string") : [],
  };
}

/** 体組成計の「部位別」画面のように項目数が非常に多い記録では、max_tokensの上限でmetrics配列の
 * 途中でJSONが切れてしまうことがある。その場合でも、最後まで完全に生成されていた
 * {"label":"...","value":"..."} だけを拾って部分的にでも復元する（0件で失敗させるより、
 * 読み取れた分だけでも登録できた方がよいため）。 */
function repairTruncatedRecordJson(raw: string): ExtractedRecord | null {
  const metricsIdx = raw.indexOf('"metrics"');
  if (metricsIdx === -1) return null;
  const arrStart = raw.indexOf("[", metricsIdx);
  if (arrStart === -1) return null;

  const objRe = /\{\s*"label"\s*:\s*"((?:[^"\\]|\\.)*)"\s*,\s*"value"\s*:\s*"((?:[^"\\]|\\.)*)"\s*\}/g;
  objRe.lastIndex = arrStart;
  const metrics: { label: string; value: string }[] = [];
  let m: RegExpExecArray | null;
  while ((m = objRe.exec(raw))) {
    metrics.push({ label: JSON.parse(`"${m[1]}"`), value: JSON.parse(`"${m[2]}"`) });
  }
  if (metrics.length === 0) return null;

  const categoryMatch = raw.match(/"category"\s*:\s*"((?:[^"\\]|\\.)*)"/);
  const dateMatch = raw.match(/"date"\s*:\s*("(?:[^"\\]|\\.)*"|null)/);
  const titleMatch = raw.match(/"title"\s*:\s*"((?:[^"\\]|\\.)*)"/);
  return {
    category: categoryMatch ? JSON.parse(`"${categoryMatch[1]}"`) : "その他",
    date: dateMatch && dateMatch[1] !== "null" ? (JSON.parse(dateMatch[1]) as string) : null,
    title: titleMatch ? JSON.parse(`"${titleMatch[1]}"`) : "",
    metrics,
  };
}

function parseExtractedRecord(text: string): ExtractedRecord {
  const cleaned = stripFence(text);
  try {
    return finalizeExtractedRecord(JSON.parse(cleaned) as Partial<ExtractedRecord>);
  } catch {
    const repaired = repairTruncatedRecordJson(cleaned);
    if (repaired) return repaired;
    throw new Error("記録の解析結果を読み取れませんでした（出力が途中で切れた可能性があります）");
  }
}

const RECORD_JSON_FORMAT =
  '{"category":"カテゴリ名","date":"YYYY-MM-DD（分かればそれ、無ければnull）","title":"この記録の短いタイトル（15文字程度、例: 体組成測定、皇居5km走）","metrics":[{"label":"項目名","value":"値（単位込みでよい。例: 84.1kg、29.1、5:12/km）"}]}';

/** 任意の「記録」の写真（体組成計・ランニングアプリ・ボルダリングの記録など何でもよい）から、
 * カテゴリ・日付・タイトル・項目一覧を抽出する。既存カテゴリに明らかに一致すればそれを再利用し、
 * カテゴリが乱立しないようにする。 */
export async function extractRecordFromPhoto(base64: string, mediaType: string, existingCategories: string[]): Promise<ExtractedRecord> {
  const res = await anthropic().messages.create({
    model: MODEL,
    // 体組成計の「部位別」画面など、項目数が非常に多い記録でmetrics配列が上限で
    // 切れないよう、他の抽出系より大きめに取る。
    max_tokens: 4000,
    messages: [
      {
        role: "user",
        content: [
          { type: "image", source: { type: "base64", media_type: normalizeImageMediaType(mediaType), data: base64 } },
          {
            type: "text",
            text: `この画像は、体組成計の測定結果・ランニングアプリの記録・ボルダリングの記録など、何らかの個人の記録です。画像から読み取れる情報をもとに、次のJSONのみを返してください。前置きやコードブロックは不要です。
${recordCategoryHint(existingCategories)}
${RECORD_JSON_FORMAT}
画像から読み取れる主要な数値・項目はできるだけ全てmetricsに含めてください。文字や数値がほとんど読み取れない画像なら、metricsは空配列にしてください。`,
          },
        ],
      },
    ],
  });
  return parseExtractedRecord(joinText(res.content));
}

/** 任意の「記録」の文章での説明（写真が無いとき）から、カテゴリ・日付・タイトル・項目一覧を抽出する。 */
export async function extractRecordFromText(text: string, existingCategories: string[], todayStr: string): Promise<ExtractedRecord> {
  const res = await anthropic().messages.create({
    model: MODEL,
    max_tokens: 4000,
    messages: [
      {
        role: "user",
        content: `次の文章は、体組成の測定結果・ランニングの記録・ボルダリングの記録など、何らかの個人の記録の説明です。内容から読み取れる情報をもとに、次のJSONのみを返してください。前置きやコードブロックは不要です。
今日の日付: ${todayStr}（文中に日付が無ければこれを使う。「昨日」等の相対表現や「8/5」のような月日のみの表記は、ここを基準に計算・補完すること）
${recordCategoryHint(existingCategories)}
${RECORD_JSON_FORMAT}
文章から読み取れる主要な数値・項目はできるだけ全てmetricsに含めてください。
記録の説明: ${text}`,
      },
    ],
  });
  return parseExtractedRecord(joinText(res.content));
}

export interface ExtractedGymItem {
  exercise_name: string;
  matched_exercise_id: string | null;
  type: "strength" | "cardio";
  sets: { weight: number; reps: number }[];
  duration_minutes: number | null;
  distance_km: number | null;
  note: string;
}

function gymExerciseHint(existing: { id: string; name: string }[]): string {
  return existing.length > 0
    ? `既存の種目一覧: ${existing.map((e) => `${e.id}=${e.name}`).join("、")}。読み取った種目名が既存のいずれかと明らかに同じ種目であれば、matched_exercise_idにそのidをそのまま入れてください（表記ゆれは同一とみなしてよい）。どれにも当てはまらなければmatched_exercise_idはnullにしてください。`
    : "既存の種目はまだ登録されていません。matched_exercise_idは常にnullにしてください。";
}

function parseExtractedGymItems(text: string): ExtractedGymItem[] {
  const parsed = JSON.parse(stripFence(text)) as { items?: Partial<ExtractedGymItem>[] };
  const items = Array.isArray(parsed.items) ? parsed.items : [];
  return items
    .filter((it): it is Partial<ExtractedGymItem> & { exercise_name: string } => !!it && typeof it.exercise_name === "string" && it.exercise_name.trim() !== "")
    .map((it) => ({
      exercise_name: it.exercise_name.trim(),
      matched_exercise_id: typeof it.matched_exercise_id === "string" ? it.matched_exercise_id : null,
      type: it.type === "cardio" ? "cardio" : "strength",
      sets: Array.isArray(it.sets)
        ? it.sets.filter((s): s is { weight: number; reps: number } => !!s && typeof s.weight === "number" && typeof s.reps === "number")
        : [],
      duration_minutes: typeof it.duration_minutes === "number" ? it.duration_minutes : null,
      distance_km: typeof it.distance_km === "number" ? it.distance_km : null,
      note: typeof it.note === "string" ? it.note : "",
    }));
}

const GYM_JSON_FORMAT =
  '{"items":[{"exercise_name":"種目名","matched_exercise_id":"一致する既存種目のid、無ければnull","type":"strength または cardio","sets":[{"weight":重量kgの数値（自重なら0）,"reps":回数の数値}],"duration_minutes":有酸素の時間（分）の数値、無ければnull,"distance_km":有酸素の距離(km)の数値、無ければnull,"note":"補足メモ（無ければ空文字）"}]}';

/** 筋トレ・運動の記録の写真（トレーニングノート、マシンの表示画面、ホワイトボード等）から、
 * 種目ごとの重量・回数（または時間・距離）を抽出する。複数種目が写っていればすべて拾う。 */
export async function extractGymLogFromPhoto(
  base64: string,
  mediaType: string,
  existing: { id: string; name: string }[]
): Promise<ExtractedGymItem[]> {
  const res = await anthropic().messages.create({
    model: MODEL,
    max_tokens: 1200,
    messages: [
      {
        role: "user",
        content: [
          { type: "image", source: { type: "base64", media_type: normalizeImageMediaType(mediaType), data: base64 } },
          {
            type: "text",
            text: `この画像は筋トレ・運動の記録です（トレーニングノート、マシンの表示画面、ホワイトボード等）。写っている種目ごとに、次のJSONのみを返してください。前置きやコードブロックは不要です。
重量×回数を使う筋トレならtype="strength"でsetsに各セットの重量・回数を入れてください（自重トレーニングはweightを0にしてください）。時間・距離を使う有酸素運動ならtype="cardio"でduration_minutes/distance_kmを入れ、setsは空配列にしてください。
${gymExerciseHint(existing)}
${GYM_JSON_FORMAT}
複数の種目が写っていればitemsに複数含めてください。内容がほとんど読み取れない画像ならitemsは空配列にしてください。`,
          },
        ],
      },
    ],
  });
  return parseExtractedGymItems(joinText(res.content));
}

/** 筋トレ・運動の記録の文章（写真が無いとき）から、種目ごとの重量・回数（または時間・距離）を抽出する。 */
export async function extractGymLogFromText(text: string, existing: { id: string; name: string }[]): Promise<ExtractedGymItem[]> {
  const res = await anthropic().messages.create({
    model: MODEL,
    max_tokens: 1200,
    messages: [
      {
        role: "user",
        content: `次の文章は筋トレ・運動の記録の報告です。内容から読み取れる種目ごとに、次のJSONのみを返してください。前置きやコードブロックは不要です。
重量×回数を使う筋トレならtype="strength"でsetsに各セットの重量・回数を入れてください（例:「ベンチプレス60kg10回8回8回」→3セット。自重トレーニングはweightを0に）。時間・距離を使う有酸素運動ならtype="cardio"でduration_minutes/distance_kmを入れ、setsは空配列にしてください。
${gymExerciseHint(existing)}
${GYM_JSON_FORMAT}
複数の種目が書かれていればitemsに複数含めてください。
記録の内容: ${text}`,
      },
    ],
  });
  return parseExtractedGymItems(joinText(res.content));
}

export interface SavingsEstimate {
  title: string;
  estimated_saving: number;
  reasoning: string;
  keywords: string[];
  emoji: string;
}

/** 工夫して支出を抑えた行動の説明文から、その経済効果（節約額の推定）をAIで見積もる。
 * 一般的な市場価格・相場をもとにした概算でよく、厳密な計算は求めない（多少の誤差は許容）。 */
export async function estimateSavingsAction(description: string, todayStr: string): Promise<SavingsEstimate> {
  const res = await anthropic().messages.create({
    model: MODEL,
    max_tokens: 500,
    messages: [
      {
        role: "user",
        content: `次は、工夫して支出を抑えた・節約した行動の説明です。今日の日付: ${todayStr}
一般的な市場価格や相場をもとに、この行動によって節約できたと考えられる金額（円）を現実的に見積もってください。厳密な計算は不要ですが、根拠のある妥当な金額にしてください（例えば「自家製ヨーグルトを1.1kg作った」なら、同量の市販ヨーグルトの実勢価格を基準に考える。「ポイントで支払った」なら、使ったポイント分の金額をそのまま節約額とする）。何も節約になっていない・金額を見積もれない内容であれば0にしてください。
説明文に実際に支払った金額（例:「支払620円」「まとめ買いで3200円」など）が含まれている場合は、その金額を実際の支払額として扱い、通常（バラ買い・定価）で購入した場合の想定金額との差額を節約額としてください。相場の推測に頼らず、書かれている支払額を優先してください。

次のJSONのみを返してください。前置きやコードブロックは不要です。
{"title":"行動を表す短いタイトル（15文字程度、例: 自家製ヨーグルトで節約）","estimated_saving":節約額の数値（円、0以上の整数）,"reasoning":"金額の根拠を1〜2文の日本語で（例: 市販の同量のヨーグルトは通常500円前後のため）","keywords":["検索用の日本語キーワードを3〜6個程度。行動の種類・使った物・カテゴリなど"],"emoji":"行動の内容を一目で表す絵文字を1つだけ（例: コーヒーの自炊なら☕、食品なら🥗、ポイント利用なら🎟️など）"}

行動の説明: ${description}`,
      },
    ],
  });
  const t = stripFence(joinText(res.content));
  const parsed = JSON.parse(t) as Partial<SavingsEstimate>;
  return {
    title: (String(parsed.title ?? "").trim() || "節約アクション").slice(0, 60),
    estimated_saving: Math.max(0, Math.round(Number(parsed.estimated_saving) || 0)),
    reasoning: String(parsed.reasoning ?? "").trim(),
    keywords: Array.isArray(parsed.keywords)
      ? parsed.keywords.map((k) => String(k).trim()).filter(Boolean).slice(0, 8)
      : [],
    emoji: String(parsed.emoji ?? "").trim().slice(0, 8) || "💡",
  };
}

/** 日次・週次ダイジェスト（前日/先週のまとめ）を生成する。promptはlib/digestContext.tsで構築したもの。 */
export async function generateDigest(prompt: string, maxTokens: number): Promise<string> {
  // 生活tipsと同じ理由（適応的思考の分も max_tokens に含まれる）で、本文の目安より十分大きい上限にする。
  // 本文が取れなかった場合は失敗文を返さず例外にする（呼び出し元が保存しないようにするため。
  // 失敗文を保存すると「生成済み」として扱われ、作り直されなくなる）。
  const budget = Math.max(maxTokens * 4, 4_000);
  let diagnostic = "";
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const res = await anthropic().messages.create({
        model: MODEL,
        max_tokens: budget,
        output_config: { effort: "low" },
        messages: [{ role: "user", content: prompt }],
      });
      const text = joinText(res.content).trim();
      if (text) return text;
      diagnostic = `stop=${res.stop_reason} output_tokens=${res.usage?.output_tokens}`;
      console.error(`digest: empty text (attempt ${attempt}) ${diagnostic}`);
    } catch (e) {
      diagnostic = e instanceof Error ? e.message : String(e);
      console.error(`digest request failed (attempt ${attempt})`, e);
    }
  }
  throw new Error(`ダイジェストを生成できませんでした: ${diagnostic}`);
}

/** 銘柄・テーマのリサーチ（web_search有効）。現行版 runResearch を移植。 */
export async function runResearch(query: string): Promise<string> {
  const res = await anthropic().messages.create({
    model: MODEL,
    max_tokens: 1500,
    messages: [
      {
        role: "user",
        content: `個人投資家向けに、次のテーマ・銘柄について最新情報を調べて日本語で簡潔にまとめてください。概要、直近の動向、代表的な投資手段（銘柄・ETF・投信など）、留意すべきリスクを含めてください。特定の売買推奨はせず、事実ベースで。

テーマ: ${query}`,
      },
    ],
    tools: [{ type: "web_search_20260209", name: "web_search" }],
  });
  return joinText(res.content) || "結果を取得できませんでした。";
}

/** LINEに1日数回送る生活tips用。useWebSearchがtrueならweb検索を使う（前日ニュースダイジェスト用）。
 * maxTokensは呼び出し側（lib/lineDailyTips.ts）が指定する「本文の分量の目安」。
 * 呼び出し側が<output>タグで本文を抽出する前提の、タグ込みの生テキストを返す。
 *
 * 生成が失敗しやすかった原因への対策。
 * 1) 現行のSonnetはthinkingを指定しないと「適応的思考」が有効になり、思考分も max_tokens に
 *    含まれる。コーナーごとの目安（700〜2000）をそのまま上限にしていたため、思考が長引いた回は
 *    本文が1文字も返らないまま打ち切られていた（ニュース・健康コーナーで頻発していた）。
 *    上限は目安の数倍まで引き上げ、effortを下げて思考の長さ自体も抑える。
 * 2) web検索を使うと、サーバー側の検索ループが上限に達した合図として stop_reason="pause_turn"
 *    が返ることがある。この応答には本文がまだ無い（検索中の独り言だけのことがある）ため、
 *    応答をそのまま会話に積み直してターンを続行する。
 * 3) 1と2で1回の生成が長くなり、今度は関数の実行時間上限（60秒）に先に当たって
 *    502/504になり、cronのジョブ自体が失敗するようになった。そのためAI呼び出しには
 *    自前の制限時間を持たせ（SDKのtimeout・リトライ無効）、検索回数も絞って、
 *    関数が打ち切られる前に必ずこちらで諦めるようにしている。
 * 本文が取れなければ例外にする。呼び出し元は記録・送信を行わないので、次回の追いつき配信で
 * 再試行される（失敗文を送らない・記録しない）。 */

/** 1コーナーの生成にかけてよい時間。関数の実行上限(60秒)より十分小さくして、
 * Vercel側で打ち切られる（=ジョブが失敗する）前に自分で諦める。 */
const TIP_DEADLINE_MS = 42_000;

export async function generateDailyTip(prompt: string, useWebSearch: boolean, maxTokens: number): Promise<string> {
  const startedAt = Date.now();
  const remainingMs = () => TIP_DEADLINE_MS - (Date.now() - startedAt);
  // 検索回数を絞る（既定のままだと検索と地の文で時間とトークンを使い切ってしまう）。
  const toolOptions = useWebSearch
    ? { tools: [{ type: "web_search_20260209" as const, name: "web_search" as const, max_uses: 3 }] }
    : {};
  const budget = Math.max(maxTokens * 4, useWebSearch ? 8_000 : 4_000);
  const call = (messages: Anthropic.MessageParam[]) =>
    anthropic().messages.create(
      {
        model: MODEL,
        max_tokens: budget,
        // 思考を短めに抑える。分量・構成はプロンプト側で細かく指定しているので、
        // effortを下げても記事の中身は変わらない。
        output_config: { effort: "low" },
        messages,
        ...toolOptions,
      },
      // 残り時間を超えないようにし、SDKの自動リトライで二重に時間を使わないようにする。
      { timeout: Math.max(remainingMs(), 5_000), maxRetries: 0 }
    );

  // web検索ありの回は1回で時間を使い切るため、やり直しは次回のcronに任せる。
  const maxAttempts = useWebSearch ? 1 : 2;
  let diagnostic = "";

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const messages: Anthropic.MessageParam[] = [{ role: "user", content: prompt }];
      const parts: string[] = [];
      let res = await call(messages);
      parts.push(joinText(res.content));

      // pause_turnは「検索ループが一旦止まった」だけなので、応答を積み直して続行する
      // （残り時間があるうちだけ。最大3回）。
      for (let i = 0; i < 3 && res.stop_reason === "pause_turn" && remainingMs() > 12_000; i++) {
        messages.push({ role: "assistant", content: res.content });
        res = await call(messages);
        parts.push(joinText(res.content));
      }

      const text = parts.join("\n").trim();
      if (text) return text;
      diagnostic = `stop=${res.stop_reason} output_tokens=${res.usage?.output_tokens}`;
      console.error(`daily tip: empty text (attempt ${attempt}, webSearch=${useWebSearch}) ${diagnostic}`);
    } catch (e) {
      diagnostic = e instanceof Error ? e.message : String(e);
      console.error(`daily tip request failed (attempt ${attempt}, webSearch=${useWebSearch})`, e);
    }
    if (remainingMs() < 10_000) break;
  }
  throw new Error(`生活tipsの本文を生成できませんでした: ${diagnostic}`);
}

export interface WeeklyBodyReviewNarrative {
  good: string[];
  improve: string[];
}

/** 週次の体づくりレビュー: サーバー側で計算済みの事実（達成度スコア・実績値）をもとに、
 * 「良かった点」「改善点」を簡潔な日本語の箇条書きにする。数値の再計算・新しい事実の創作はさせない
 * （渡した事実の言語化・コーチング的な解釈だけを担当させる）。 */
export async function generateWeeklyBodyReview(facts: string): Promise<WeeklyBodyReviewNarrative> {
  const res = await anthropic().messages.create({
    model: MODEL,
    max_tokens: 600,
    messages: [
      {
        role: "user",
        content: `あなたはボディメイクのコーチです。次のユーザーの直近1週間の実績データ（すべて事実。数値を新たに計算したり創作したりしないでください）をもとに、「良かった点」を2〜3個、「改善点」を2〜3個、それぞれ日本語で1文（20字前後）の簡潔な箇条書きにしてください。数値をそのまま読み上げるのではなく、何が良い/何を直すべきかが一目で伝わる書き方にしてください。データが少ない項目は、その旨を改善点に含めてもかまいません（例:「食事の記録をもっと増やす」）。
JSON形式のみで返してください（前置き・コードブロック不要）: {"good":["...", "..."],"improve":["...", "..."]}
実績データ:
${facts}`,
      },
    ],
  });
  const text = stripFence(joinText(res.content));
  try {
    const parsed = JSON.parse(text) as { good?: unknown; improve?: unknown };
    const asStrings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.trim().length > 0) : []);
    return { good: asStrings(parsed.good), improve: asStrings(parsed.improve) };
  } catch {
    return { good: [], improve: [] };
  }
}

export interface YearHighlight {
  date: string;
  title: string;
  description: string;
  importance: "major" | "normal";
}

/** 年間タイムライン機能: 1年分の日記（本人の分のみ）＋その日の支出メモから、タイムラインに載せる
 * 出来事を抜き出す。人生の節目だけでなく、祭り・花火大会・けんかなど思い出に残る日も対象にする。
 * 抽出結果は本人にしか表示されないが、年末の振り返り等でパートナーと一緒に見る場面もあり得るため、
 * 極端にプライベートな内容は選ばないようプロンプトで指示している。 */
export async function extractYearHighlightsFromJournal(
  year: number,
  entries: { date: string; body: string; expenseNote?: string }[]
): Promise<YearHighlight[]> {
  const capped = entries.slice(0, 200);
  const body = capped
    .map((e) => `${e.date}: ${e.body.slice(0, 300)}${e.expenseNote ? `（その日の支出: ${e.expenseNote}）` : ""}`)
    .join("\n\n");
  const res = await anthropic().messages.create({
    model: MODEL,
    max_tokens: 2000,
    messages: [
      {
        role: "user",
        content: `あなたは日記から、その年のタイムラインに載せる出来事を抜き出す編集者です。以下は${year}年の日記です（日付: 本文。その日に支出の記録があれば参考として添えています）。

次のような、後から振り返って「あの年はこんなことがあった」と思えることを選んでください。
・結婚・出産・引っ越しなど人生の大きな節目
・旅行、お祭り、花火大会など思い出に残る外出やイベント
・大きな決断、けんかや仲直りなど感情的に大きな出来事
普段通りの食事や体調管理の記録など、特に印象に残らない日常の記述は含めないでください。多くても10件程度。

これはあなた自身の日記ですが、抽出結果は年末の振り返りなどでパートナーと一緒に見る場面もあり得ます。客観的に考えてパートナーに見せるべきでないと判断できる、踏み込みすぎた内容は選ばないでください。けんかのような出来事でも、事実を簡潔に・穏当な言い方で構いません。

それぞれに重要度を付けてください。"major"=結婚・出産・プロポーズ・大きな旅行など特に大きな節目、"normal"=お祭り・花火大会など思い出深いが節目ではないもの。

JSON配列のみを返してください。前置きやコードブロックは不要です。
形式: [{"date":"YYYY-MM-DD","title":"短い見出し(10字程度)","description":"1〜2文の説明","importance":"major"または"normal"}]

${body}`,
      },
    ],
  });
  const t = stripFence(joinText(res.content));
  const arr = JSON.parse(t);
  return Array.isArray(arr) ? arr : [arr];
}

/** 年間タイムライン機能: 同じカテゴリ・近い日付でまとめた支出の塊（例: 北海道旅行の一式）に、
 * 内容から推測できる短い見出しを1つずつ付ける。クラスタ数に関わらず1回のAI呼び出しで済ませる。 */
export async function titleExpenseClusters(clusters: { category: string; from: string; to: string; memos: string[] }[]): Promise<string[]> {
  if (clusters.length === 0) return [];
  const listing = clusters.map((c, i) => `${i + 1}. カテゴリ:${c.category} 期間:${c.from}〜${c.to} 内容:${c.memos.join("、")}`).join("\n");
  const res = await anthropic().messages.create({
    model: MODEL,
    max_tokens: 500,
    messages: [
      {
        role: "user",
        content: `次は家計簿の支出をカテゴリと日付の近さでまとめたグループの一覧です。それぞれの内容から、旅行なら行き先、それ以外は何のためのお金かが一目でわかる短い見出し（5〜10字程度、例:「北海道旅行」「結婚式費用」）を1つずつ考えてください。JSON配列のみを返してください（要素数・順番は入力と同じにすること）。前置きやコードブロックは不要です。
形式: ["見出し1","見出し2",...]

${listing}`,
      },
    ],
  });
  const clusterTitlesRaw = stripFence(joinText(res.content));
  const clusterTitlesArr = JSON.parse(clusterTitlesRaw);
  return Array.isArray(clusterTitlesArr) ? clusterTitlesArr.map((s) => String(s)) : [];
}

/** ウィッシュリスト用: 登録したURLからOGP画像を取得できなかった場合（ブランドサイトのBot対策等）の
 * フォールバック。商品名でWeb検索し、写真が載っていそうなページ候補を挙げてもらい、上から順に
 * OGP画像取得を試す。全滅すればnull（ベストエフォート・失敗しても呼び出し側は落とさない）。
 * ownerIdを渡すと、他のAI機能と共通の上限でレート制限する（超過時は静かにnullを返し、
 * アイテム自体の登録は妨げない）。 */
export async function searchProductImageByName(name: string, ownerId?: string): Promise<string | null> {
  const trimmed = name.trim();
  if (!trimmed) return null;
  if (ownerId && !rateLimit(`ai:${ownerId}`, 60, 60 * 60 * 1000).ok) return null;
  try {
    const res = await anthropic().messages.create({
      model: MODEL,
      max_tokens: 500,
      messages: [
        {
          role: "user",
          content: `「${trimmed}」という商品の写真が載っていそうなウェブページ（公式サイト・通販サイト・レビュー記事・ブログ等、幅広く）を検索してください。実物の写真が載っている可能性が高い順に最大4件、URLだけをJSON配列で返してください（他の文章は一切含めない）。見つからなければ [] とだけ返してください。
形式: ["https://...","https://..."]`,
        },
      ],
      tools: [{ type: "web_search_20260209", name: "web_search" }],
    });
    const raw = stripFence(joinText(res.content));
    const jsonMatch = raw.match(/\[[\s\S]*\]/);
    if (!jsonMatch) return null;
    const urls = JSON.parse(jsonMatch[0]);
    if (!Array.isArray(urls)) return null;
    for (const url of urls.slice(0, 4)) {
      if (typeof url !== "string") continue;
      const img = await fetchOgImage(url);
      if (img) return img;
    }
    return null;
  } catch {
    return null;
  }
}

export type { ParkingOption, ParkingResearch };

/** 車移動用: 目的地・滞在時間から、コスパの良い移動・駐車方法を複数パターン提案する。
 * 徒歩を混ぜる／手前の駅に停めて1〜2駅だけ電車／蕨駅から電車だけで行く／買い物で駐車券が出るショッピングセンター／
 * 無料駐車場（条件つき含む）／公式ではないが実質無料で停められそうな場所／時間帯で料金が変わる
 * 駐車場の出庫・入庫タイミング、という観点で出す。
 *
 * mode="quick" はWeb検索なしでAIの知識だけから即答する（数秒。画面にまず出す用）。
 * mode="detailed" はWeb検索ありで実在の料金を確認する（遅いので検索回数を絞り、出力も短めにする）。
 * 画面側は両方を同時に投げ、quickが返った時点で表示し、detailedが返ったら差し替える。 */
/** 自宅の最寄り駅。「車を使わず電車だけで行く」案の運賃比較は常にここからの往復で計算する。 */
const HOME_STATION = "蕨駅";

export async function researchParkingOptions(input: {
  destination: string;
  date: string;
  startTime: string;
  endTime: string;
  mode: "quick" | "detailed";
}): Promise<ParkingResearch> {
  const { destination, date, startTime, endTime, mode } = input;
  const detailed = mode === "detailed";
  // 速さが最優先の機能なので、高性能モデルではなく高速モデルを使い、出力も短く抑える。
  const res = await anthropic().messages.create(
    {
      model: FAST_MODEL,
      max_tokens: detailed ? 2000 : 1200,
    messages: [
      {
        role: "user",
        content: `あなたは駐車場代を節約するための実用的なアドバイザーです。次の外出予定について、コストパフォーマンスの良い移動・駐車方法を提案してください。
${
  detailed
    ? "Web検索は1回だけ行い（「（目的地名） 駐車場 料金」のような1つのクエリにまとめる）、その結果だけを使って素早く答えてください。追加の検索はせず、分からない部分は相場から推定して補ってください。"
    : "Web検索はせず、あなたの知識だけから素早く答えてください（速さ優先の暫定回答です）。料金は一般的な相場からの推定でよく、notesの末尾に「相場からの概算」と書いてください。"
}

目的地: ${destination}
自宅の最寄り駅: ${HOME_STATION}（電車で行く案の運賃は、この駅から目的地までの往復で計算する）
日時: ${date} ${startTime}〜${endTime}（この滞在時間で実際にかかる料金を計算すること）

optionsはちょうど3件。空配列は禁止。目的地の駐車場情報が検索で確認できなかった場合でも、その周辺の一般的な相場・よくあるパターン（近隣のコインパーキング、駅前の時間貸し、商業施設の提携駐車場など）から推定して必ず提案を出し、notesに「相場からの推定」と書くこと。「情報が見つかりませんでした」という回答は不可。

観点（目的地に合うものから3件選ぶ。考え込まず手早く）:
1. 目的地に近い駐車場（最安のもの）。時間帯で上限額が変わるなら、何時までに出庫/何時以降に入庫すべきかをtiming_adviceに書く
2. 少し離れた安い/無料の駐車場＋徒歩（徒歩時間の目安をwalk_minutesに）。買い物で駐車券が無料・割引になる施設があればそれを優先し、何円以上で何時間無料かをnotesに書く
3. 目的地の1〜2駅手前の駅周辺の安い/無料駐車場に停めて、短い区間だけ電車に乗る方法（estimated_costは駐車料金＋2人分の往復運賃）。この案が不自然な近距離の目的地なら、代わりに${HOME_STATION}から電車だけで行く案（estimated_costは2人分の往復運賃、駐車場代0円）にする

estimated_costは上記の滞在時間で実際にかかる金額の目安（円、整数。電車を使う場合は運賃込み）。不確かでも相場から妥当な推定値を必ず入れること（0にしない。ただし「車を使わない」案の駐車場代は0円扱いでよい）。notesは50字以内。

次のJSON形式のみを返してください。前置き・コードブロック不要。
{"destination":"目的地名","options":[{"type":"分類の短い名前（例: 徒歩併用/パークアンドライド/電車のみ/買い物で割引/無料/実質無料/時間帯で有利）","name":"駐車場名やエリア名（乗換を使うなら駅名も含める）","estimated_cost":0,"walk_minutes":null,"notes":"詳細・注意点","timing_advice":null}],"general_notes":"全体の補足（任意・40字以内）"}`,
      },
    ],
      ...(detailed ? { tools: [{ type: "web_search_20260209" as const, name: "web_search", max_uses: 1 }] } : {}),
    },
    // Vercelの関数上限（60秒）に達して502/504になる前に自分で打ち切る。リトライは待ち時間が
    // 倍になるだけなので無効化する（画面側は検索なしの概算を並行取得しているのでそれが残る）。
    { timeout: detailed ? 40_000 : 20_000, maxRetries: 0 }
  );
  const parsed = parseParkingResearch(joinText(res.content), destination);
  if (parsed) return parsed;

  // ここでもう一度AIを呼ぶと1リクエストの所要時間が倍になり関数の実行時間上限に当たるため、
  // やり直しはしない（画面側が検索なしの概算を並行して取得しているので、そちらが残る）。
  console.error(`parking research: no options parsed (mode=${mode}, stop=${res.stop_reason})`);
  throw new Error("駐車場情報を取得できませんでした。");
}
