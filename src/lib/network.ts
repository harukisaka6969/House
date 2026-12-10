import "server-only";
import { db } from "./db";
import { ApiError } from "./apiAuth";
import {
  meetingsForPair,
  meetingsForPerson,
  sortConnections,
  type DatePrecision,
  type IntimacyHistoryEntry,
  type NetworkGraphResponse,
  type NetworkMeeting,
  type NetworkPerson,
  type NetworkRelationship,
  type PersonDetailResponse,
  type RelationshipDetailResponse,
  type RelationshipStats,
} from "./networkGraph";

/** 人間関係ネットワーク（遥希専用）のDBアクセス。呼び出し側は必ず requireNetworkSession() を通すこと。 */

type PgError = { code?: string; message?: string };

function fail(e: PgError): never {
  if (e.code === "23505") throw new ApiError(409, "同じものが既に登録されています");
  if (e.code === "23514" || e.code === "P0001" || e.code === "22P02" || e.code === "23503") {
    throw new ApiError(400, e.message ?? "入力が不正です");
  }
  throw e;
}

export async function getGraph(): Promise<NetworkGraphResponse> {
  const [peopleRes, relRes, statsRes] = await Promise.all([
    db().from("network_people").select("*").order("name"),
    db().from("network_relationships").select("*"),
    db().rpc("network_relationship_stats"),
  ]);
  if (peopleRes.error) fail(peopleRes.error);
  if (relRes.error) fail(relRes.error);
  if (statsRes.error) fail(statsRes.error);
  const stats = Object.fromEntries(((statsRes.data ?? []) as RelationshipStats[]).map((s) => [s.relationship_id, s]));
  return { people: (peopleRes.data ?? []) as NetworkPerson[], relationships: (relRes.data ?? []) as NetworkRelationship[], stats };
}

async function getPerson(id: string): Promise<NetworkPerson> {
  const { data, error } = await db().from("network_people").select("*").eq("id", id).maybeSingle();
  if (error) fail(error);
  if (!data) throw new ApiError(404, "見つかりません");
  return data as NetworkPerson;
}

async function getSelfId(): Promise<string | null> {
  const { data, error } = await db().from("network_people").select("id").eq("is_self", true).maybeSingle();
  if (error) fail(error);
  return (data as { id: string } | null)?.id ?? null;
}

async function peopleNames(ids: string[]): Promise<Record<string, string>> {
  if (ids.length === 0) return {};
  const { data, error } = await db().from("network_people").select("id, name").in("id", ids);
  if (error) fail(error);
  return Object.fromEntries(((data ?? []) as { id: string; name: string }[]).map((p) => [p.id, p.name]));
}

/** 指定した記録を参加者id付きで読む。 */
async function loadMeetings(filter: { ids?: string[]; selfAttended?: boolean }): Promise<NetworkMeeting[]> {
  let q = db().from("network_meetings").select("id, date, date_precision, place, title, episode, self_attended");
  if (filter.ids) {
    if (filter.ids.length === 0) return [];
    q = q.in("id", filter.ids);
  }
  if (filter.selfAttended) q = q.eq("self_attended", true);
  const { data, error } = await q;
  if (error) fail(error);
  const rows = (data ?? []) as Omit<NetworkMeeting, "participant_ids">[];
  if (rows.length === 0) return [];
  const { data: parts, error: pErr } = await db()
    .from("network_meeting_participants")
    .select("meeting_id, person_id")
    .in("meeting_id", rows.map((r) => r.id));
  if (pErr) fail(pErr);
  const byMeeting = new Map<string, string[]>();
  for (const p of (parts ?? []) as { meeting_id: string; person_id: string }[]) {
    (byMeeting.get(p.meeting_id) ?? byMeeting.set(p.meeting_id, []).get(p.meeting_id)!).push(p.person_id);
  }
  return rows.map((r) => ({ ...r, participant_ids: byMeeting.get(r.id) ?? [] }));
}

