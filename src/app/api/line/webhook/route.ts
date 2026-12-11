import { NextResponse } from "next/server";
import crypto from "crypto";
import { replyLineMessage, sendLineMessage, fetchLineImageContent, type LineQuickReplyButton } from "@/lib/lineNotify";
import { findProfileIdByLineUserId, getAllProfiles, getLineRecipients } from "@/lib/profiles";
import {
  getPendingApprovalsFor,
  approveShoppingItemAndNotify,
  getShoppingItems,
  setShoppingItemBought,
  createShoppingItem,
} from "@/lib/shoppingList";
import { parseShoppingListMessage, type ShoppingListItem } from "@/lib/shoppingListText";
import { getDueRemindersToday, updateReminder } from "@/lib/reminders";
import { runSmartHomeTextCommand } from "@/lib/switchbotCommand";
import {
  classifyLinePhoto,
  classifyLineText,
  estimateMealNutrition,
  estimateMealNutritionFromText,
  ocrReceipt,
  ocrAmazonOrder,
  parseExpenseText,
  extractIncomeFromText,
  estimateSavingsAction,
  matchSavingsAction,
  extractGymLogFromPhoto,
  extractGymLogFromText,
  type ExtractedGymItem,
} from "@/lib/anthropic";
import { createMealLog, getMealLogsInRange, getPfcTarget } from "@/lib/mealLog";
import { getMealPreps, consumeMealPrep, matchMealPrepFromText } from "@/lib/mealPreps";
import { DEFAULT_PFC_TARGET } from "@/lib/pfcDefaults";
import { getExercises, createExercise, createLog as createGymLog, getOrCreateLineSplit, findExerciseByName } from "@/lib/gymLog";
import { formatSets } from "@/lib/gymSuggestion";
import type { GymExerciseRow, ShoppingStore } from "@/lib/types";
import { isDuplicateLineMessage } from "@/lib/lineDedup";
import {
  addExpenseEntries,
  updateExpensePaidBy,
  updateExpenseSplit,
  updateExpenseOwner,
  getLatestExpense,
  getMonthlyAdvanceTotal,
  changeExpenseAccount,
  ValidationError as ExpenseValidationError,
} from "@/lib/expenses";
import { accountChangeButtons, parseAccountPostback, shortAccountName } from "@/lib/lineAccount";
import { parseSplitHint, parseSplitReply, isSplitOnlyMessage, findMentionedPersonId, type SplitHint } from "@/lib/splitText";
import { setPendingSplit, takePendingSplit } from "@/lib/linePendingSplit";
import { parsePresenceCommand, type PresenceCommand } from "@/lib/presenceText";
import { markLeft, clearLeft } from "@/lib/homePresence";
import { runArrivalAutomation, runDepartureAutomation, presenceMessage } from "@/lib/awayShutoffJob";
import { parseAdvanceKeyword, isAdvanceOnlyMessage, isCancelMessage } from "@/lib/lineAdvance";
import { resolvePaymentMethod } from "@/lib/paymentMethod";
import { containsMoneyAmount } from "@/lib/moneyText";
import { recordLineAction, undoLineLastAction } from "@/lib/lineLastAction";
import { profileNameOf } from "@/lib/profiles";
import { getIncomes, replaceIncomes } from "@/lib/incomes";
import { getAccounts } from "@/lib/accounts";
import { getAllCategories } from "@/lib/categories";
import {
  listSavingsActions,
  createSavingsAction,
  createDiscountSavingsAction,
  createGiftCardSavingsAction,
  logSavingsActionOccurrence,
} from "@/lib/savingsActions";
import { todayStrJST, businessDateJST, nowMonthKeyJST, nextDayStr } from "@/lib/date";
import { rateLimit } from "@/lib/rateLimit";

/** AI呼び出しは既定の10秒（Vercel Hobby）では終わらないことがあるため上限を延ばす。 */
export const maxDuration = 60;

interface LineEvent {
  type: string;
  replyToken?: string;
  source?: { userId?: string };
  message?: { type: string; id?: string; text?: string };
  /** クイックリプライのボタンを押したときに返ってくるデータ（立替ボタン用）。 */
  postback?: { data?: string };
}

const ID_MESSAGE = (userId: string) =>
  `あなたのLINEユーザーIDです。\n\n${userId}\n\nこれをコピーして、家計簿アプリの「設定」→「LINE通知」に貼り付けて保存してください。\n\n連携後は、このトークで「承認」と送ると買い物の承認待ちを承認、「完了」と送ると今日のリマインダーを完了、「買い物リスト」と送ると西友の買い物リストをふたりに送信（送った分は購入済みに）、「買い物リスト確認」なら購入済みにせず内容だけ確認、「醤油 買い物リスト」で西友のリストに追加、「Amazon醤油 https://…」でAmazonのリストにリンク付きで追加（リンク無しでもOK）、食事・支出・収入・節約アクション・筋トレ・家電操作は文章でも写真でもそのまま送るだけで自動で処理できます。`;

const USAGE_HINT =
  "認識できませんでした。次のように送ってみてください。\n・食事「朝ごはんは卵かけご飯」「サイゼリヤで外食、満腹度8割」「（作り置きの名前）を150g食べた」「ヨーグルト300グラム」\n・支出「コンビニで480円」\n・収入「給料25万円」\n・節約アクション「コーヒーを自炊した」\n・筋トレ「ベンチプレス60kg10回8回8回」\n・家電「リビングの照明つけて」「おやすみモード」\n・立替（第3口座などの支払いを自分のカードで払ったとき）「コスメ 3800円 立替」、写真を送った直後なら「立替」だけでもOK（返信のボタンでも切替可）\n・友達との割り勘「3人で夜ご飯を食べて50000円だった。2人分」（自分たちの負担分だけを支出にします。「1人分」なら参加した1人の支出に）、写真を送った直後なら「3人で2人分」だけでもOK\n・直前に送った記録の取り消し「取り消し」\n・買い物の承認「承認」\n・今日のリマインダーを完了「完了」\n・西友の買い物リストを送信「買い物リスト」（送った分は購入済みに）\n・買い物リストを見るだけ「買い物リスト確認」\n・西友の買い物リストに追加「醤油 買い物リスト」「醤油、味噌、米 買い物リスト」\n・Amazonの買い物リストに追加「Amazon醤油 https://…」（リンクは無くてもOK）\n（食事・食品パッケージや栄養成分表示・レシート・Amazon等の注文詳細画面やお店の注文確認メールのスクリーンショット・トレーニングノートの写真もそのまま送れます。複数枚まとめて送っても1枚ずつ処理します）";

