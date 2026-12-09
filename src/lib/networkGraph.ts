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

const GROUP_COLORS: Record<string, string> = {
  自分: "#F5A524",
  家族: "#F26D5F",
  アリサ側: "#F49AC1",
  インド: "#7BD389",
  カナダ: "#5FA8F2",
  慶應: "#B38CF2",
  仕事: "#4FD1C5",
  趣味: "#C9D65B",
  その他: "#93A0AE",
};

/** CHAT_SPEC.md / DATA_SPEC.md に載せる推奨グループ（色が固定のもの）。 */
export const KNOWN_GROUPS = Object.keys(GROUP_COLORS).filter((g) => g !== "自分");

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
