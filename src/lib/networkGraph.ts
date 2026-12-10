/**
 * 人間関係ネットワーク（遥希専用）のクライアント・サーバー共通ロジック。
 * DBに触らない純粋関数だけを置く（テスト対象）。DBアクセスは src/lib/network.ts。
 */

/** このプロフィールのセッションだけがネットワーク機能を見られる（API・メニュー表示の両方で使う）。 */
export const NETWORK_OWNER_SLUG = "haruki";

export type DatePrecision = "day" | "month" | "year";

export interface NetworkPerson {
  id: string;
  name: string;
  name_kana: string | null;
  nickname: string | null;
  aliases: string[];
  group_name: string;
  tags: string[];
  how_met: string | null;
  notes: string | null;
  is_self: boolean;
  linked_person_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface NetworkRelationship {
  id: string;
  person_a_id: string;
  person_b_id: string;
  type: string;
  /** 主観的な近さ 1〜5（会う頻度ではない）。null = 不明 */
  intimacy: number | null;
  notes: string | null;
  /** 知り合った時期（精度で切り詰め済み）と経緯 */
  first_met: string | null;
  first_met_precision: DatePrecision | null;
  how_met: string | null;
  created_at: string;
  updated_at: string;
}

/** 会った記録から計算した頻度（DB関数 network_relationship_stats）。 */
export interface RelationshipStats {
  relationship_id: string;
  last_met: string | null;
  last_met_precision: DatePrecision | null;
  meetings_12m: number;
  meetings_total: number;
  /** intimacy 4以上なのに365日以上会っていない（記録0件は false） */
  stale: boolean;
}

/** 親密度の推移（network_relationship_history）。 */
export interface IntimacyHistoryEntry {
  id: string;
  as_of: string;
  as_of_precision: DatePrecision;
  intimacy: number;
  note: string | null;
  created_at: string;
}

export interface NetworkMeeting {
  id: string;
  date: string;
  date_precision: DatePrecision;
  place: string | null;
  title: string;
  episode: string | null;
  self_attended: boolean;
  participant_ids: string[];
}

export interface NetworkGraphResponse {
  people: NetworkPerson[];
  relationships: NetworkRelationship[];
  /** relationship_id → 頻度 */
  stats: Record<string, RelationshipStats>;
}

export interface PersonConnection {
  relationship: NetworkRelationship;
  other: NetworkPerson;
}

export interface PersonDetailResponse {
  person: NetworkPerson;
  connections: PersonConnection[];
  meetings: NetworkMeeting[];
  /** meetings の参加者名を引くための id → 名前 */
  names: Record<string, string>;
}

export interface RelationshipDetailResponse {
  relationship: NetworkRelationship;
  a: NetworkPerson;
  b: NetworkPerson;
  stats: RelationshipStats | null;
  /** 親密度の推移（古い順） */
  history: IntimacyHistoryEntry[];
  meetings: NetworkMeeting[];
  names: Record<string, string>;
}

// ---------------------------------------------------------------------------
// 名前の正規化（DBの network_norm と同じ規則）
// ---------------------------------------------------------------------------

/** NFKC → カタカナをひらがなへ → 空白・中黒・ピリオド除去 → 小文字化。 */
export function normalizeName(s: string | null | undefined): string {
  if (!s) return "";
  return s
    .normalize("NFKC")
    .replace(/[ァ-ヶ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60))
    .replace(/[\s・･.]/g, "")
    .toLowerCase();
}

/** 名前・読み・ニックネーム・別表記のどれかに部分一致するか。 */
export function personMatches(p: Pick<NetworkPerson, "name" | "name_kana" | "nickname" | "aliases">, query: string): boolean {
  const q = normalizeName(query);
  if (!q) return true;
  return [p.name, p.name_kana, p.nickname, ...p.aliases].some((v) => normalizeName(v).includes(q));
}

// ---------------------------------------------------------------------------
// 表示用
// ---------------------------------------------------------------------------

/** グループの並び順（表示・凡例・レイアウトの島の並び）。「自分」は遥希本人専用。 */
export const GROUP_ORDER = ["自分", "家族", "JAL", "インド", "市川学園", "カナダ", "慶應", "仕事", "趣味", "その他"] as const;

const GROUP_COLORS: Record<string, string> = {
  自分: "#F5A524",
  家族: "#F26D5F",
  JAL: "#E8508A",
  インド: "#7BD389",
  市川学園: "#6E7FF3",
  カナダ: "#5FA8F2",
  慶應: "#B38CF2",
  仕事: "#4FD1C5",
  趣味: "#C9D65B",
  その他: "#93A0AE",
};

/** CHAT_SPEC.md / DATA_SPEC.md に載せる推奨グループ（色が固定のもの。「自分」は本人専用なので除く）。 */
export const KNOWN_GROUPS: string[] = GROUP_ORDER.filter((g) => g !== "自分");

const FALLBACK_COLORS = ["#E8C468", "#6CC3D5", "#D98CB3", "#A3D977", "#F2A65A", "#8FA8F2", "#C9A0DC", "#73C2A0"];

export function groupColor(group: string): string {
  if (GROUP_COLORS[group]) return GROUP_COLORS[group];
  let h = 0;
  for (const ch of group) h = (h * 31 + ch.codePointAt(0)!) >>> 0;
  return FALLBACK_COLORS[h % FALLBACK_COLORS.length];
}

/** 親密度 → 線の太さ（不明は細線）。 */
export function linkWidth(intimacy: number | null): number {
  return intimacy == null ? 0.6 : 0.4 + intimacy * 0.9;
}

/** 親密度 → ばねの自然長（親密なほど近い）。不明は「3」相当。 */
export function linkDistance(intimacy: number | null): number {
  const i = intimacy ?? 3;
  return 22 + (6 - i) * 26;
}

/** 3D表示で太い線（円柱）にする親密度の下限。それ未満は軽い1px線で描く。 */
export const THICK_LINK_MIN_INTIMACY = 4;

/** グラフに渡すノード。force-graph が x/y(/z)/vx/vy を書き込む。 */
export interface GraphNode {
  id: string;
  name: string;
  group: string;
  isSelf: boolean;
  degree: number;
}

export interface GraphLink {
  id: string;
  source: string;
  target: string;
  intimacy: number | null;
  type: string;
  /** intimacy 4以上なのに1年以上会っていない → 点線 */
  stale: boolean;
  /** 片方が遥希本人（薄く描き、レイアウトでも弱く引く） */
  touchesSelf: boolean;
}

// ---------------------------------------------------------------------------
// 2D 表示: 大きさは「画面上のpx」で決め、描画時に ÷ globalScale して座標に直す
// （ズームしても見た目の大きさが変わらない）。
// ---------------------------------------------------------------------------

/** ノードの画面上の半径(px)。通常 3px 前後・上限 5px、自分 6px。ホバー・選択中は +2px。 */
export function nodeScreenRadius(n: Pick<GraphNode, "isSelf" | "degree">, emphasized = false): number {
  const r = n.isSelf ? 6 : Math.min(5, 2.6 + Math.sqrt(Math.max(0, n.degree)) * 0.45);
  return emphasized ? r + 2 : r;
}

/**
 * 全員の名前を出すズーム: 「全体が収まる倍率」のこの倍以上にズームインしたとき（それ未満はホバー中の人だけ）。
 * 絶対値にしないのは、人数や配置の広さで「全体表示の倍率」自体が変わるため。
 */
export const LABEL_ZOOM_RATIO = 1.8;

/** 点の集まりが width×height（余白 padding）に収まる倍率。点が無い・1点だけなら 1。 */
export function fitZoom(points: { x?: number; y?: number }[], width: number, height: number, padding = 40): number {
  const ps = points.filter((p) => Number.isFinite(p.x) && Number.isFinite(p.y));
  if (ps.length < 2) return 1;
  const xs = ps.map((p) => p.x!);
  const ys = ps.map((p) => p.y!);
  const bw = Math.max(1, Math.max(...xs) - Math.min(...xs));
  const bh = Math.max(1, Math.max(...ys) - Math.min(...ys));
  return Math.max(0.01, Math.min((width - 2 * padding) / bw, (height - 2 * padding) / bh));
}

/** 全員の名前を出すか（ホバー中の人は別途いつでも出す）。 */
export function showAllLabels(scale: number, fitScale: number): boolean {
  return scale >= fitScale * LABEL_ZOOM_RATIO;
}
/** ラベルの文字サイズ(画面px)。 */
export const LABEL_FONT_PX = 11;

/** 線の太さ(画面px)。親密度が低い・空欄ほど細い。自分につながる線は少し細く。 */
export function linkScreenWidth(intimacy: number | null, touchesSelf: boolean): number {
  const w = intimacy == null ? 0.5 : 0.5 + intimacy * 0.3;
  return touchesSelf ? w * 0.8 : w;
}

/** 線の不透明度。親密度が低い・空欄ほど薄い。自分につながる線は他人同士の線より薄くして、後者を目立たせる。 */
export function linkAlpha(intimacy: number | null, touchesSelf: boolean): number {
  const a = intimacy == null ? 0.12 : 0.12 + intimacy * 0.1;
  return touchesSelf ? a * 0.45 : a;
}

// ---------------------------------------------------------------------------
// 2D 自動レイアウト（物理演算の力。値はすべて座標空間＝ズームとは無関係）
// ---------------------------------------------------------------------------

/** ノード同士の重なりを防ぐ衝突半径（座標空間の固定値。画面固定の描画サイズとは連動させない）。 */
export const COLLIDE_RADIUS = 9;

/** 線の自然長: 親密度に反比例。空欄は長め。 */
export function layoutLinkDistance(intimacy: number | null): number {
  return intimacy == null ? 150 : 140 / intimacy;
}

/** 線の引く強さ: 親密なほど強い。空欄は弱く。自分につながる線は弱めて、グループの島を崩さない。 */
export function layoutLinkStrength(intimacy: number | null, touchesSelf: boolean): number {
  const s = intimacy == null ? 0.03 : 0.08 + intimacy * 0.06;
  return touchesSelf ? s * 0.35 : s;
}

/** 反発力: 人数が多いほど弱く（全体が広がりすぎない）、少ないほど強く。 */
export function chargeStrength(nodeCount: number): number {
  return -Math.max(12, Math.min(90, 320 / Math.sqrt(Math.max(1, nodeCount))));
}

/** グループの並び（GROUP_ORDER 順、それ以外は名前順で後ろ）。 */
export function orderGroups(groups: Iterable<string>): string[] {
  const order = GROUP_ORDER as readonly string[];
  return [...new Set(groups)].sort((a, b) => {
    const ia = order.indexOf(a);
    const ib = order.indexOf(b);
    if (ia >= 0 && ib >= 0) return ia - ib;
    if (ia >= 0) return -1;
    if (ib >= 0) return 1;
    return a.localeCompare(b, "ja");
  });
}

/**
 * グループごとの引力の中心。「自分」は原点、それ以外は円周上に等間隔（12時から時計回り）。
 * 円の半径は人数に応じて広げる。
 */
export function groupCenters(groups: Iterable<string>, nodeCount: number): Map<string, { x: number; y: number }> {
  const list = orderGroups(groups).filter((g) => g !== "自分");
  const R = 60 + 24 * Math.sqrt(Math.max(1, nodeCount));
  const m = new Map<string, { x: number; y: number }>([["自分", { x: 0, y: 0 }]]);
  list.forEach((g, i) => {
    const t = -Math.PI / 2 + (2 * Math.PI * i) / list.length;
    m.set(g, { x: Math.round(R * Math.cos(t) * 10) / 10, y: Math.round(R * Math.sin(t) * 10) / 10 });
  });
  return m;
}

type Positioned = { id: string; group: string; isSelf: boolean; x?: number; y?: number };

function hasPos(n: Positioned): boolean {
  return Number.isFinite(n.x) && Number.isFinite(n.y);
}

/**
 * まだ座標が無いノード（新しく追加された人）だけに初期位置を与える。既にある人は今の位置のまま。
 * 置き場所: 位置の決まっている相手がいればその平均の近く、いなければ自分のグループの中心の近く。
 * 返り値は位置を与えた人数。
 */
export function seedPositions<T extends Positioned>(
  nodes: T[],
  links: { source: string; target: string }[],
  centers: Map<string, { x: number; y: number }>,
  rand: () => number = Math.random
): number {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const adj = new Map<string, string[]>();
  for (const l of links) {
    (adj.get(l.source) ?? adj.set(l.source, []).get(l.source)!).push(l.target);
    (adj.get(l.target) ?? adj.set(l.target, []).get(l.target)!).push(l.source);
  }
  const jitter = (s: number) => (rand() - 0.5) * 2 * s;
  let seeded = 0;
  for (const n of nodes) {
    if (hasPos(n)) continue;
    const placed = (adj.get(n.id) ?? []).map((id) => byId.get(id)).filter((m): m is T => !!m && hasPos(m) && !m.isSelf);
    if (n.isSelf) {
      n.x = 0;
      n.y = 0;
    } else if (placed.length > 0) {
      n.x = placed.reduce((s, m) => s + m.x!, 0) / placed.length + jitter(14);
      n.y = placed.reduce((s, m) => s + m.y!, 0) / placed.length + jitter(14);
    } else {
      const c = centers.get(n.group) ?? { x: 0, y: 0 };
      n.x = c.x + jitter(20);
      n.y = c.y + jitter(20);
    }
    seeded++;
  }
  return seeded;
}

/**
 * 「再配置」: 固定していない人（fx/fy の無い人）の座標と速度を捨てて、グループの中心の近くから置き直す。
 * 固定した人はそのまま。返り値は置き直した人数。
 */
export function relayoutUnpinned<T extends Positioned & { vx?: number; vy?: number; fx?: number | null; fy?: number | null }>(
  nodes: T[],
  links: { source: string; target: string }[],
  centers: Map<string, { x: number; y: number }>,
  rand: () => number = Math.random
): number {
  for (const n of nodes) {
    if (n.fx != null && n.fy != null) continue;
    n.x = undefined;
    n.y = undefined;
    n.vx = 0;
    n.vy = 0;
  }
  return seedPositions(nodes, links, centers, rand);
}

// ---------------------------------------------------------------------------
// 収束後の配置の保存（localStorage）。中身は id と座標だけ（名前などの個人情報は入れない）。
// ---------------------------------------------------------------------------

export const LAYOUT_STORAGE_KEY = "house.network.layout.v1";

/** id → [x, y, 固定なら1] */
export type SavedLayout = Record<string, [number, number, 0 | 1]>;

export function parseLayout(raw: string | null | undefined): SavedLayout {
  if (!raw) return {};
  try {
    const v = JSON.parse(raw) as unknown;
    if (!v || typeof v !== "object" || Array.isArray(v)) return {};
    const out: SavedLayout = {};
    for (const [id, e] of Object.entries(v as Record<string, unknown>)) {
      if (!Array.isArray(e) || !Number.isFinite(e[0]) || !Number.isFinite(e[1])) continue;
      out[id] = [e[0] as number, e[1] as number, e[2] === 1 ? 1 : 0];
    }
    return out;
  } catch {
    return {};
  }
}

/**
 * 今の座標を保存用に変換する。表示中でない人（絞り込みで隠れている人）の保存済み座標は残し、
 * もういない人（keepIds に無い id）は消す。
 */
export function mergeLayout(
  prev: SavedLayout,
  nodes: { id: string; x?: number; y?: number; fx?: number | null; fy?: number | null }[],
  keepIds: Set<string>
): SavedLayout {
  const out: SavedLayout = {};
  for (const [id, e] of Object.entries(prev)) if (keepIds.has(id)) out[id] = e;
  for (const n of nodes) {
    if (!keepIds.has(n.id) || !Number.isFinite(n.x) || !Number.isFinite(n.y)) continue;
    const pinned = n.fx != null && n.fy != null;
    out[n.id] = [Math.round(n.x! * 10) / 10, Math.round(n.y! * 10) / 10, pinned ? 1 : 0];
  }
  return out;
}

/** ノードの半径（つながりの多い人ほど大きい。自分は固定で大きめ）。 */
export function nodeRadius(n: Pick<GraphNode, "isSelf" | "degree">): number {
  return n.isSelf ? 9 : 3.2 + Math.sqrt(n.degree) * 1.5;
}

/** ツールチップ（HTMLとして描画される）に名前を入れる前のエスケープ。 */
export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string);
}