async function reply(event: LineEvent, text: string, buttons?: LineQuickReplyButton[]): Promise<void> {
  if (event.replyToken) await replyLineMessage(event.replyToken, text, buttons);
  else if (event.source?.userId) await sendLineMessage(event.source.userId, text);
}

/* ---- 立替（第3口座などから払うべきものを自分のカードで払った場合） ---- */

/** 支出を登録した返信に添えるボタン。押すとその支出を自分の立替として記録／解除できる。 */
function advanceButtons(ids: string[], myName: string): LineQuickReplyButton[] {
  if (ids.length === 0) return [];
  const data = ids.join(",");
  return [
    { label: `${myName}が立替`.slice(0, 20), data: `paidby:${data}`, displayText: `${myName}が立替` },
    { label: "立替を取消", data: `paidby_clear:${data}`, displayText: "立替を取消" },
  ];
}

/* ---- 口座の付け替え（AIの自動判定が間違っていたとき） ---- */

/** 支出を登録した返信に添えるボタン一式（立替＋割り勘＋口座の変更）。LINEのクイックリプライは13個まで。 */
async function expenseButtons(ids: string[], myName: string, currentAccountIds: string[]): Promise<LineQuickReplyButton[]> {
  const accounts = await getAccounts();
  const split: LineQuickReplyButton[] = ids.length > 0 ? [{ label: "割り勘", data: `split:${ids.join(",")}`, displayText: "割り勘" }] : [];
  return [...advanceButtons(ids, myName), ...split, ...accountChangeButtons(ids, currentAccountIds, accounts)];
}

/** 「ただいま」「いってきます」: iPhoneの位置情報オートメーションが電池切れ等で動かなかったときに、
 * 在宅・外出の記録を手で直す。家電の操作も出発・帰宅と同じ条件で行う（玄関の鍵は触らない）。 */
async function handlePresenceCommand(event: LineEvent, profileId: string, command: PresenceCommand): Promise<void> {
  const slug = (await getAllProfiles()).find((p) => p.id === profileId)?.slug;
  if (!slug) {
    await reply(event, "プロフィールが見つかりませんでした。");
    return;
  }
  if (command === "home") {
    await clearLeft(slug);
    const r = await runArrivalAutomation(slug).catch(() => ({ ran: false as const, reason: "error" }));
    await reply(event, `${presenceMessage("arrive", r)}\n（在宅として記録しました）`);
    return;
  }
  await markLeft(slug);
  const r = await runDepartureAutomation(slug).catch(() => ({ ran: false as const, reason: "error" }));
  await reply(event, `${presenceMessage("leave", r)}\n（外出として記録しました）`);
}

/** 「割り勘」ボタンが押されたとき: 対象の支出を覚えて、人数を聞く。 */
async function handleSplitButton(event: LineEvent, profileId: string, ids: string[]): Promise<void> {
  await setPendingSplit(profileId, ids);
  await reply(
    event,
    "👥 何人で割り勘？ 数字で送ってね。\n・「5」→ 5人で割って1人分（遥希かアリサのどちらか1人が参加）\n・「2/5」→ 5人で割って2人分（遥希とアリサの2人が参加）"
  );
}

/** 「割り勘」ボタンの後に人数（「5」「2/5」）が送られてきたとき。返事待ちの支出が無ければfalseを返し、通常の処理に回す。 */
async function handleSplitReply(event: LineEvent, profileId: string, split: SplitHint): Promise<boolean> {
  const ids = await takePendingSplit(profileId);
  if (!ids) return false;
  const applied = await applySplit(ids, profileId, split, "");
  await reply(event, applied ? `🧮 割り勘を適用しました。\n\n${applied.message}` : "対象の支出が見つかりませんでした。アプリから変更してください。");
  return true;
}

/** 「○○口座に変更」ボタンが押されたとき: 対象の支出の口座を付け替えて結果を返信する。 */
async function applyAccountChange(event: LineEvent, profileId: string, accountId: string, ids: string[]): Promise<void> {
  const accounts = await getAccounts();
  const account = accounts.find((a) => a.id === accountId);
  if (!account) {
    await reply(event, "その口座が見つかりませんでした。アプリから変更してください。");
    return;
  }
  const updated = await changeExpenseAccount(ids, profileId, accountId);
  if (updated.length === 0) {
    await reply(event, "対象の支出が見つかりませんでした。アプリから変更してください。");
    return;
  }
  const lines = updated.map((e) => `・${e.memo || e.category} ${e.amount.toLocaleString()}円（${e.category}）`).join("\n");
  await reply(
    event,
    `🔁 口座を${shortAccountName(account.name)}に変更しました（${updated.length}件）:\n${lines}`,
    accountChangeButtons(
      updated.map((e) => e.id),
      updated.map((e) => e.account_id),
      accounts
    )
  );
}

/** 立替の設定・解除を適用して結果を返信する（ボタン・「立替」コマンドの共通処理）。 */
async function applyAdvance(event: LineEvent, profileId: string, ids: string[], set: boolean): Promise<void> {
  const myName = await profileNameOf(profileId);
  const updated = await updateExpensePaidBy(ids, profileId, set ? profileId : null);
  if (updated === 0) {
    await reply(event, "対象の支出が見つかりませんでした。アプリから変更してください。");
    return;
  }
  if (!set) {
    await reply(event, `↩️ 立替を取り消しました（${updated}件）。`);
    return;
  }
  const total = await getMonthlyAdvanceTotal(profileId, nowMonthKeyJST());
  await reply(event, `💳 ${myName}の立替として記録しました（${updated}件）。\n今月の立替合計: ${total.toLocaleString()}円`);
}

/** 「取り消し」が送られてきたとき: 直前にLINEから登録した内容（支出・食事・筋トレ）を消す。 */
async function handleCancelCommand(event: LineEvent, profileId: string): Promise<void> {
  const result = await undoLineLastAction(profileId);
  if (result.ok) {
    await reply(event, `🗑 取り消しました: ${result.label}`);
    return;
  }
  const messages: Record<string, string> = {
    none: "取り消せる記録がありません（LINEから登録した支出・食事・筋トレが対象です）。",
    already: "直前の記録はすでに取り消し済みです。",
    expired: "24時間以上前の記録は取り消せません。アプリから削除してください。",
    failed: "取り消しに失敗しました。アプリから削除してください。",
  };
  await reply(event, messages[result.reason]);
}

