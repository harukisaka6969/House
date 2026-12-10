import { describe, it, expect, vi, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  COLLIDE_RADIUS,
  GROUP_ORDER,
  KNOWN_GROUPS,
  chargeStrength,
  describeFrequency,
  effectiveHowMet,
  escapeHtml,
  filterGraph,
  fitZoom,
  showAllLabels,
  formatMeetingDate,
  groupCenters,
  groupColor,
  layoutLinkDistance,
  layoutLinkStrength,
  linkAlpha,
  linkDistance,
  linkScreenWidth,
  linkWidth,
  localToday,
  meetingsForPair,
  meetingsForPerson,
  mergeLayout,
  nodeScreenRadius,
  nodesWithinHops,
  nodeRadius,
  orderGroups,
  parseLayout,
  normalizeName,
  personMatches,
  relayoutUnpinned,
  seedPositions,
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

  it("グループ一覧: アリサ側は無く、JAL・市川学園・趣味がある。「自分」は推奨一覧に出さない", () => {
    expect(KNOWN_GROUPS).toEqual(["家族", "JAL", "インド", "市川学園", "カナダ", "慶應", "仕事", "趣味", "その他"]);
    expect(GROUP_ORDER[0]).toBe("自分");
    expect(KNOWN_GROUPS).not.toContain("アリサ側");
  });

  it("JAL と 市川学園 は固定色で、他の固定色とかぶらない", () => {
    const fixed = GROUP_ORDER.map((g) => groupColor(g));
    expect(new Set(fixed).size).toBe(fixed.length);
    expect(groupColor("JAL")).toBe("#E8508A");
    expect(groupColor("市川学園")).toBe("#6E7FF3");
    // 一覧に無いグループは名前から決まる色（毎回同じ）
    expect(groupColor("アリサ側")).toBe(groupColor("アリサ側"));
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

describe("2D表示の大きさ（画面px）", () => {
  it("通常は3px前後・上限5px、自分は6px、ホバー・選択中は一回り大きい", () => {
    expect(nodeScreenRadius({ isSelf: false, degree: 1 })).toBeCloseTo(3.05, 2);
    expect(nodeScreenRadius({ isSelf: false, degree: 0 })).toBeGreaterThanOrEqual(2.5);
    expect(nodeScreenRadius({ isSelf: false, degree: 9 })).toBeGreaterThan(nodeScreenRadius({ isSelf: false, degree: 1 }));
    expect(nodeScreenRadius({ isSelf: false, degree: 500 })).toBe(5);
    expect(nodeScreenRadius({ isSelf: true, degree: 0 })).toBe(6);
    expect(nodeScreenRadius({ isSelf: true, degree: 80 })).toBe(6);
    expect(nodeScreenRadius({ isSelf: false, degree: 4 }, true)).toBe(nodeScreenRadius({ isSelf: false, degree: 4 }) + 2);
  });

  it("線: 親密度が低い・空欄ほど細く薄い。自分につながる線は他人同士より薄い", () => {
    expect(linkScreenWidth(5, false)).toBeGreaterThan(linkScreenWidth(1, false));
    expect(linkScreenWidth(null, false)).toBeLessThan(linkScreenWidth(1, false));
    expect(linkAlpha(5, false)).toBeGreaterThan(linkAlpha(1, false));
    expect(linkAlpha(null, false)).toBeLessThan(linkAlpha(1, false));
    for (const i of [null, 1, 3, 5]) {
      expect(linkAlpha(i, true)).toBeLessThan(linkAlpha(i, false));
      expect(linkScreenWidth(i, true)).toBeLessThanOrEqual(linkScreenWidth(i, false));
    }
    expect(linkAlpha(5, false)).toBeLessThanOrEqual(1);
  });
});

describe("ラベルを出すズーム", () => {
  it("全体が収まる倍率の1.8倍以上で全員、それ未満は出さない（人数で基準が変わる）", () => {
    const small = [{ x: 0, y: 0 }, { x: 100, y: 100 }];
    const big = [{ x: 0, y: 0 }, { x: 1000, y: 1000 }];
    expect(fitZoom(small, 680, 680, 40)).toBeCloseTo(6);
    expect(fitZoom(big, 680, 680, 40)).toBeCloseTo(0.6);
    expect(fitZoom([{ x: 1, y: 1 }], 680, 680)).toBe(1);
    expect(fitZoom([{}, { x: 1 }], 680, 680)).toBe(1);
    // 全体表示（倍率 = 基準）ではラベルなし、1.8倍で出る
    expect(showAllLabels(6, 6)).toBe(false);
    expect(showAllLabels(10.8, 6)).toBe(true);
    expect(showAllLabels(1.1, 0.6)).toBe(true);
  });
});

describe("2D自動レイアウト", () => {
  it("線の長さは親密度に反比例、空欄は長く弱い。自分につながる線は弱い", () => {
    expect(layoutLinkDistance(5) * 5).toBeCloseTo(layoutLinkDistance(1) * 1);
    expect(layoutLinkDistance(2)).toBeCloseTo(layoutLinkDistance(1) / 2);
    expect(layoutLinkDistance(null)).toBeGreaterThan(layoutLinkDistance(1));
    expect(layoutLinkStrength(null, false)).toBeLessThan(layoutLinkStrength(1, false));
    expect(layoutLinkStrength(5, false)).toBeGreaterThan(layoutLinkStrength(1, false));
    expect(layoutLinkStrength(5, true)).toBeLessThan(layoutLinkStrength(5, false));
    // 親密度5の自然長でも衝突半径2つ分より長い（重なり防止と矛盾しない）
    expect(layoutLinkDistance(5)).toBeGreaterThan(COLLIDE_RADIUS * 2);
  });

  it("反発力は人数が多いほど弱い（上下限つき）", () => {
    expect(chargeStrength(10)).toBeLessThan(0);
    expect(Math.abs(chargeStrength(200))).toBeLessThan(Math.abs(chargeStrength(20)));
    expect(chargeStrength(1)).toBe(-90);
    expect(chargeStrength(100000)).toBe(-12);
  });

  it("グループの中心: 自分は原点、それ以外は円周上に等間隔（GROUP_ORDER 順、未知のグループは後ろ）", () => {
    expect(orderGroups(["その他", "ゼミ", "JAL", "自分", "家族", "JAL"])).toEqual(["自分", "家族", "JAL", "その他", "ゼミ"]);
    const c = groupCenters(["家族", "JAL", "慶應", "趣味", "自分"], 30);
    expect(c.get("自分")).toEqual({ x: 0, y: 0 });
    const others = ["家族", "JAL", "慶應", "趣味"].map((g) => c.get(g)!);
    const radii = others.map((p) => Math.hypot(p.x, p.y));
    for (const r of radii) expect(r).toBeCloseTo(radii[0], 0);
    // 4グループ → 90度ずつ。最初（家族）は12時の位置
    expect(others[0].x).toBeCloseTo(0, 0);
    expect(others[0].y).toBeLessThan(0);
    const d01 = Math.hypot(others[0].x - others[1].x, others[0].y - others[1].y);
    const d12 = Math.hypot(others[1].x - others[2].x, others[1].y - others[2].y);
    expect(d01).toBeCloseTo(d12, 0);
    // 人数が多いほど円が大きい
    expect(Math.hypot(groupCenters(["家族"], 200).get("家族")!.y, 0)).toBeGreaterThan(radii[0]);
  });

  it("新しく追加された人だけに初期位置を与える（既存の人は動かさない）", () => {
    const centers = new Map([
      ["自分", { x: 0, y: 0 }],
      ["慶應", { x: 100, y: 0 }],
      ["JAL", { x: -100, y: 0 }],
    ]);
    type Nd = { id: string; group: string; isSelf: boolean; x?: number; y?: number };
    const nodes: Nd[] = [
      { id: "s", group: "自分", isSelf: true, x: 3, y: 4 },
      { id: "a", group: "慶應", isSelf: false, x: 200, y: 50 },
      { id: "b", group: "慶應", isSelf: false }, // a とつながる新人 → a の近く
      { id: "c", group: "JAL", isSelf: false }, // 誰ともつながらない新人 → JAL の中心の近く
      { id: "d", group: "JAL", isSelf: false }, // 自分とだけつながる新人 → 自分の位置ではなくグループの中心の近く
    ];
    const links = [
      { source: "a", target: "b" },
      { source: "s", target: "d" },
    ];
    const n = seedPositions(nodes, links, centers, () => 0.5);
    expect(n).toBe(3);
    expect(nodes[0]).toMatchObject({ x: 3, y: 4 });
    expect(nodes[1]).toMatchObject({ x: 200, y: 50 });
    expect(nodes[2]).toMatchObject({ x: 200, y: 50 });
    expect(nodes[3]).toMatchObject({ x: -100, y: 0 });
    expect(nodes[4]).toMatchObject({ x: -100, y: 0 });
    // 乱数のずれは中心から ±20 以内
    const e = { id: "e", group: "慶應", isSelf: false } as Nd;
    seedPositions([e], [], centers, () => 1);
    expect(Math.abs(e.x! - 100)).toBeLessThanOrEqual(20);
  });
});

describe("再配置", () => {
  it("固定した人はそのまま、固定していない人はグループの中心の近くに置き直す", () => {
    const centers = new Map([["慶應", { x: 100, y: 0 }]]);
    const pinned = { id: "p", group: "慶應", isSelf: false, x: 500, y: 500, fx: 500, fy: 500 };
    const free = { id: "f", group: "慶應", isSelf: false, x: -900, y: 900, vx: 30, vy: 30 };
    expect(relayoutUnpinned([pinned, free], [], centers, () => 0.5)).toBe(1);
    expect(pinned).toMatchObject({ x: 500, y: 500, fx: 500, fy: 500 });
    expect(free).toMatchObject({ x: 100, y: 0, vx: 0, vy: 0 });
  });
});

describe("配置の保存（localStorage）", () => {
  it("壊れた値・形の違う値は捨てる", () => {
    expect(parseLayout(null)).toEqual({});
    expect(parseLayout("{oops")).toEqual({});
    expect(parseLayout("[1,2]")).toEqual({});
    expect(parseLayout(JSON.stringify({ a: [1, 2, 1], b: ["x", 2], c: [3, 4], d: null }))).toEqual({ a: [1, 2, 1], c: [3, 4, 0] });
  });

  it("表示中の人は上書き、隠れている人は残し、削除された人は消す。固定は1で残す", () => {
    const prev = { a: [1, 1, 0], hidden: [5, 5, 1], gone: [9, 9, 0] } as const;
    const out = mergeLayout(
      prev as unknown as Record<string, [number, number, 0 | 1]>,
      [
        { id: "a", x: 10.04, y: 20.06 },
        { id: "p", x: 1, y: 2, fx: 1, fy: 2 },
        { id: "nopos" },
      ],
      new Set(["a", "p", "hidden", "nopos"])
    );
    expect(out).toEqual({ a: [10, 20.1, 0], p: [1, 2, 1], hidden: [5, 5, 1] });
  });

  it("保存するのは id と座標だけ（名前などは入らない）", () => {
    const out = mergeLayout({}, [{ id: "a", x: 1, y: 2, name: "田中 太郎" } as { id: string; x: number; y: number }], new Set(["a"]));
    expect(JSON.stringify(out)).not.toContain("田中");
  });
});