/** ブラウザで WebGL が使えるか（3D表示の可否）。 */
export function webglAvailable(): boolean {
  if (typeof document === "undefined") return false;
  try {
    const c = document.createElement("canvas");
    const gl = c.getContext("webgl2") ?? c.getContext("webgl");
    // 判定用に作ったコンテキストはすぐ手放す（ブラウザの同時コンテキスト数に上限がある）
    gl?.getExtension("WEBGL_lose_context")?.loseContext();
    return !!gl;
  } catch {
    return false;
  }
}

/** 日付を精度に合わせて表示する（day: 2024/05/03, month: 2024年5月, year: 2024年）。 */
export function formatMeetingDate(date: string, precision: DatePrecision): string {
  const [y, m, d] = date.split("-");
  if (precision === "year") return `${y}年`;
  if (precision === "month") return `${y}年${Number(m)}月`;
  return `${y}/${m}/${d}`;
}

/** 今日（端末のローカル日付）を YYYY-MM-DD で。toISOString() はUTCなので日本の朝に前日になる。 */
export function localToday(now: Date = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`;
}

/** 頻度の表示（例: 「最後に会ったのは 2025/11/03（402日前）・直近12か月 0回・全 3回」の各部品）。 */
export function describeFrequency(stats: RelationshipStats | null, today: string): { last: string; ago: string | null; recent: string } {
  if (!stats || !stats.last_met || !stats.last_met_precision) {
    return { last: "記録なし", ago: null, recent: `直近12か月 0回` };
  }
  let ago: string | null = null;
  if (stats.last_met_precision === "day") {
    const days = Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${stats.last_met}T00:00:00Z`)) / 86_400_000);
    ago = days <= 0 ? "今日" : `${days}日前`;
  }
  return {
    last: formatMeetingDate(stats.last_met, stats.last_met_precision),
    ago,
    recent: `直近12か月 ${stats.meetings_12m}回・全${stats.meetings_total}回`,
  };
}