/** 「立替」だけが送られてきたとき: 直前に登録した支出に後から適用する（写真を送った直後など）。 */
async function handleAdvanceOnlyText(event: LineEvent, profileId: string, text: string): Promise<void> {
  const parsed = parseAdvanceKeyword(text);
  if (!parsed) return;
  const latest = await getLatestExpense(profileId);
  if (!latest) {
    await reply(event, "直前に登録した支出が見つかりませんでした（24時間以内の記録が対象です）。");
    return;
  }
  const label = `${latest.date.slice(5)} ${latest.memo || latest.category} ${latest.amount.toLocaleString()}円`;
  const myName = await profileNameOf(profileId);
  const updated = await updateExpensePaidBy([latest.id], profileId, parsed.command === "set" ? profileId : null);
  if (updated === 0) {
    await reply(event, "対象の支出が見つかりませんでした。アプリから変更してください。");
    return;
  }
  if (parsed.command === "clear") {
    await reply(event, `↩️ 立替を取り消しました: ${label}`);
    return;
  }
  const total = await getMonthlyAdvanceTotal(profileId, nowMonthKeyJST());
  await reply(event, `💳 ${myName}の立替として記録しました: ${label}\n今月の立替合計: ${total.toLocaleString()}円`);
}

/** 「3人で2人分」だけが送られてきたとき: 直前に登録した支出に後から割り勘を適用する
 * （レシートの写真を送った直後に人数だけ伝えるケース）。 */
async function handleSplitOnlyText(event: LineEvent, profileId: string, text: string): Promise<void> {
  const latest = await getLatestExpense(profileId);
  if (!latest) {
    await reply(event, "直前に登録した支出が見つかりませんでした（24時間以内の記録が対象です）。");
    return;
  }
  const applied = await applySplitFromText([latest.id], profileId, text);
  if (!applied) {
    await reply(event, "割り勘の人数を読み取れませんでした。「3人で2人分」のように送ってください。");
    return;
  }
  const label = `${latest.date.slice(5)} ${latest.memo || latest.category}`;
  await reply(event, `🧮 割り勘を適用しました: ${label}\n\n${applied.message}`);
}

/** テキスト「承認」: 自分が承認できる（パートナーが追加した）承認待ちの買い物をすべて承認する。 */
async function handleApproveCommand(event: LineEvent, profileId: string): Promise<void> {
  const pending = await getPendingApprovalsFor(profileId);
  if (pending.length === 0) {
    await reply(event, "今、承認待ちのものはありません。");
    return;
  }
  const approvedNames: string[] = [];
  for (const item of pending) {
    const result = await approveShoppingItemAndNotify(item.id, profileId);
    if (result) approvedNames.push(result.name);
  }
  await reply(event, approvedNames.length ? `✅ 承認しました:\n${approvedNames.map((n) => `・${n}`).join("\n")}` : "承認に失敗しました。");
}

/** テキスト「完了」: 今日が該当日で、まだ完了にしていないリマインダーをすべて完了にする。 */
async function handleCompleteCommand(event: LineEvent): Promise<void> {
  const today = todayStrJST();
  const due = await getDueRemindersToday(today);
  if (due.length === 0) {
    await reply(event, "今日、完了にできるリマインダーはありません。");
    return;
  }
  const completedNames: string[] = [];
  for (const r of due) {
    const result = await updateReminder(r.id, { done: true });
    if (result) completedNames.push(result.name);
  }
  await reply(event, completedNames.length ? `✅ 完了にしました:\n${completedNames.map((n) => `・${n}`).join("\n")}` : "完了にできませんでした。");
}

/** テキスト「買い物リスト」: 西友で買うもの（未購入分）をふたり両方のLINEにリストとして送り、
 * 送った分は購入済みにする（アプリの「西友へ通知」ボタンと同じ処理をLINEから起動できるようにしたもの）。 */
async function handleShoppingListCommand(event: LineEvent, profileId: string): Promise<void> {
  const recipients = await getLineRecipients();
  if (recipients.length === 0) {
    await reply(event, "LINE通知が未設定です。「設定」→「LINE通知」でユーザーIDを登録してください。");
    return;
  }
  const items = (await getShoppingItems()).filter((i) => i.store === "seiyu" && !i.bought);
  if (items.length === 0) {
    await reply(event, "西友で買うものは今ありません。");
    return;
  }
  const profiles = await getAllProfiles();
  const me = profiles.find((p) => p.id === profileId);
  const lines = [`🛒 西友の買い物リスト（${me?.name ?? "パートナー"}より）`, "", ...items.map((i) => `・${i.name}`)];
  await Promise.all(recipients.map((r) => sendLineMessage(r.line_user_id, lines.join("\n"))));
  await Promise.all(items.map((i) => setShoppingItemBought(i.id, true)));
}

const STORE_LABEL: Record<ShoppingStore, string> = { seiyu: "西友", amazon: "Amazon", conveni: "コンビニ", other: "その他" };
const STORE_ORDER: ShoppingStore[] = ["seiyu", "amazon", "conveni", "other"];

/** テキスト「買い物リスト確認」: 今の買い物リスト（未購入分）を送った本人に返すだけ。
 * 「買い物リスト」と違って購入済みにはしないので、内容の確認だけしたいときに使う。 */
async function handleShoppingListShowCommand(event: LineEvent): Promise<void> {
  const items = (await getShoppingItems()).filter((i) => !i.bought);
  if (items.length === 0) {
    await reply(event, "買うものは今ありません。");
    return;
  }
  const lines: string[] = ["🛒 今の買い物リスト（確認のみ・購入済みにはしません）"];
  for (const store of STORE_ORDER) {
    const group = items.filter((i) => i.store === store);
    if (group.length === 0) continue;
    lines.push("", `【${STORE_LABEL[store]}】`);
    for (const i of group) {
      const pending = i.needs_approval && !i.approved ? "（承認待ち）" : "";
      lines.push(`・${i.name}${pending}${i.url ? `\n　${i.url}` : ""}`);
    }
  }
  await reply(event, lines.join("\n"));
}

/** 「醤油 買い物リスト」「Amazon醤油 https://…」: 買い物リストに商品を追加する。 */
async function handleShoppingListAdd(
  event: LineEvent,
  profileId: string,
  store: "seiyu" | "amazon",
  items: ShoppingListItem[]
): Promise<void> {
  const added: string[] = [];
  const failed: string[] = [];
  for (const item of items) {
    try {
      const row = await createShoppingItem(profileId, { name: item.name, store, url: item.url });
      added.push(`・${row.name}${row.url ? `\n　${row.url}` : ""}`);
    } catch (e) {
      console.error("shopping item add via LINE failed", e);
      failed.push(item.name);
    }
  }
  if (added.length === 0) {
    await reply(event, "買い物リストに追加できませんでした。商品名を確認してもう一度送ってください。");
    return;
  }
  // Amazon・その他はパートナーの承認が必要な運用なので、そのことも伝える。
  const note = store === "amazon" ? "\n\n※Amazonはパートナーの承認後に購入できます（相手が「承認」と送ればOK）" : "";
  const failedNote = failed.length > 0 ? `\n\n追加できなかったもの: ${failed.join("、")}` : "";
  await reply(event, `🛒 ${STORE_LABEL[store]}の買い物リストに追加しました:\n${added.join("\n")}${note}${failedNote}`);
}