async function meetingIdsOf(personId: string): Promise<string[]> {
  const { data, error } = await db().from("network_meeting_participants").select("meeting_id").eq("person_id", personId);
  if (error) fail(error);
  return ((data ?? []) as { meeting_id: string }[]).map((r) => r.meeting_id);
}

function namesFor(meetings: NetworkMeeting[]): string[] {
  return [...new Set(meetings.flatMap((m) => m.participant_ids))];
}

export async function getPersonDetail(id: string): Promise<PersonDetailResponse> {
  const [person, selfId] = await Promise.all([getPerson(id), getSelfId()]);
  const { data: rels, error } = await db().from("network_relationships").select("*").or(`person_a_id.eq.${id},person_b_id.eq.${id}`);
  if (error) fail(error);
  const relRows = (rels ?? []) as NetworkRelationship[];
  const otherIds = relRows.map((r) => (r.person_a_id === id ? r.person_b_id : r.person_a_id));
  let others: NetworkPerson[] = [];
  if (otherIds.length > 0) {
    const res = await db().from("network_people").select("*").in("id", otherIds);
    if (res.error) fail(res.error);
    others = (res.data ?? []) as NetworkPerson[];
  }
  const otherById = new Map(others.map((p) => [p.id, p]));
  const connections = sortConnections(
    relRows
      .map((r) => ({ relationship: r, other: otherById.get(r.person_a_id === id ? r.person_b_id : r.person_a_id)! }))
      .filter((c) => c.other)
  );

  const raw = person.is_self ? await loadMeetings({ selfAttended: true }) : await loadMeetings({ ids: await meetingIdsOf(id) });
  const meetings = meetingsForPerson(raw, id, selfId);
  return { person, connections, meetings, names: await peopleNames(namesFor(meetings)) };
}

export async function getRelationshipDetail(id: string): Promise<RelationshipDetailResponse> {
  const { data, error } = await db().from("network_relationships").select("*").eq("id", id).maybeSingle();
  if (error) fail(error);
  if (!data) throw new ApiError(404, "見つかりません");
  const rel = data as NetworkRelationship;
  const [a, b, selfId] = await Promise.all([getPerson(rel.person_a_id), getPerson(rel.person_b_id), getSelfId()]);
  // 遥希でない方（両方遥希でないならa）の記録だけ読めば、2人の共通記録はその部分集合
  const base = a.is_self ? b.id : a.id;
  const raw = await loadMeetings({ ids: await meetingIdsOf(base) });
  const meetings = meetingsForPair(raw, a.id, b.id, selfId);
  const [statsRes, histRes] = await Promise.all([
    db().rpc("network_relationship_stats").eq("relationship_id", id).maybeSingle(),
    db()
      .from("network_relationship_history")
      .select("id, as_of, as_of_precision, intimacy, note, created_at")
      .eq("relationship_id", id)
      .order("as_of", { ascending: true })
      .order("created_at", { ascending: true }),
  ]);
  if (statsRes.error) fail(statsRes.error);
  if (histRes.error) fail(histRes.error);
  return {
    relationship: rel,
    a,
    b,
    stats: (statsRes.data as RelationshipStats | null) ?? null,
    history: (histRes.data ?? []) as IntimacyHistoryEntry[],
    meetings,
    names: await peopleNames(namesFor(meetings)),
  };
}

// ---------------------------------------------------------------------------
// 書き込み
// ---------------------------------------------------------------------------

export interface PersonInput {
  name: string;
  name_kana?: string | null;
  nickname?: string | null;
  aliases?: string[];
  group_name: string;
  tags?: string[];
  how_met?: string | null;
  notes?: string | null;
}

function cleanPerson(input: PersonInput) {
  const t = (s: string | null | undefined) => (s && s.trim() ? s.trim() : null);
  const list = (xs: string[] | undefined) => [...new Set((xs ?? []).map((x) => x.trim()).filter(Boolean))];
  return {
    name: input.name.trim(),
    name_kana: t(input.name_kana),
    nickname: t(input.nickname),
    aliases: list(input.aliases),
    group_name: input.group_name.trim() || "その他",
    tags: list(input.tags),
    how_met: t(input.how_met),
    notes: t(input.notes),
  };
}