/**
 * 人の「知り合った経緯」の表示: 遥希との関係の how_met を優先し、無ければ people.how_met。
 * （DB側の network_how_met() と同じ規則）
 */
export function effectiveHowMet(person: NetworkPerson, connections: PersonConnection[]): string | null {
  if (!person.is_self) {
    const withSelf = connections.find((c) => c.other.is_self);
    const v = withSelf?.relationship.how_met?.trim();
    if (v) return v;
  }
  return person.how_met;
}

/** 新しい順。同じ日付なら精度の細かい方を先に。 */
export function sortMeetingsDesc(meetings: NetworkMeeting[]): NetworkMeeting[] {
  const rank: Record<DatePrecision, number> = { day: 0, month: 1, year: 2 };
  return [...meetings].sort((a, b) => b.date.localeCompare(a.date) || rank[a.date_precision] - rank[b.date_precision]);
}

// ---------------------------------------------------------------------------
// 関係・会った記録の抽出規則
// ---------------------------------------------------------------------------

/** その人の繋がりを親密度の高い順（不明は最後）→ 名前順で。 */
export function sortConnections(conns: PersonConnection[]): PersonConnection[] {
  return [...conns].sort((x, y) => {
    const ix = x.relationship.intimacy ?? 0;
    const iy = y.relationship.intimacy ?? 0;
    return iy - ix || x.other.name.localeCompare(y.other.name, "ja");
  });
}