/** その日の食事ログ合計を、pfc_targets（未設定ならDEFAULT_PFC_TARGET）に対する「何g中何g（%）」で
 * 3行にまとめる。食事を記録した直後の返信に添えて、単発のカロリーだけでなく1日の進み具合がわかるようにする。 */
async function formatDailyPfcSummary(profileId: string, date: string): Promise<string> {
  const [target, logs] = await Promise.all([getPfcTarget(profileId), getMealLogsInRange(profileId, date, nextDayStr(date))]);
  const t = target ?? DEFAULT_PFC_TARGET;
  const totals = logs.reduce(
    (acc, l) => ({
      calories: acc.calories + l.calories,
      protein_g: acc.protein_g + l.protein_g,
      fat_g: acc.fat_g + l.fat_g,
      carb_g: acc.carb_g + l.carb_g,
    }),
    { calories: 0, protein_g: 0, fat_g: 0, carb_g: 0 }
  );
  const pct = (actual: number, target: number) => (target > 0 ? Math.round((actual / target) * 100) : 0);
  return (
    `📊 今日の合計: ${Math.round(totals.calories)} / ${Math.round(t.calories)}kcal（${pct(totals.calories, t.calories)}%）\n` +
    `P: ${Math.round(totals.protein_g)} / ${Math.round(t.protein_g)}g（${pct(totals.protein_g, t.protein_g)}%）\n` +
    `F: ${Math.round(totals.fat_g)} / ${Math.round(t.fat_g)}g（${pct(totals.fat_g, t.fat_g)}%）\n` +
    `C: ${Math.round(totals.carb_g)} / ${Math.round(t.carb_g)}g（${pct(totals.carb_g, t.carb_g)}%）`
  );
}

async function handleMealText(event: LineEvent, profileId: string, text: string): Promise<void> {
  const date = businessDateJST();

  // 「〇〇を150g食べた」のように、登録済みの作り置きの名前とグラム数の両方が読み取れれば、
  // AIでの推測ではなく作り置きの総量から按分した確定値で記録する。
  const preps = await getMealPreps(profileId);
  const matched = matchMealPrepFromText(preps, text);
  if (matched) {
    try {
      const { log } = await consumeMealPrep(matched.prep.id, profileId, matched.grams, date);
      await recordLineAction(
        profileId,
        "meal",
        { mealLogIds: [log.id], prepRestore: { prepId: matched.prep.id, grams: matched.grams } },
        `${log.description}（食事）`
      );
      const summary = await formatDailyPfcSummary(profileId, date);
      await reply(event, `🍚 食事を記録しました: ${log.description}（約${Math.round(log.calories)}kcal）\n\n${summary}`);
      return;
    } catch (e) {
      console.error("meal prep consume via LINE failed", e);
    }
  }

  const estimate = await estimateMealNutritionFromText(text);
  const mealLog = await createMealLog(profileId, {
    date,
    description: estimate.description || "",
    calories: Number(estimate.calories) || 0,
    protein_g: Number(estimate.protein_g) || 0,
    fat_g: Number(estimate.fat_g) || 0,
    carb_g: Number(estimate.carb_g) || 0,
  });
  await recordLineAction(profileId, "meal", { mealLogIds: [mealLog.id] }, `${estimate.description || text}（食事）`);
  const summary = await formatDailyPfcSummary(profileId, date);
  await reply(event, `🍚 食事を記録しました: ${estimate.description || text}（約${Math.round(estimate.calories) || 0}kcal）\n\n${summary}`);
}

async function handleExpenseText(event: LineEvent, profileId: string, text: string): Promise<void> {
  // 「コスメ 3800円 立替」のように文中に立替の指示が混ざっている場合は、語を取り除いてから
  // 金額・店名を解析し（メモに「立替」が残らないように）、登録後に立替として記録する。
  const advance = parseAdvanceKeyword(text);
  const bodyText = advance?.command === "set" && advance.rest !== "" ? advance.rest : text;

  const [categories, accounts] = await Promise.all([getAllCategories(), getAccounts()]);
  const accountName = (id: string) => shortAccountName(accounts.find((a) => a.id === id)?.name ?? id);
  const parsed = await parseExpenseText(bodyText, accounts, categories, businessDateJST());
  const valid = parsed.filter((p) => Number(p.amount) > 0);
  if (valid.length === 0) {
    await reply(event, "支出の内容を読み取れませんでした。金額を含めて送ってください。（例: コンビニで480円）");
    return;
  }
  // 「PayPayで」「末尾6725」など、文章から何で払ったかが分かる場合は一緒に記録する。
  const paymentMethod = resolvePaymentMethod({ rawText: text });
  const entries = valid.map((p) => {
    const currency = p.currency && p.currency.toUpperCase() !== "JPY" ? p.currency.toUpperCase() : null;
    return {
      payment_method: paymentMethod,
      date: p.date,
      account_id: accounts.some((a) => a.id === p.account) ? p.account! : (accounts[0]?.id ?? "a1"),
      category: p.category && categories.includes(p.category) ? p.category : "その他",
      amount: Number(p.amount),
      memo: p.memo || "",
      original_currency: currency,
      original_amount: currency ? Number(p.amount) : null,
    };
  });
  const { entries: resolved, ids } = await addExpenseEntries(profileId, entries, categories);

  // 「3人で夜ご飯を食べて50,000円だった。2人分。」のように人数が書かれていたら、
  // 立て替えた全額ではなく自分たちの負担分（全額×num/den）を支出額にする。
  const splitNote = await applySplitFromText(ids, profileId, text);
  const share = (amount: number) => (splitNote ? Math.round((amount * splitNote.num) / splitNote.den) : amount);

  const total = resolved.reduce((s, e) => s + share(e.amount), 0);
  const summary = resolved
    .map((e) =>
      e.original_currency
        ? `・${e.memo || e.category} ${share(e.amount).toLocaleString()}円（${e.original_amount}${e.original_currency}）［${e.category} / ${accountName(e.account_id)}］`
        : `・${e.memo || e.category} ${share(e.amount).toLocaleString()}円［${e.category} / ${accountName(e.account_id)}］`
    )
    .join("\n");

  const myName = await profileNameOf(profileId);
  const buttons = await expenseButtons(
    ids,
    myName,
    resolved.map((e) => e.account_id)
  );
  await recordLineAction(profileId, "expense", { expenseIds: ids }, `${summary.replace(/^・/, "").split("\n")[0]} 他計${total.toLocaleString()}円（支出）`);
  const splitLine = splitNote ? `\n\n${splitNote.message}` : "";
  if (advance?.command === "set") {
    await updateExpensePaidBy(ids, profileId, profileId);
    const advanceTotal = await getMonthlyAdvanceTotal(profileId, nowMonthKeyJST());
    await reply(
      event,
      `🧾 支出を記録しました（計${total.toLocaleString()}円）:\n${summary}${splitLine}\n\n💳 ${myName}の立替として記録しました。今月の立替合計: ${advanceTotal.toLocaleString()}円`,
      buttons
    );
    return;
  }
  await reply(event, `🧾 支出を記録しました（計${total.toLocaleString()}円）:\n${summary}${splitLine}`, buttons);
}

