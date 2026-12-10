"use client";

import {
  describeFrequency,
  effectiveHowMet,
  formatMeetingDate,
  groupColor,
  localToday,
  type NetworkMeeting,
  type PersonDetailResponse,
  type RelationshipDetailResponse,
} from "@/lib/networkGraph";
import { Dot } from "./NetworkForms";

export function IntimacyDots({ value }: { value: number | null }) {
  if (value == null) return <span className="net-muted">親密度 不明</span>;
  return (
    <span title={`親密度 ${value}`} style={{ color: "#F5A524", letterSpacing: 1 }}>
      {"●".repeat(value)}
      <span style={{ color: "rgba(255,255,255,0.18)" }}>{"●".repeat(5 - value)}</span>
    </span>
  );
}

function Field({ label, value }: { label: string; value: string | null | undefined }) {
  if (!value) return null;
  return (
    <div style={{ marginTop: 8 }}>
      <div className="net-label">{label}</div>
      <div style={{ whiteSpace: "pre-wrap", fontSize: 13.5 }}>{value}</div>
    </div>
  );
}

function Timeline({
  meetings,
  names,
  selfId,
  hideIds = [],
  onEdit,
}: {
  meetings: NetworkMeeting[];
  names: Record<string, string>;
  selfId: string | null;
  /** 参加者表示から省く人（パネルの見出しに出ている人） */
  hideIds?: string[];
  onEdit: (m: NetworkMeeting) => void;
}) {
  if (meetings.length === 0) return <div className="net-muted" style={{ fontSize: 13 }}>記録はまだありません</div>;
  return (
    <ol className="net-timeline">
      {meetings.map((m) => {
        const others = m.participant_ids.filter((id) => !hideIds.includes(id) && id !== selfId).map((id) => names[id] ?? "?");
        return (
          <li key={m.id}>
            <div style={{ display: "flex", gap: 8, alignItems: "baseline" }}>
              <span className="net-date">{formatMeetingDate(m.date, m.date_precision)}</span>
              <span style={{ fontWeight: 600 }}>{m.title}</span>
              <button className="net-link" style={{ marginLeft: "auto" }} onClick={() => onEdit(m)}>
                編集
              </button>
            </div>
            <div className="net-muted" style={{ fontSize: 12.5 }}>
              {m.place && <>📍{m.place}　</>}
              {others.length > 0 && <>with {others.join("、")}</>}
              {!m.self_attended && <>　（遥希はいなかった）</>}
            </div>
            {m.episode && <div style={{ whiteSpace: "pre-wrap", fontSize: 13.5, marginTop: 4 }}>{m.episode}</div>}
          </li>
        );
      })}
    </ol>
  );
}

export function PersonPanel({
  detail,
  selfId,
  onSelectPerson,
  onSelectRelationship,
  onEdit,
  onAddRelationship,
  onAddMeeting,
  onEditMeeting,
  onFocus,
}: {
  detail: PersonDetailResponse;
  selfId: string | null;
  onSelectPerson: (id: string) => void;
  onSelectRelationship: (id: string) => void;
  onEdit: () => void;
  onAddRelationship: () => void;
  onAddMeeting: () => void;
  onEditMeeting: (m: NetworkMeeting) => void;
  onFocus: () => void;
}) {
  const p = detail.person;
  return (
    <div>
      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
        <Dot color={groupColor(p.group_name)} size={12} />
        <div style={{ fontSize: 18, fontWeight: 700 }}>{p.name}</div>
        {p.nickname && <div className="net-muted">「{p.nickname}」</div>}
      </div>
      {p.name_kana && <div className="net-muted" style={{ fontSize: 12.5 }}>{p.name_kana}</div>}
      <div className="mf-chips" style={{ marginTop: 8 }}>
        <span className="net-tag" style={{ borderColor: groupColor(p.group_name), color: groupColor(p.group_name) }}>
          {p.group_name}
        </span>
        {p.tags.map((t) => (
          <span key={t} className="net-tag">
            {t}
          </span>
        ))}
      </div>
      <Field label="知り合った経緯" value={effectiveHowMet(p, detail.connections)} />
      <Field label="メモ" value={p.notes} />
      <Field label="別表記" value={p.aliases.join("、")} />
      <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 12 }}>
        <button className="mf-btn ghost net-sm" onClick={onEdit}>
          編集
        </button>
        <button className="mf-btn ghost net-sm" onClick={onAddRelationship}>
          ＋関係
        </button>
        <button className="mf-btn ghost net-sm" onClick={onAddMeeting}>
          ＋会った記録
        </button>
        <button className="mf-btn ghost net-sm" onClick={onFocus}>
          ここを起点にフォーカス
        </button>
      </div>

      <div className="net-h">繋がっている人（{detail.connections.length}）</div>
      {detail.connections.length === 0 && <div className="net-muted" style={{ fontSize: 13 }}>まだいません</div>}
      <ul className="net-list">
        {detail.connections.map((c) => (
          <li key={c.relationship.id}>
            <button className="net-link" onClick={() => onSelectPerson(c.other.id)} style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <Dot color={groupColor(c.other.group_name)} /> {c.other.name}
            </button>
            <button className="net-link net-muted" onClick={() => onSelectRelationship(c.relationship.id)} style={{ fontSize: 12.5 }}>
              {c.relationship.type}
            </button>
            <span style={{ marginLeft: "auto" }}>
              <IntimacyDots value={c.relationship.intimacy} />
            </span>
          </li>
        ))}
      </ul>

      <div className="net-h">{p.is_self ? "遥希が居合わせた記録" : "会った記録"}（{detail.meetings.length}）</div>
      <Timeline meetings={detail.meetings} names={detail.names} selfId={selfId} hideIds={[p.id]} onEdit={onEditMeeting} />
    </div>
  );
}