/**
 * 人をクリックしたときのタイムライン:
 *   遥希本人 → 遥希が居合わせた（self_attended）記録すべて
 *   それ以外 → その人が参加者に入っている記録すべて（他人同士の記録も含む）
 */
export function meetingsForPerson(meetings: NetworkMeeting[], personId: string, selfId: string | null): NetworkMeeting[] {
  const list = personId === selfId ? meetings.filter((m) => m.self_attended) : meetings.filter((m) => m.participant_ids.includes(personId));
  return sortMeetingsDesc(list);
}

/**
 * 線をクリックしたときの「2人が一緒に出てくる記録」:
 *   片方が遥希 → もう片方が参加していて、かつ遥希が居合わせた（self_attended=true）記録
 *   それ以外 → 2人とも参加者に入っている記録（遥希の在不在は問わない）
 */
export function meetingsForPair(meetings: NetworkMeeting[], aId: string, bId: string, selfId: string | null): NetworkMeeting[] {
  let list: NetworkMeeting[];
  if (selfId && (aId === selfId || bId === selfId)) {
    const other = aId === selfId ? bId : aId;
    list = meetings.filter((m) => m.self_attended && m.participant_ids.includes(other));
  } else {
    list = meetings.filter((m) => m.participant_ids.includes(aId) && m.participant_ids.includes(bId));
  }
  return sortMeetingsDesc(list);
}