interface AppliedSplit extends SplitHint {
  /** 返信に添える説明文（全額と負担分、1人分のときは誰の支出にしたか）。 */
  message: string;
}

/**
 * 文章から読み取った人数で割り勘を適用する。
 * 「2人分」なら遥希とアリサの2人分なので家族共通（owner=null）のまま、
 * 「1人分」ならどちらか1人だけが参加しているので、その人の支出として記録する
 * （文中に名前があればその人、なければ送信者本人）。
 */
async function applySplitFromText(ids: string[], profileId: string, text: string): Promise<AppliedSplit | null> {
  const split = parseSplitHint(text);
  if (!split) return null;
  return applySplit(ids, profileId, split, text);
}

/** 割り勘を適用する。textは「1人分」のときに参加者の名前を探すための文章（無ければ送った本人とみなす）。 */
async function applySplit(ids: string[], profileId: string, split: SplitHint, text: string): Promise<AppliedSplit | null> {
  if (ids.length === 0) return null;

  let full = 0;
  let ours = 0;
  for (const id of ids) {
    const updated = await updateExpenseSplit(id, profileId, split);
    if (!updated) continue;
    full += updated.split_total_amount ?? updated.amount;
    ours += updated.amount;
  }
  if (ours === 0) return null;

  let ownerNote = "";
  if (split.num === 1) {
    const owners = (await getAllProfiles()).filter((p) => p.role === "owner");
    // 相手の名前が書かれていればその人、書かれていなければ送った本人が参加したとみなす。
    const mentioned = findMentionedPersonId(text, owners.filter((p) => p.id !== profileId));
    const attendee = mentioned ?? profileId;
    for (const id of ids) await updateExpenseOwner(id, profileId, attendee);
    ownerNote = `\n👤 ${await profileNameOf(attendee)}の支出として記録しました（違う場合はアプリから変更できます）`;
  }

  return {
    ...split,
    message: `👥 ${split.den}人で計${full.toLocaleString()}円のうち、${split.num}人分の${ours.toLocaleString()}円を支出にしました（残りは友達からの回収分）${ownerNote}`,
  };
}

async function handleIncomeText(event: LineEvent, profileId: string, text: string): Promise<void> {
  const parsed = await extractIncomeFromText(text);
  const amount = Math.round(Number(parsed.amount));
  if (!amount || amount <= 0) {
    await reply(event, "収入の金額を読み取れませんでした。金額を含めて送ってください。（例: 給料25万円）");
    return;
  }
  const monthKey = nowMonthKeyJST();
  const existing = await getIncomes(monthKey);
  const next = [
    ...existing.map((i) => ({ id: i.id, name: i.name, amount: i.amount, owner: i.owner })),
    { name: parsed.name || "収入", amount, owner: profileId },
  ];
  await replaceIncomes(monthKey, next);
  await reply(event, `💰 収入を記録しました: ${parsed.name || "収入"} ${amount.toLocaleString()}円（${monthKey}分）`);
}

/** 節約アクションの報告。既存カード一覧（直近100件）と照らし合わせ、同じ習慣の繰り返しと
 * 判断できれば新しいカードは作らず、既存カードの履歴に1件積む（カード枚数を増やさない）。
 * 新しい種類の行動ならAIで新規に見積もってカード化する。 */
async function handleSavingsText(event: LineEvent, profileId: string, text: string): Promise<void> {
  const existing = (await listSavingsActions()).slice(0, 100).map((a) => ({ id: a.id, title: a.title, keywords: a.keywords }));
  const matchedId = await matchSavingsAction(text, existing);
  if (matchedId) {
    try {
      const { card } = await logSavingsActionOccurrence({ action_id: matchedId, owner: profileId, date: todayStrJST() });
      await reply(event, `♻️ 節約履歴に追加しました（前回と同じ内容）: ${card.emoji} ${card.title} ${card.estimated_saving.toLocaleString()}円`);
      return;
    } catch (e) {
      console.error("logSavingsActionOccurrence failed, falling back to new card", e);
    }
  }
  const estimate = await estimateSavingsAction(text, todayStrJST());
  const row = await createSavingsAction({
    owner: profileId,
    date: todayStrJST(),
    description: text,
    title: estimate.title,
    estimated_saving: estimate.estimated_saving,
    reasoning: estimate.reasoning,
    keywords: estimate.keywords,
    emoji: estimate.emoji,
  });
  await reply(event, `💡 節約アクションを記録しました: ${row.emoji} ${row.title} ${row.estimated_saving.toLocaleString()}円`);
}

/** AIが抽出した種目ごとの記録を実際に登録する。既存の種目名と一致すればそのまま積み、一致しなければ
 * LINE専用の受け皿スプリット（getOrCreateLineSplit）に新規種目として追加する（アプリで作った部位別
 * スプリットを勝手に汚さないため）。写真・文章どちらの記録もここに合流する。 */