export async function createPerson(input: PersonInput): Promise<NetworkPerson> {
  const { data, error } = await db().from("network_people").insert(cleanPerson(input)).select("*").single();
  if (error) fail(error);
  return data as NetworkPerson;
}

export async function updatePerson(id: string, input: PersonInput): Promise<NetworkPerson> {
  const current = await getPerson(id);
  const row = cleanPerson(input);
  if (current.is_self) row.group_name = current.group_name;
  const { data, error } = await db().from("network_people").update(row).eq("id", id).select("*").single();
  if (error) fail(error);
  return data as NetworkPerson;
}

export async function deletePerson(id: string): Promise<void> {
  const current = await getPerson(id);
  if (current.is_self) throw new ApiError(400, "中心ノード（自分）は削除できません");
  const { error } = await db().from("network_people").delete().eq("id", id);
  if (error) fail(error);
}

export interface RelationshipInput {
  person_a_id: string;
  person_b_id: string;
  type: string;
  intimacy: number | null;
  notes?: string | null;
  first_met?: string | null;
  first_met_precision?: DatePrecision | null;
  how_met?: string | null;
}

/** 関係の可変フィールド。親密度の変更はDBのトリガーが履歴（今日付け）に残す。 */
function relationshipFields(input: Omit<RelationshipInput, "person_a_id" | "person_b_id">) {
  const firstMet = input.first_met || null;
  return {
    type: input.type.trim(),
    intimacy: input.intimacy,
    notes: input.notes?.trim() || null,
    first_met: firstMet,
    first_met_precision: firstMet ? (input.first_met_precision ?? "day") : null,
    how_met: input.how_met?.trim() || null,
  };
}

export async function createRelationship(input: RelationshipInput): Promise<NetworkRelationship> {
  if (input.person_a_id === input.person_b_id) throw new ApiError(400, "同じ人同士の関係は登録できません");
  const { data, error } = await db()
    .from("network_relationships")
    .insert({ person_a_id: input.person_a_id, person_b_id: input.person_b_id, ...relationshipFields(input) })
    .select("*")
    .single();
  if (error) {
    if ((error as PgError).code === "23505") throw new ApiError(409, "この2人の関係は既に登録されています（線をクリックして編集してください）");
    fail(error);
  }
  return data as NetworkRelationship;
}

export async function updateRelationship(id: string, input: Omit<RelationshipInput, "person_a_id" | "person_b_id">): Promise<NetworkRelationship> {
  const { data, error } = await db()
    .from("network_relationships")
    .update(relationshipFields(input))
    .eq("id", id)
    .select("*")
    .maybeSingle();
  if (error) fail(error);
  if (!data) throw new ApiError(404, "見つかりません");
  return data as NetworkRelationship;
}

export async function deleteRelationship(id: string): Promise<void> {
  const { error } = await db().from("network_relationships").delete().eq("id", id);
  if (error) fail(error);
}

export interface MeetingInput {
  date: string;
  date_precision: DatePrecision;
  place?: string | null;
  title: string;
  episode?: string | null;
  self_attended: boolean;
  participant_ids: string[];
}

/** 記録と参加者を1トランザクションで保存する（DB関数 network_save_meeting）。id が null なら新規。 */
export async function saveMeeting(id: string | null, input: MeetingInput): Promise<string> {
  const { data, error } = await db().rpc("network_save_meeting", {
    p_id: id,
    p_date: input.date,
    p_date_precision: input.date_precision,
    p_place: input.place ?? null,
    p_title: input.title,
    p_episode: input.episode ?? null,
    p_self_attended: input.self_attended,
    p_participant_ids: input.participant_ids,
  });
  if (error) fail(error);
  return data as string;
}

export async function deleteMeeting(id: string): Promise<void> {
  const { error } = await db().from("network_meetings").delete().eq("id", id);
  if (error) fail(error);
}