// ---------------------------------------------------------------------------
// グラフの表示範囲（フィルタ・フォーカス）
// ---------------------------------------------------------------------------

export interface GraphFilter {
  /** 表示するグループ。null なら全グループ。 */
  groups: Set<string> | null;
  hideSelf: boolean;
  /** フォーカスの起点。null なら全体表示。 */
  focusId: string | null;
  /** 起点から何ホップ以内か（focusId があるときのみ有効）。 */
  hops: number;
}

/** 起点から maxHops 以内のノードと距離（起点=0）。辺は無向。 */
export function nodesWithinHops(startId: string, edges: { a: string; b: string }[], maxHops: number): Map<string, number> {
  const adj = new Map<string, string[]>();
  for (const e of edges) {
    (adj.get(e.a) ?? adj.set(e.a, []).get(e.a)!).push(e.b);
    (adj.get(e.b) ?? adj.set(e.b, []).get(e.b)!).push(e.a);
  }
  const dist = new Map<string, number>([[startId, 0]]);
  let frontier = [startId];
  for (let d = 1; d <= maxHops && frontier.length > 0; d++) {
    const next: string[] = [];
    for (const id of frontier) {
      for (const nb of adj.get(id) ?? []) {
        if (!dist.has(nb)) {
          dist.set(nb, d);
          next.push(nb);
        }
      }
    }
    frontier = next;
  }
  return dist;
}

