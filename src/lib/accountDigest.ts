/**
 * 毎晩23時のLINE「今月ここまでの口座の合計」（純粋関数のみ・テストから直接読める）。
 * アリサには第1口座（生活費。アリサが管理）、遥希には第3口座（趣味・娯楽・交際）の、
 * 今月（25日始まり）の今日までの支出合計を送る。
 */

/** 誰にどの口座の合計を送るか（profileのslug → 口座id）。 */
export const NIGHTLY_ACCOUNT_BY_SLUG: Record<string, string> = {
  arisa: "a1",
  haruki: "a3",
};

const yen = (n: number) => `${Math.round(n).toLocaleString("ja-JP")}円`;
const md = (d: string) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`;

/** 送る文面。予算が設定されていれば残りも添える（予算0は「予算未設定」として出さない）。 */
export function nightlyAccountMessage(input: {
  accountName: string;
  total: number;
  count: number;
  budget: number;
  periodFrom: string;
  today: string;
}): string {
  const lines = [`🌙 ${input.accountName}の今月（${md(input.periodFrom)}〜${md(input.today)}）の合計: ${yen(input.total)}（${input.count}件）`];
  if (input.budget > 0) {
    const rest = input.budget - input.total;
    lines.push(rest >= 0 ? `予算${yen(input.budget)}のうち、残り${yen(rest)}` : `予算${yen(input.budget)}を${yen(-rest)}オーバーしています`);
  }
  return lines.join("\n");
}