async function handleGymItems(event: LineEvent, profileId: string, exercises: GymExerciseRow[], items: ExtractedGymItem[]): Promise<void> {
  const usable = items.filter((it) => it.exercise_name && (it.sets.length > 0 || it.duration_minutes || it.distance_km));
  if (usable.length === 0) {
    await reply(event, "筋トレ・運動の内容を読み取れませんでした。種目名と重量・回数（または時間・距離）が分かるように送ってみてください。");
    return;
  }

  const exerciseById = new Map(exercises.map((e) => [e.id, e]));
  let lineSplitId: string | null = null;
  const today = todayStrJST();
  const summaries: string[] = [];
  const createdLogIds: string[] = [];

  for (const item of usable) {
    let exercise = item.matched_exercise_id ? exerciseById.get(item.matched_exercise_id) ?? null : null;
    if (!exercise) exercise = findExerciseByName(exercises, item.exercise_name);
    if (!exercise) {
      if (!lineSplitId) lineSplitId = (await getOrCreateLineSplit(profileId)).id;
      exercise = await createExercise(profileId, lineSplitId, item.exercise_name, exercises.length, item.type);
      exercises.push(exercise);
      exerciseById.set(exercise.id, exercise);
    }
    const gymLog = await createGymLog(profileId, exercise.id, today, {
      sets: item.sets,
      durationMinutes: item.duration_minutes,
      distanceKm: item.distance_km,
      note: item.note,
    });
    createdLogIds.push(gymLog.id);
    const summary =
      exercise.type === "cardio"
        ? [item.duration_minutes ? `${item.duration_minutes}分` : null, item.distance_km ? `${item.distance_km}km` : null].filter(Boolean).join(" ")
        : formatSets(item.sets);
    summaries.push(`${exercise.name}: ${summary}`);
  }

  await recordLineAction(profileId, "gym", { gymLogIds: createdLogIds }, `${summaries.join(" / ")}（筋トレ）`);
  await reply(event, `💪 筋トレを記録しました:\n${summaries.map((s) => `・${s}`).join("\n")}`);
}

async function handleGymText(event: LineEvent, profileId: string, text: string): Promise<void> {
  const exercises = await getExercises(profileId);
  const items = await extractGymLogFromText(text, exercises.map((e) => ({ id: e.id, name: e.name })));
  await handleGymItems(event, profileId, exercises, items);
}

/** 「承認」以外のテキストメッセージ: 食事・支出・収入のどれについてかをAIで判定し、それぞれ自動で記録する。 */
async function handleFreeText(event: LineEvent, profileId: string, text: string): Promise<void> {
  const limited = rateLimit(`ai:${profileId}`, 60, 60 * 60 * 1000);
  if (!limited.ok) {
    await reply(event, "AI機能の利用回数上限に達しました。しばらくしてから再試行してください。");
    return;
  }
  try {
    const intent = await classifyLineText(text);
    // 金額（円）が書かれていれば、必ず支出としても登録する。
    // 「お昼ご飯にうどん500円」のように食事とも読める文章が、食事だけ記録されて
    // 支出が残らないのを防ぐため。収入・節約は金額を含むのが当然なので対象外。
    const alsoExpense = containsMoneyAmount(text) && intent !== "income" && intent !== "savings" && intent !== "expense";

    if (intent === "expense") return await handleExpenseText(event, profileId, text);
    if (intent === "income") return await handleIncomeText(event, profileId, text);
    if (intent === "savings") return await handleSavingsText(event, profileId, text);

    if (intent === "meal") {
      await handleMealText(event, profileId, text);
    } else if (intent === "gym") {
      await handleGymText(event, profileId, text);
    } else if (intent === "smarthome") {
      await reply(event, await runSmartHomeTextCommand(text));
    } else if (!alsoExpense) {
      await reply(event, USAGE_HINT);
      return;
    }

    if (alsoExpense) {
      // LINEのreplyTokenは1回しか使えないため、2件目以降はpush送信になるようtokenを外して呼ぶ。
      const pushEvent = intent === "meal" || intent === "gym" || intent === "smarthome" ? { ...event, replyToken: undefined } : event;
      await handleExpenseText(pushEvent, profileId, text);
    }
  } catch (e) {
    if (e instanceof ExpenseValidationError) {
      await reply(event, `記録に失敗しました: ${e.message}`);
      return;
    }
    console.error("LINE text handling failed", e);
    await reply(event, "読み取りに失敗しました。時間をおいてもう一度試すか、アプリから登録してください。");
  }
}