/**
 * フィルタを適用して表示するノードidと関係を返す。
 * 適用順: グループ・自分を隠す → （フォーカス時）残ったグラフの上で起点からNホップ以内。
 * 自分ノードはグループ絞り込みの対象外（hideSelf でだけ消える）。
 */
export function filterGraph(
  people: NetworkPerson[],
  relationships: NetworkRelationship[],
  f: GraphFilter
): { nodeIds: Set<string>; relationships: NetworkRelationship[] } {
  const nodeIds = new Set<string>();
  for (const p of people) {
    if (p.is_self) {
      if (!f.hideSelf) nodeIds.add(p.id);
      continue;
    }
    if (f.groups && !f.groups.has(p.group_name)) continue;
    nodeIds.add(p.id);
  }
  let rels = relationships.filter((r) => nodeIds.has(r.person_a_id) && nodeIds.has(r.person_b_id));

  if (f.focusId && nodeIds.has(f.focusId)) {
    const within = nodesWithinHops(
      f.focusId,
      rels.map((r) => ({ a: r.person_a_id, b: r.person_b_id })),
      Math.max(0, f.hops)
    );
    for (const id of [...nodeIds]) if (!within.has(id)) nodeIds.delete(id);
    rels = rels.filter((r) => nodeIds.has(r.person_a_id) && nodeIds.has(r.person_b_id));
  }
  return { nodeIds, relationships: rels };
}

/** ノードの大きさ用: 各人の関係数。 */
export function degreeMap(relationships: NetworkRelationship[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const r of relationships) {
    m.set(r.person_a_id, (m.get(r.person_a_id) ?? 0) + 1);
    m.set(r.person_b_id, (m.get(r.person_b_id) ?? 0) + 1);
  }
  return m;
}
