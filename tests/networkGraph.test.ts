import { describe, it, expect, vi, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  KNOWN_GROUPS,
  describeFrequency,
  effectiveHowMet,
  escapeHtml,
  filterGraph,
  formatMeetingDate,
  linkDistance,
  linkWidth,
  localToday,
  meetingsForPair,
  meetingsForPerson,
  nodesWithinHops,
  nodeRadius,
  normalizeName,
  personMatches,
  sortConnections,
  type NetworkMeeting,
  type NetworkPerson,
  type NetworkRelationship,
  type RelationshipStats,
} from "@/lib/networkGraph";

function person(id: string, over: Partial<NetworkPerson> = {}): NetworkPerson {
  return {
    id,
    name: id,
    name_kana: null,
    nickname: null,
    aliases: [],
    group_name: "友人",
    tags: [],
    how_met: null,
    notes: null,
    is_self: false,
    linked_person_id: null,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    ...over,
  };
}

function rel(a: string, b: string, intimacy: number | null = 3): NetworkRelationship {
  return {
    id: `${a}-${b}`,
    person_a_id: a,
    person_b_id: b,
    type: "友人",
    intimacy,
    notes: null,
    first_met: null,
    first_met_precision: null,
    how_met: null,
    created_at: "",
    updated_at: "",
  };
}

function meeting(id: string, date: string, participants: string[], self_attended = true, over: Partial<NetworkMeeting> = {}): NetworkMeeting {
  return { id, date, date_precision: "day", place: null, title: id, episode: null, self_attended, participant_ids: participants, ...over };
}

describe("名前の正規化（DBの network_norm と同じ規則）", () => {
  it("全角/半角・カタカナ/ひらがな・空白を同一視する", () => {
    expect(normalizeName("ﾀﾅｶ　タロウ")).toBe("たなかたろう");
    expect(normalizeName(" Tanaka  Taro ")).toBe("tanakataro");
    expect(normalizeName("ハルキ")).toBe(normalizeName("はるき"));
    expect(normalizeName(null)).toBe("");
  });

  it("名前・読み・ニックネーム・別表記のどれかに部分一致すれば検索に出る", () => {
    const p = person("x", { name: "田中 太郎", name_kana: "たなか たろう", nickname: "タロ", aliases: ["Taro Tanaka"] });
    expect(personMatches(p, "田中")).toBe(true);
    expect(personMatches(p, "タナカ")).toBe(true);
    expect(personMatches(p, "たろ")).toBe(true);
    expect(personMatches(p, "taro")).toBe(true);
    expect(personMatches(p, "佐藤")).toBe(false);
    expect(personMatches(p, "  ")).toBe(true);
  });
});

describe("表示", () => {
  it("日付は精度に合わせて表示する", () => {
    expect(formatMeetingDate("2024-05-03", "day")).toBe("2024/05/03");
    expect(formatMeetingDate("2024-05-01", "month")).toBe("2024年5月");
    expect(formatMeetingDate("2019-01-01", "year")).toBe("2019年");
  });

  it("親密なほど線は太く、距離は短い。不明は細く中間の距離", () => {
    expect(linkWidth(5)).toBeGreaterThan(linkWidth(1));
    expect(linkDistance(5)).toBeLessThan(linkDistance(1));
    expect(linkWidth(null)).toBeLessThan(linkWidth(1));
    expect(linkDistance(null)).toBe(linkDistance(3));
  });

  it("繋がりは親密度の高い順、不明は最後", () => {
    const sorted = sortConnections([
      { relationship: rel("s", "a", null), other: person("a") },
      { relationship: rel("s", "b", 2), other: person("b") },
      { relationship: rel("s", "c", 5), other: person("c") },
    ]);
    expect(sorted.map((c) => c.other.id)).toEqual(["c", "b", "a"]);
  });
});