/** 画像メッセージ: 食事の写真かレシートの写真かをAIで判定し、それぞれ自動で記録する。 */
async function handleImageMessage(event: LineEvent, profileId: string): Promise<void> {
  const messageId = event.message?.id;
  if (!messageId) return;

  const limited = rateLimit(`ai:${profileId}`, 60, 60 * 60 * 1000);
  if (!limited.ok) {
    await reply(event, "AI機能の利用回数上限に達しました。しばらくしてから再試行してください。");
    return;
  }

  const content = await fetchLineImageContent(messageId);
  if (!content) {
    await reply(event, "画像の取得に失敗しました。もう一度送ってみてください。");
    return;
  }

  try {
    const kind = await classifyLinePhoto(content.base64, content.mediaType);

    if (kind === "meal") {
      const estimate = await estimateMealNutrition(content.base64, content.mediaType);
      const date = businessDateJST();
      const mealLog = await createMealLog(profileId, {
        date,
        description: estimate.description || "",
        calories: Number(estimate.calories) || 0,
        protein_g: Number(estimate.protein_g) || 0,
        fat_g: Number(estimate.fat_g) || 0,
        carb_g: Number(estimate.carb_g) || 0,
      });
      await recordLineAction(profileId, "meal", { mealLogIds: [mealLog.id] }, `${estimate.description || "食事の写真"}（食事）`);
      const summary = await formatDailyPfcSummary(profileId, date);
      await reply(event, `🍚 食事を記録しました: ${estimate.description || "内容不明"}（約${Math.round(estimate.calories) || 0}kcal）\n\n${summary}`);
      return;
    }

    if (kind === "gym") {
      const exercises = await getExercises(profileId);
      const items = await extractGymLogFromPhoto(content.base64, content.mediaType, exercises.map((e) => ({ id: e.id, name: e.name })));
      await handleGymItems(event, profileId, exercises, items);
      return;
    }

    if (kind === "receipt") {
      const [categories, accounts] = await Promise.all([getAllCategories(), getAccounts()]);
      const ocr = await ocrReceipt(content.base64, content.mediaType, categories, accounts);

      let redeemedNote = "";
      // ポイント・リワード等で商品代金が相殺されている明細があれば、支出とは別に節約履歴にも
      // 「無料で入手」として記録する（支払額0円・元の金額から節約額を確定計算）。
      if (ocr.redeemed_item && ocr.redeemed_original_price) {
        try {
          const savingsRow = await createDiscountSavingsAction(profileId, {
            item: ocr.redeemed_item,
            originalPrice: ocr.redeemed_original_price,
            pricePaid: 0,
            date: ocr.date ?? businessDateJST(),
          });
          redeemedNote = `\n${savingsRow.emoji} 節約履歴にも登録: ${savingsRow.title}（${savingsRow.estimated_saving.toLocaleString()}円節約、ポイント等で無料入手）`;
        } catch (e) {
          console.error("receipt redeemed-item savings action failed", e);
        }
      }

      const currency = ocr.currency && ocr.currency.toUpperCase() !== "JPY" ? ocr.currency.toUpperCase() : null;
      const total = ocr.total || 0;
      // 総合計のうち、ギフトカード（eGift等）で充当された分は実支出ではないため、支出額から差し引き、
      // 差し引いた分は別途「ギフトカードで節約」として節約履歴に記録する（外貨換算が絡む場合は対象外）。
      const giftCardAmount = !currency && ocr.gift_card_amount && ocr.gift_card_amount > 0 ? Math.min(ocr.gift_card_amount, total) : 0;
      const chargeAmount = total - giftCardAmount;

      if (!ocr.total || chargeAmount <= 0) {
        if (giftCardAmount > 0) {
          let giftCardNote = "";
          try {
            const savingsRow = await createGiftCardSavingsAction(profileId, {
              item: ocr.store || "購入品",
              giftCardAmount,
              date: ocr.date ?? businessDateJST(),
            });
            giftCardNote = `\n${savingsRow.emoji} 節約履歴にも登録: ${savingsRow.title}（${savingsRow.estimated_saving.toLocaleString()}円節約、ギフトカードで支払い）`;
          } catch (e) {
            console.error("receipt gift-card savings action failed", e);
          }
          await reply(event, `🎁 ギフトカードでの支払いとして記録しました。実際の追加支払いが無いため、支出としては記録していません。${giftCardNote}${redeemedNote}`);
        } else if (redeemedNote) {
          await reply(event, `🎁 ポイント等で無料入手として記録しました。実際の支払いが0円のため、支出としては記録していません。${redeemedNote}`);
        } else {
          await reply(event, "レシートの金額を読み取れませんでした。アプリから登録してください。");
        }
        return;
      }
      const account = accounts.find((a) => a.id === ocr.account) ?? accounts[0];
      if (!account) {
        await reply(event, "口座の設定が見つかりません。アプリから登録してください。");
        return;
      }
      const category = categories.includes(ocr.category) ? ocr.category : "その他";
      const { entries: resolved, ids } = await addExpenseEntries(
        profileId,
        [
          {
            date: ocr.date ?? undefined,
            account_id: account.id,
            category,
            amount: chargeAmount,
            memo: ocr.store || "",
            original_currency: currency,
            original_amount: currency ? ocr.total : null,
            items: ocr.items,
            payment_method: resolvePaymentMethod({ cardLast4: ocr.card_last4, rawText: ocr.payment_text }),
          },
        ],
        categories
      );
      const jpyAmount = resolved[0]?.amount ?? chargeAmount;
      const expenseDate = resolved[0]?.date ?? ocr.date ?? businessDateJST();
      const dateNote = ocr.date ? "" : "\n（レシートの日付を読み取れなかったため今日の日付で登録しました。違う場合はアプリで修正してください）";
      const currencyNote = currency ? `（${ocr.total}${currency}）` : "";
      let discountNote = "";
      // レシートに割引表示（○%OFFなど）が読み取れた場合は、支出とは別に節約履歴にも記録する（カードは作らない）。
      // 節約額はAIに推測させず、実際の支払額(円換算後)と割引率からサーバー側で確定計算する。
      if (ocr.discount_percent) {
        try {
          const savingsRow = await createDiscountSavingsAction(profileId, {
            item: ocr.store || "購入品",
            discountPercent: ocr.discount_percent,
            pricePaid: jpyAmount,
            date: ocr.date ?? businessDateJST(),
          });
          discountNote = `\n${savingsRow.emoji} 節約履歴にも登録: ${savingsRow.title}（${savingsRow.estimated_saving.toLocaleString()}円節約）`;
        } catch (e) {
          console.error("receipt discount savings action failed", e);
        }
      }
      let giftCardNote = "";
      if (giftCardAmount > 0) {
        try {
          const savingsRow = await createGiftCardSavingsAction(profileId, {
            item: ocr.store || "購入品",
            giftCardAmount,
            date: ocr.date ?? businessDateJST(),
          });
          giftCardNote = `\n${savingsRow.emoji} 節約履歴にも登録: ${savingsRow.title}（${savingsRow.estimated_saving.toLocaleString()}円節約、ギフトカードで支払い）`;
        } catch (e) {
          console.error("receipt gift-card savings action failed", e);
        }
      }
      await recordLineAction(profileId, "expense", { expenseIds: ids }, `${ocr.store || "店名不明"} ${jpyAmount.toLocaleString()}円（支出）`);
      await reply(
        event,
        `🧾 支出を記録しました: ${expenseDate.slice(5).replace("-", "/")} ${ocr.store || "店名不明"} ${jpyAmount.toLocaleString()}円${currencyNote}（${category} / ${account.name}）${discountNote}${giftCardNote}${redeemedNote}${dateNote}`,
        await expenseButtons(ids, await profileNameOf(profileId), [account.id])
      );
      return;
    }

    // 「それ以外」と判定された画像も、普段と違う形式のレシート・決済画面かもしれないので一度読んでみる。
    // 支払いが完了した画面と読めて金額も取れたときだけ登録し、それ以外は従来どおり案内を返す。
    if (kind === "amazon_order" || kind === "other") {
      const [categories, accounts] = await Promise.all([getAllCategories(), getAccounts()]);
      const parsed = await ocrAmazonOrder(content.base64, content.mediaType, categories, accounts);
      const items = parsed.items.filter((i): i is { name: string; price: number } => i.price !== null);
      if (kind === "other" && (!parsed.is_purchase || items.length === 0)) {
        await reply(event, "写真の内容を認識できませんでした。食事・食品パッケージ（栄養成分表示）・レシート・注文完了画面や決済完了メール・トレーニングノートなどの写真を送ってください。");
        return;
      }
      if (items.length === 0) {
        await reply(event, "注文内容の金額を読み取れませんでした。アプリから登録してください。");
        return;
      }
      const account = accounts.find((a) => a.id === parsed.account) ?? accounts.find((a) => a.id === "a3") ?? accounts[0];
      if (!account) {
        await reply(event, "口座の設定が見つかりません。アプリから登録してください。");
        return;
      }
      const category = categories.includes(parsed.category) ? parsed.category : "趣味";
      const paymentMethod = resolvePaymentMethod({ cardLast4: parsed.card_last4, rawText: parsed.payment_text });
      // 注文の合計ではなく、品目ごとに別々の支出として登録する（1商品＝1支出）。
      const { entries: resolved, ids } = await addExpenseEntries(
        profileId,
        items.map((i) => ({
          date: parsed.date ?? undefined,
          account_id: account.id,
          category,
          amount: i.price,
          memo: i.name,
          // 注文画面の支払い方法欄のカード末尾（例: 0926 → アリサEPOS）から、何で払ったかも記録する。
          payment_method: paymentMethod,
        })),
        categories
      );
      const total = resolved.reduce((s, e) => s + e.amount, 0);
      const itemLines = resolved.map((e) => `・${e.memo}（${e.amount.toLocaleString()}円）`).join("\n");
      // Amazonに限らず、お店の注文確認・決済完了メールも同じ流れで登録する（店名が読めればそれを出す）。
      const storeLabel = parsed.store ?? "注文";
      await recordLineAction(profileId, "expense", { expenseIds: ids }, `${storeLabel} ${resolved.length}件 計${total.toLocaleString()}円（支出）`);
      await reply(
        event,
        `🧾 支出を記録しました（${storeLabel}・${resolved.length}件、計${total.toLocaleString()}円）（${category} / ${account.name}${paymentMethod ? ` / ${paymentMethod}` : ""}）\n${itemLines}`,
        await expenseButtons(ids, await profileNameOf(profileId), [account.id])
      );
      return;
    }

  } catch (e) {
    if (e instanceof ExpenseValidationError) {
      await reply(event, `記録に失敗しました: ${e.message}`);
      return;
    }
    console.error("LINE image handling failed", e);
    await reply(event, "読み取りに失敗しました。時間をおいてもう一度試すか、アプリから登録してください。");
  }
}

