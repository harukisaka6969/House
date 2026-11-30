import { describe, it, expect } from "vitest";
import { nightlyAccountMessage, NIGHTLY_ACCOUNT_BY_SLUG } from "@/lib/accountDigest";

describe("nightlyAccountMessage", () => {
  const base = { accountName: "第1口座", periodFrom: "2026-11-25", today: "2026-11-30" };

  it("合計と件数、予算の残りを出す", () => {
    expect(nightlyAccountMessage({ ...base, total: 52340, count: 18, budget: 150000 })).toBe(
      "🌙 第1口座の今月（11/25〜11/30）の合計: 52,340円（18件）\n予算150,000円のうち、残り97,660円"
    );
  });

  it("予算を超えていればオーバー額を出す", () => {
    expect(nightlyAccountMessage({ ...base, total: 160000, count: 40, budget: 150000 })).toContain("予算150,000円を10,000円オーバーしています");
  });

  it("予算が0なら予算の行は出さない", () => {
    expect(nightlyAccountMessage({ ...base, total: 0, count: 0, budget: 0 })).toBe("🌙 第1口座の今月（11/25〜11/30）の合計: 0円（0件）");
  });
});

describe("NIGHTLY_ACCOUNT_BY_SLUG", () => {
  it("アリサは第1口座、遥希は第3口座", () => {
    expect(NIGHTLY_ACCOUNT_BY_SLUG).toEqual({ arisa: "a1", haruki: "a3" });
  });
});