describe("2D/3D表示", () => {
  it("ツールチップに入る名前はHTMLとして解釈されない", () => {
    expect(escapeHtml(`<b>"A&B"</b>'s`)).toBe("&lt;b&gt;&quot;A&amp;B&quot;&lt;/b&gt;&#39;s");
  });

  it("ノードはつながりが多いほど大きく、自分は固定サイズ", () => {
    expect(nodeRadius({ isSelf: false, degree: 9 })).toBeGreaterThan(nodeRadius({ isSelf: false, degree: 1 }));
    expect(nodeRadius({ isSelf: true, degree: 0 })).toBe(nodeRadius({ isSelf: true, degree: 50 }));
  });

  // 2D表示中に three.js を読み込まないための構造上の約束（3D は動的 import でだけ参照する）
  it("2D側のコードは3Dライブラリを静的に import しない", () => {
    const root = join(__dirname, "..", "src");
    const read = (f: string) => readFileSync(join(root, f), "utf8");
    const staticImports = (src: string) => [...src.matchAll(/^import\s[^;]*?from\s+"([^"]+)"/gm)].map((m) => m[1]);
    for (const f of ["components/sections/Network.tsx", "components/network/NetworkCanvas.tsx", "lib/networkGraph.ts"]) {
      const imports = staticImports(read(f));
      expect(imports.filter((i) => /three|force-graph-3d|NetworkCanvas3D/.test(i)), f).toEqual([]);
    }
    expect(read("components/sections/Network.tsx")).toMatch(/dynamic\(\(\) => import\("\.\.\/network\/NetworkCanvas3D"\)/);
  });
});

describe("頻度・経緯・グループ（0071）", () => {
  const stats = (over: Partial<RelationshipStats>): RelationshipStats => ({
    relationship_id: "r",
    last_met: null,
    last_met_precision: null,
    meetings_12m: 0,
    meetings_total: 0,
    stale: false,
    ...over,
  });

  it("頻度: 日精度なら何日前か、粗い精度なら期間だけ", () => {
    expect(describeFrequency(stats({ last_met: "2025-11-03", last_met_precision: "day", meetings_12m: 0, meetings_total: 3 }), "2026-12-09")).toEqual({
      last: "2025/11/03",
      ago: "401日前",
      recent: "直近12か月 0回・全3回",
    });
    expect(describeFrequency(stats({ last_met: "2025-05-01", last_met_precision: "month", meetings_12m: 1, meetings_total: 1 }), "2026-12-09").ago).toBeNull();
    expect(describeFrequency(null, "2026-12-09").last).toBe("記録なし");
  });

  it("知り合った経緯: 遥希との関係の how_met を優先し、無ければ people.how_met", () => {
    const self = person("s", { is_self: true, how_met: null });
    const p = person("p", { how_met: "ピアノ教室" });
    const withSelf = { ...rel("p", "s"), how_met: "ボルダリングジム" };
    expect(effectiveHowMet(p, [{ relationship: withSelf, other: self }])).toBe("ボルダリングジム");
    expect(effectiveHowMet(p, [{ relationship: { ...withSelf, how_met: "  " }, other: self }])).toBe("ピアノ教室");
    expect(effectiveHowMet(p, [{ relationship: { ...rel("p", "x"), how_met: "別の人経由" }, other: person("x") }])).toBe("ピアノ教室");
  });

  it("グループ一覧に「趣味」がある", () => {
    expect(KNOWN_GROUPS).toContain("趣味");
  });

  it("今日はローカル日付（UTCにしない）", () => {
    expect(localToday(new Date(2026, 11, 9, 7, 30))).toBe("2026-12-09");
  });
});

describe("会った記録の抽出", () => {
  const SELF = "self";
  const ms = [
    meeting("m1", "2024-01-01", ["a"], true),
    meeting("m2", "2024-02-01", ["a", "b"], false), // 遥希不在の他人同士
    meeting("m3", "2024-03-01", ["a", "b"], true),
    meeting("m4", "2023-12-01", ["b"], true),
  ];

  it("遥希との線は self_attended=true の回だけ", () => {
    expect(meetingsForPair(ms, SELF, "a", SELF).map((m) => m.id)).toEqual(["m3", "m1"]);
    expect(meetingsForPair(ms, "b", SELF, SELF).map((m) => m.id)).toEqual(["m3", "m4"]);
  });

  it("他人同士の線は2人とも参加している回（遥希の在不在は問わない）", () => {
    expect(meetingsForPair(ms, "a", "b", SELF).map((m) => m.id)).toEqual(["m3", "m2"]);
  });

  it("人のタイムライン: 本人は居合わせた回すべて、他人はその人が参加した回すべて", () => {
    expect(meetingsForPerson(ms, SELF, SELF).map((m) => m.id)).toEqual(["m3", "m1", "m4"]);
    expect(meetingsForPerson(ms, "a", SELF).map((m) => m.id)).toEqual(["m3", "m2", "m1"]);
  });

  it("同じ日付なら精度の細かい方が先", () => {
    const list = meetingsForPerson(
      [meeting("y", "2024-01-01", ["a"], true, { date_precision: "year" }), meeting("d", "2024-01-01", ["a"], true)],
      "a",
      SELF
    );
    expect(list.map((m) => m.id)).toEqual(["d", "y"]);
  });
});

describe("グラフの表示範囲", () => {
  // self - a - b - c - d,  self - e(仕事)
  const people = [
    person("self", { is_self: true, group_name: "自分" }),
    person("a"),
    person("b"),
    person("c"),
    person("d"),
    person("e", { group_name: "仕事" }),
  ];
  const rels = [rel("self", "a"), rel("a", "b"), rel("b", "c"), rel("c", "d"), rel("self", "e")];

  it("Nホップ以内を距離つきで返す", () => {
    const d = nodesWithinHops("a", rels.map((r) => ({ a: r.person_a_id, b: r.person_b_id })), 2);
    expect(Object.fromEntries(d)).toEqual({ a: 0, self: 1, b: 1, c: 2, e: 2 });
  });

  it("デフォルト（フォーカス無し）は全体表示", () => {
    const r = filterGraph(people, rels, { groups: null, hideSelf: false, focusId: null, hops: 0 });
    expect(r.nodeIds.size).toBe(6);
    expect(r.relationships).toHaveLength(5);
  });

  it("自分ノードを隠すと自分と自分の線が消える", () => {
    const r = filterGraph(people, rels, { groups: null, hideSelf: true, focusId: null, hops: 0 });
    expect(r.nodeIds.has("self")).toBe(false);
    expect(r.relationships.map((x) => x.id)).toEqual(["a-b", "b-c", "c-d"]);
  });

  it("グループで絞っても自分ノードは残る（自分を隠すトグルでだけ消える）", () => {
    const r = filterGraph(people, rels, { groups: new Set(["仕事"]), hideSelf: false, focusId: null, hops: 0 });
    expect([...r.nodeIds].sort()).toEqual(["e", "self"]);
  });

  it("フォーカスは絞り込み後のグラフ上で数える（自分を隠すと自分経由の道は使わない）", () => {
    const withSelf = filterGraph(people, rels, { groups: null, hideSelf: false, focusId: "e", hops: 2 });
    expect([...withSelf.nodeIds].sort()).toEqual(["a", "e", "self"]);
    const r = filterGraph(people, rels, { groups: null, hideSelf: true, focusId: "a", hops: 1 });
    expect([...r.nodeIds].sort()).toEqual(["a", "b"]);
  });

  it("起点が非表示ならフォーカスは無視して全体", () => {
    const r = filterGraph(people, rels, { groups: null, hideSelf: true, focusId: "self", hops: 1 });
    expect(r.nodeIds.size).toBe(5);
  });
});

// ---------------------------------------------------------------------------
// API の権限: 遥希の owner セッション以外は403
// ---------------------------------------------------------------------------
const sessionMock = vi.hoisted(() => ({ current: null as null | { profile_id: string; slug: string; role: "owner" | "family" | "kiosk" } }));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/session", () => ({ getSession: async () => sessionMock.current }));

describe("requireNetworkSession", () => {
  beforeEach(() => {
    sessionMock.current = null;
  });

  it("未ログインは401、アリサ・家族・キオスクは403、遥希だけ通る", async () => {
    const { requireNetworkSession, ApiError } = await import("@/lib/apiAuth");
    const statusOf = async () => {
      try {
        await requireNetworkSession();
        return 200;
      } catch (e) {
        return e instanceof ApiError ? e.status : 500;
      }
    };
    expect(await statusOf()).toBe(401);
    sessionMock.current = { profile_id: "p2", slug: "arisa", role: "owner" };
    expect(await statusOf()).toBe(403);
    sessionMock.current = { profile_id: "p3", slug: "haruki", role: "family" };
    expect(await statusOf()).toBe(403);
    sessionMock.current = { profile_id: "p4", slug: "kiosk", role: "kiosk" };
    expect(await statusOf()).toBe(403);
    sessionMock.current = { profile_id: "p1", slug: "haruki", role: "owner" };
    expect(await statusOf()).toBe(200);
  });
});