/** 会う頻度（会った記録から自動計算）。 */
function Frequency({ detail }: { detail: RelationshipDetailResponse }) {
  const f = describeFrequency(detail.stats, localToday());
  const involvesSelf = detail.a.is_self || detail.b.is_self;
  return (
    <div style={{ marginTop: 8 }}>
      <div className="net-label">会う頻度（{involvesSelf ? "遥希がいた記録" : "2人とも参加した記録"}から計算）</div>
      <div style={{ fontSize: 13.5 }}>
        最後に会った: <span className="net-date">{f.last}</span>
        {f.ago && <span className="net-muted">（{f.ago}）</span>}
        <span className="net-muted">　{f.recent}</span>
      </div>
    </div>
  );
}

/** 親密度の推移（古い順）。 */
function IntimacyHistory({ history }: { history: RelationshipDetailResponse["history"] }) {
  if (history.length === 0) return <div className="net-muted" style={{ fontSize: 13 }}>まだありません（親密度を設定・変更すると残ります）</div>;
  return (
    <ol className="net-timeline">
      {history.map((h) => (
        <li key={h.id}>
          <div style={{ display: "flex", gap: 10, alignItems: "baseline", flexWrap: "wrap" }}>
            <span className="net-date">{formatMeetingDate(h.as_of, h.as_of_precision)}</span>
            <IntimacyDots value={h.intimacy} />
            {h.note && <span className="net-muted" style={{ fontSize: 12.5 }}>{h.note}</span>}
          </div>
        </li>
      ))}
    </ol>
  );
}

export function RelationshipPanel({
  detail,
  selfId,
  onSelectPerson,
  onEdit,
  onAddMeeting,
  onEditMeeting,
}: {
  detail: RelationshipDetailResponse;
  selfId: string | null;
  onSelectPerson: (id: string) => void;
  onEdit: () => void;
  onAddMeeting: () => void;
  onEditMeeting: (m: NetworkMeeting) => void;
}) {
  const { relationship: r, a, b } = detail;
  const involvesSelf = a.is_self || b.is_self;
  return (
    <div>
      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", fontSize: 17, fontWeight: 700 }}>
        <button className="net-link" onClick={() => onSelectPerson(a.id)} style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <Dot color={groupColor(a.group_name)} /> {a.name}
        </button>
        <span className="net-muted">―</span>
        <button className="net-link" onClick={() => onSelectPerson(b.id)} style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <Dot color={groupColor(b.group_name)} /> {b.name}
        </button>
      </div>
      <div style={{ display: "flex", gap: 12, alignItems: "center", marginTop: 6 }}>
        <span className="net-tag">{r.type}</span>
        <IntimacyDots value={r.intimacy} />
        {detail.stats?.stale && <span className="net-tag net-stale">1年以上会っていない</span>}
      </div>
      {(r.first_met || r.how_met) && (
        <div style={{ marginTop: 8 }}>
          <div className="net-label">知り合った</div>
          <div style={{ fontSize: 13.5, whiteSpace: "pre-wrap" }}>
            {r.first_met && r.first_met_precision && <span className="net-date">{formatMeetingDate(r.first_met, r.first_met_precision)}　</span>}
            {r.how_met}
          </div>
        </div>
      )}
      <Frequency detail={detail} />
      <Field label="メモ" value={r.notes} />
      <div style={{ display: "flex", gap: 6, marginTop: 12 }}>
        <button className="mf-btn ghost net-sm" onClick={onEdit}>
          編集
        </button>
        <button className="mf-btn ghost net-sm" onClick={onAddMeeting}>
          ＋2人の記録
        </button>
      </div>
      <div className="net-h">親密度の推移</div>
      <IntimacyHistory history={detail.history} />
      <div className="net-h">
        {involvesSelf ? "遥希と会った記録" : "2人が一緒に出てくる記録"}（{detail.meetings.length}）
      </div>
      <Timeline meetings={detail.meetings} names={detail.names} selfId={selfId} hideIds={[a.id, b.id]} onEdit={onEditMeeting} />
    </div>
  );
}
