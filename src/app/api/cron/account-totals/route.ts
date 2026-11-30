import { NextResponse } from "next/server";
import { todayStrJST, nowMonthKeyJST, periodRange, nextDayStr } from "@/lib/date";
import { getExpensesInRange } from "@/lib/expenses";
import { getAccounts } from "@/lib/accounts";
import { getLineRecipients } from "@/lib/profiles";
import { sendLineMessage } from "@/lib/lineNotify";
import { NIGHTLY_ACCOUNT_BY_SLUG, nightlyAccountMessage } from "@/lib/accountDigest";

/** Vercel Cronから毎晩23時（JST）に呼ばれる。アリサには第1口座、遥希には第3口座の、
 * 今月（25日始まり）の今日までの支出合計をLINEで送る。 */
export async function GET(req: Request) {
  const secret = process.env.CRON_SECRET;
  if (secret) {
    const auth = req.headers.get("authorization");
    if (auth !== `Bearer ${secret}`) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const today = todayStrJST();
  const { from } = periodRange(nowMonthKeyJST());
  const [rows, accounts, recipients] = await Promise.all([getExpensesInRange(from, nextDayStr(today)), getAccounts(), getLineRecipients()]);

  const sent: { slug: string; account: string; total: number }[] = [];
  for (const r of recipients) {
    const accountId = NIGHTLY_ACCOUNT_BY_SLUG[r.slug];
    const account = accounts.find((a) => a.id === accountId);
    if (!account) continue;
    const mine = rows.filter((e) => e.account_id === accountId);
    const total = mine.reduce((s, e) => s + (Number(e.amount) || 0), 0);
    const message = nightlyAccountMessage({
      accountName: account.name.replace(/（.*?）/g, ""),
      total,
      count: mine.length,
      budget: Number(account.budget) || 0,
      periodFrom: from,
      today,
    });
    try {
      await sendLineMessage(r.line_user_id, message);
      sent.push({ slug: r.slug, account: accountId, total });
    } catch (e) {
      console.error("nightly account total LINE failed", r.slug, e);
    }
  }
  return NextResponse.json({ date: today, sent });
}