/** LINE公式アカウントのWebhook。友だち追加・メッセージ送信のたびに、送信者へ自分のユーザーIDを案内する
 * （通知を受け取るための設定を、家族が自分で完結できるようにするため）。連携済みなら「承認」コマンドや
 * 画像送信（食事写真・レシート写真の自動記録）も受け付ける。 */
export async function POST(req: Request) {
  const secret = process.env.LINE_CHANNEL_SECRET;
  const bodyText = await req.text();

  if (secret) {
    const signature = req.headers.get("x-line-signature") ?? "";
    const expected = crypto.createHmac("sha256", secret).update(bodyText).digest("base64");
    if (signature !== expected) return NextResponse.json({ error: "invalid signature" }, { status: 401 });
  }

  let payload: { events?: LineEvent[] };
  try {
    payload = JSON.parse(bodyText || "{}");
  } catch {
    return NextResponse.json({ error: "invalid body" }, { status: 400 });
  }

  for (const event of payload.events ?? []) {
    const userId = event.source?.userId;
    if (!userId) continue;

    // LINEはWebhookがタイムアウトすると同じメッセージを再送することがあるため、
    // 同じmessage_idを二度処理しない（支出・食事などの重複登録を防ぐ）。
    const messageId = event.message?.id;
    if (messageId && (await isDuplicateLineMessage(messageId))) continue;

    if (event.type === "message" && event.message?.type === "text") {
      const text = (event.message.text ?? "").trim();
      const profileId = await findProfileIdByLineUserId(userId);
      if (!profileId) {
        await reply(event, ID_MESSAGE(userId));
        continue;
      }
      const shoppingCommand = parseShoppingListMessage(text);
      // 「割り勘」ボタンの後の人数（「5」「2/5」）。返事待ちが無ければ通常の処理に回す。
      const splitReply = parseSplitReply(text);
      if (splitReply && (await handleSplitReply(event, profileId, splitReply))) continue;
      const presenceCommand = parsePresenceCommand(text);
      if (presenceCommand) {
        await handlePresenceCommand(event, profileId, presenceCommand);
        continue;
      }
      if (isCancelMessage(text)) {
        // 「取り消し」「とりけし」「キャンセル」等 → 直前にLINEから登録した内容を消す。
        await handleCancelCommand(event, profileId);
      } else if (isAdvanceOnlyMessage(text)) {
        // 「立替」だけ（写真を送った直後など）→ 直前に登録した支出に後から適用する。
        await handleAdvanceOnlyText(event, profileId, text);
      } else if (isSplitOnlyMessage(text)) {
        // 「3人で2人分」だけ（レシートを送った直後など）→ 直前の支出に割り勘を適用する。
        await handleSplitOnlyText(event, profileId, text);
      } else if (text === "承認") {
        await handleApproveCommand(event, profileId);
      } else if (text === "完了") {
        await handleCompleteCommand(event);
      } else if (shoppingCommand) {
        // 「買い物リスト」→ 西友リストを送信（購入済みに）、「買い物リスト確認」→ 見るだけ、
        // 「醤油 買い物リスト」「Amazon醤油 リンク」→ リストに追加。
        if (shoppingCommand.kind === "send") await handleShoppingListCommand(event, profileId);
        else if (shoppingCommand.kind === "show") await handleShoppingListShowCommand(event);
        else await handleShoppingListAdd(event, profileId, shoppingCommand.store, shoppingCommand.items);
      } else {
        await handleFreeText(event, profileId, text);
      }
      continue;
    }

    if (event.type === "postback") {
      const profileId = await findProfileIdByLineUserId(userId);
      const data = event.postback?.data ?? "";
      if (!profileId) {
        await reply(event, ID_MESSAGE(userId));
      } else if (data.startsWith("paidby:") || data.startsWith("paidby_clear:")) {
        const set = data.startsWith("paidby:");
        const ids = data.slice(data.indexOf(":") + 1).split(",").filter(Boolean);
        await applyAdvance(event, profileId, ids, set);
      } else if (data.startsWith("split:")) {
        const ids = data.slice("split:".length).split(",").filter(Boolean);
        await handleSplitButton(event, profileId, ids);
      } else if (parseAccountPostback(data)) {
        const { accountId, ids } = parseAccountPostback(data)!;
        try {
          await applyAccountChange(event, profileId, accountId, ids);
        } catch (e) {
          console.error("LINE account change failed", e);
          await reply(event, "口座の変更に失敗しました。アプリから変更してください。");
        }
      }
      continue;
    }

    if (event.type === "message" && event.message?.type === "image") {
      const profileId = await findProfileIdByLineUserId(userId);
      if (!profileId) {
        await reply(event, "この写真を記録するには、まず家計簿アプリの「設定」→「LINE通知」でLINE連携をしてください。");
      } else {
        await handleImageMessage(event, profileId);
      }
      continue;
    }

    await reply(event, ID_MESSAGE(userId));
  }

  return NextResponse.json({ ok: true });
}
