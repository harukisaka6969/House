"use client";

import { useMemo, useState } from "react";
import { apiDelete, apiPost, apiPut } from "@/lib/apiClient";
import {
  KNOWN_GROUPS,
  groupColor,
  localToday,
  personMatches,
  type DatePrecision,
  type NetworkMeeting,
  type NetworkPerson,
  type NetworkRelationship,
} from "@/lib/networkGraph";

export const RELATIONSHIP_TYPES = ["夫婦", "親子", "兄弟姉妹", "親戚", "親友", "友人", "同級生", "先輩", "後輩", "同僚", "上司", "部下", "恋人", "知人"];

/** 親密度は「主観的な近さ」だけ。会う頻度は会った記録から自動で計算する。 */
export const INTIMACY_LABELS: Record<number, string> = {
  5: "5 家族・親友",
  4: "4 親しい",
  3: "3 普通に友達",
  2: "2 知り合い",
  1: "1 顔見知り",
};

const splitList = (s: string) =>
  s
    .split(/[,、，]/)
    .map((x) => x.trim())
    .filter(Boolean);

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : "保存できませんでした";
}

function FormShell({ title, onCancel, children }: { title: string; onCancel: () => void; children: React.ReactNode }) {
  return (
    <div>
      <div style={{ display: "flex", alignItems: "center", marginBottom: 10 }}>
        <div style={{ fontWeight: 700, fontSize: 15 }}>{title}</div>
        <button className="mf-btn ghost" style={{ marginLeft: "auto", padding: "5px 10px" }} onClick={onCancel}>
          閉じる
        </button>
      </div>
      {children}
    </div>
  );
}

/** 名前・読み・ニックネームで絞り込んで1人選ぶ。 */
export function PersonPicker({
  people,
  value,
  onChange,
  exclude,
  placeholder,
}: {
  people: NetworkPerson[];
  value: string | null;
  onChange: (id: string | null) => void;
  exclude?: Set<string>;
  placeholder?: string;
}) {
  const [q, setQ] = useState("");
  const [open, setOpen] = useState(false);
  const selected = people.find((p) => p.id === value) ?? null;
  const hits = useMemo(
    () => people.filter((p) => !exclude?.has(p.id) && personMatches(p, q)).slice(0, 8),
    [people, q, exclude]
  );
  if (selected) {
    return (
      <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
        <span className="mf-chipbtn on" style={{ cursor: "default" }}>
          <Dot color={groupColor(selected.group_name)} /> {selected.name}
        </span>
        <button className="mf-btn ghost" style={{ padding: "5px 10px" }} onClick={() => onChange(null)}>
          変更
        </button>
      </div>
    );
  }
  return (
    <div style={{ position: "relative" }}>
      <input
        className="mf-input"
        value={q}
        placeholder={placeholder ?? "名前・読み・ニックネームで検索"}
        onChange={(e) => {
          setQ(e.target.value);
          setOpen(true);
        }}
        onFocus={() => setOpen(true)}
        onBlur={() => setTimeout(() => setOpen(false), 150)}
      />
      {open && hits.length > 0 && (
        <div className="net-dropdown">
          {hits.map((p) => (
            <button
              key={p.id}
              className="net-dropitem"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                onChange(p.id);
                setQ("");
                setOpen(false);
              }}
            >
              <Dot color={groupColor(p.group_name)} /> {p.name}
              <span className="net-muted">
                {p.nickname ? ` ${p.nickname}` : ""} ・{p.group_name}
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export function Dot({ color, size = 9 }: { color: string; size?: number }) {
  return <span style={{ display: "inline-block", width: size, height: size, borderRadius: "50%", background: color, flex: "none" }} />;
}

// ---------------------------------------------------------------------------
// 精度つきの日付入力（日まで / 月まで / 年だけ）

function toInputValue(date: string, precision: DatePrecision): string {
  if (precision === "year") return date.slice(0, 4);
  if (precision === "month") return date.slice(0, 7);
  return date;
}

function fromInputValue(v: string, precision: DatePrecision): string | null {
  if (precision === "year") return /^\d{4}$/.test(v) ? `${v}-01-01` : null;
  if (precision === "month") return /^\d{4}-\d{2}$/.test(v) ? `${v}-01` : null;
  return /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null;
}

/** 入力中の文字列と精度。value() で YYYY-MM-DD（不完全なら null）を返す。 */
function useDateWithPrecision(initial: string | null, initialPrecision: DatePrecision | null, fallback: string) {
  const [precision, setPrecision] = useState<DatePrecision>(initialPrecision ?? "day");
  const [input, setInput] = useState(initial ? toInputValue(initial, initialPrecision ?? "day") : fallback);
  const changePrecision = (p: DatePrecision) => {
    const iso = fromInputValue(input, precision) ?? (fallback ? fromInputValue(fallback, "day") : null);
    setPrecision(p);
    setInput(iso ? toInputValue(iso, p) : "");
  };
  return { precision, input, setInput, changePrecision, value: () => fromInputValue(input, precision) };
}

function DateWithPrecisionInput({ state }: { state: ReturnType<typeof useDateWithPrecision> }) {
  return (
    <div style={{ display: "flex", gap: 8 }}>
      <select className="mf-input" style={{ width: 110 }} value={state.precision} onChange={(e) => state.changePrecision(e.target.value as DatePrecision)}>
        <option value="day">日まで</option>
        <option value="month">月まで</option>
        <option value="year">年だけ</option>
      </select>
      {state.precision === "year" ? (
        <input className="mf-input" inputMode="numeric" value={state.input} onChange={(e) => state.setInput(e.target.value)} placeholder="2019" />
      ) : (
        <input className="mf-input" type={state.precision === "month" ? "month" : "date"} value={state.input} onChange={(e) => state.setInput(e.target.value)} />
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------

export function PersonForm({
  editing,
  groups,
  onSaved,
  onDeleted,
  onCancel,
}: {
  editing: NetworkPerson | null;
  groups: string[];
  onSaved: (id: string) => void;
  onDeleted: () => void;
  onCancel: () => void;
}) {
  const [name, setName] = useState(editing?.name ?? "");
  const [kana, setKana] = useState(editing?.name_kana ?? "");
  const [nickname, setNickname] = useState(editing?.nickname ?? "");
  const [group, setGroup] = useState(editing?.group_name ?? "");
  const [tags, setTags] = useState((editing?.tags ?? []).join(", "));
  const [aliases, setAliases] = useState((editing?.aliases ?? []).join(", "));
  const [howMet, setHowMet] = useState(editing?.how_met ?? "");
  const [notes, setNotes] = useState(editing?.notes ?? "");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");
  const groupOptions = [...new Set([...KNOWN_GROUPS, ...groups.filter((g) => g !== "自分")])];

  const save = async () => {
    if (!name.trim() || (!group.trim() && !editing?.is_self)) {
      setMsg("名前とグループは必須です");
      return;
    }
    setBusy(true);
    setMsg("");
    const body = {
      name,
      name_kana: kana,
      nickname,
      group_name: editing?.is_self ? editing.group_name : group,
      tags: splitList(tags),
      aliases: splitList(aliases),
      how_met: howMet,
      notes,
    };
    try {
      const r = editing
        ? await apiPut<{ person: NetworkPerson }>(`/api/network/people/${editing.id}`, body)
        : await apiPost<{ person: NetworkPerson }>("/api/network/people", body);
      onSaved(r.person.id);
    } catch (e) {
      setMsg(errMsg(e));
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!editing || !confirm(`${editing.name} を削除します。関係と会った記録の参加情報も消えます。`)) return;
    setBusy(true);
    try {
      await apiDelete(`/api/network/people/${editing.id}`);
      onDeleted();
    } catch (e) {
      setMsg(errMsg(e));
      setBusy(false);
    }
  };

  return (
    <FormShell title={editing ? "人を編集" : "人を追加"} onCancel={onCancel}>
      <label className="mf-fieldlabel required">名前</label>
      <input className="mf-input" value={name} onChange={(e) => setName(e.target.value)} placeholder="例: 田中 太郎" />
      <label className="mf-fieldlabel">読み（かな）</label>
      <input className="mf-input" value={kana} onChange={(e) => setKana(e.target.value)} placeholder="たなか たろう" />
      <label className="mf-fieldlabel">ニックネーム</label>
      <input className="mf-input" value={nickname} onChange={(e) => setNickname(e.target.value)} />
      {!editing?.is_self && (
        <>
          <label className="mf-fieldlabel required">グループ（色分け）</label>
          <input className="mf-input" list="net-groups" value={group} onChange={(e) => setGroup(e.target.value)} placeholder="家族 / 慶應 / 仕事 …" />
          <datalist id="net-groups">
            {groupOptions.map((g) => (
              <option key={g} value={g} />
            ))}
          </datalist>
        </>
      )}
      <label className="mf-fieldlabel">ほかの所属（カンマ区切り）</label>
      <input className="mf-input" value={tags} onChange={(e) => setTags(e.target.value)} placeholder="例: 仕事, 慶應" />
      <label className="mf-fieldlabel">別表記（英語名・旧姓など、カンマ区切り）</label>
      <input className="mf-input" value={aliases} onChange={(e) => setAliases(e.target.value)} />
      <label className="mf-fieldlabel">知り合った経緯</label>
      <textarea className="mf-input" rows={2} value={howMet} onChange={(e) => setHowMet(e.target.value)} />
      <label className="mf-fieldlabel">メモ</label>
      <textarea className="mf-input" rows={3} value={notes} onChange={(e) => setNotes(e.target.value)} />
      {msg && <div className="net-error">{msg}</div>}
      <div style={{ display: "flex", gap: 8, marginTop: 14 }}>
        <button className="mf-btn primary" disabled={busy} onClick={save}>
          保存
        </button>
        {editing && !editing.is_self && (
          <button className="mf-btn danger" disabled={busy} onClick={remove} style={{ marginLeft: "auto" }}>
            削除
          </button>
        )}
      </div>
    </FormShell>
  );
}

// ---------------------------------------------------------------------------

export function RelationshipForm({
  people,
  editing,
  presetA,
  onSaved,
  onDeleted,
  onCancel,
}: {
  people: NetworkPerson[];
  editing: NetworkRelationship | null;
  presetA: string | null;
  onSaved: (id: string) => void;
  onDeleted: () => void;
  onCancel: () => void;
}) {
  const [a, setA] = useState<string | null>(editing?.person_a_id ?? presetA);
  const [b, setB] = useState<string | null>(editing?.person_b_id ?? null);
  const [type, setType] = useState(editing?.type ?? "");
  const [intimacy, setIntimacy] = useState<string>(editing?.intimacy != null ? String(editing.intimacy) : "");
  const [notes, setNotes] = useState(editing?.notes ?? "");
  const [howMet, setHowMet] = useState(editing?.how_met ?? "");
  const firstMet = useDateWithPrecision(editing?.first_met ?? null, editing?.first_met_precision ?? null, "");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");
  const nameOf = (id: string | null) => people.find((p) => p.id === id)?.name ?? "";

  const save = async () => {
    if (!a || !b || !type.trim()) {
      setMsg("2人と関係の種類は必須です");
      return;
    }
    const firstMetValue = firstMet.value();
    if (firstMet.input.trim() && !firstMetValue) {
      setMsg("知り合った時期の形式が正しくありません（空にすると「不明」）");
      return;
    }
    setBusy(true);
    setMsg("");
    const fields = {
      type,
      intimacy: intimacy ? Number(intimacy) : null,
      notes,
      first_met: firstMetValue,
      first_met_precision: firstMetValue ? firstMet.precision : null,
      how_met: howMet,
    };
    try {
      const r = editing
        ? await apiPut<{ relationship: NetworkRelationship }>(`/api/network/relationships/${editing.id}`, fields)
        : await apiPost<{ relationship: NetworkRelationship }>("/api/network/relationships", { person_a_id: a, person_b_id: b, ...fields });
      onSaved(r.relationship.id);
    } catch (e) {
      setMsg(errMsg(e));
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!editing || !confirm(`${nameOf(a)} と ${nameOf(b)} の関係を削除します。`)) return;
    setBusy(true);
    try {
      await apiDelete(`/api/network/relationships/${editing.id}`);
      onDeleted();
    } catch (e) {
      setMsg(errMsg(e));
      setBusy(false);
    }
  };

  return (
    <FormShell title={editing ? "関係を編集" : "関係を追加"} onCancel={onCancel}>
      {editing ? (
        <div style={{ fontSize: 15, fontWeight: 600 }}>
          {nameOf(a)} ― {nameOf(b)}
        </div>
      ) : (
        <>
          <label className="mf-fieldlabel required">1人目</label>
          <PersonPicker people={people} value={a} onChange={setA} exclude={b ? new Set([b]) : undefined} />
          <label className="mf-fieldlabel required">2人目</label>
          <PersonPicker people={people} value={b} onChange={setB} exclude={a ? new Set([a]) : undefined} />
        </>
      )}
      <label className="mf-fieldlabel required">関係の種類</label>
      <input className="mf-input" list="net-reltypes" value={type} onChange={(e) => setType(e.target.value)} placeholder="友人 / 同僚 / 親子 …" />
      <datalist id="net-reltypes">
        {RELATIONSHIP_TYPES.map((t) => (
          <option key={t} value={t} />
        ))}
      </datalist>
      <label className="mf-fieldlabel">親密度</label>
      <select className="mf-input" value={intimacy} onChange={(e) => setIntimacy(e.target.value)}>
        <option value="">不明</option>
        {[5, 4, 3, 2, 1].map((i) => (
          <option key={i} value={i}>
            {INTIMACY_LABELS[i]}
          </option>
        ))}
      </select>
      <div className="net-muted" style={{ fontSize: 12, marginTop: 4 }}>
        主観的な近さ。会う頻度は会った記録から自動で出ます。変更すると推移（今日付け）に残ります
      </div>
      <label className="mf-fieldlabel">知り合った時期（空なら不明）</label>
      <DateWithPrecisionInput state={firstMet} />
      <label className="mf-fieldlabel">知り合った経緯</label>
      <textarea className="mf-input" rows={2} value={howMet} onChange={(e) => setHowMet(e.target.value)} placeholder="例: ボルダリングジムで隣の壁を登っていた" />
      <label className="mf-fieldlabel">メモ</label>
      <textarea className="mf-input" rows={3} value={notes} onChange={(e) => setNotes(e.target.value)} />
      {msg && <div className="net-error">{msg}</div>}
      <div style={{ display: "flex", gap: 8, marginTop: 14 }}>
        <button className="mf-btn primary" disabled={busy} onClick={save}>
          保存
        </button>
        {editing && (
          <button className="mf-btn danger" disabled={busy} onClick={remove} style={{ marginLeft: "auto" }}>
            削除
          </button>
        )}
      </div>
    </FormShell>
  );
}

// ---------------------------------------------------------------------------

export function MeetingForm({
  people,
  selfId,
  editing,
  presetParticipantIds,
  onSaved,
  onDeleted,
  onCancel,
}: {
  people: NetworkPerson[];
  selfId: string | null;
  editing: NetworkMeeting | null;
  presetParticipantIds: string[];
  onSaved: () => void;
  onDeleted: () => void;
  onCancel: () => void;
}) {
  const date = useDateWithPrecision(editing?.date ?? null, editing?.date_precision ?? null, localToday());
  const [title, setTitle] = useState(editing?.title ?? "");
  const [place, setPlace] = useState(editing?.place ?? "");
  const [episode, setEpisode] = useState(editing?.episode ?? "");
  const [selfAttended, setSelfAttended] = useState(editing?.self_attended ?? true);
  const [participants, setParticipants] = useState<string[]>(
    (editing?.participant_ids ?? presetParticipantIds).filter((id) => id !== selfId)
  );
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");
  const others = useMemo(() => people.filter((p) => !p.is_self), [people]);

  const save = async () => {
    const dateValue = date.value();
    if (!dateValue || !title.trim() || participants.length === 0) {
      setMsg("日付・タイトル・参加者（遥希以外に1人以上）は必須です");
      return;
    }
    setBusy(true);
    setMsg("");
    const body = { date: dateValue, date_precision: date.precision, title, place, episode, self_attended: selfAttended, participant_ids: participants };
    try {
      if (editing) await apiPut(`/api/network/meetings/${editing.id}`, body);
      else await apiPost("/api/network/meetings", body);
      onSaved();
    } catch (e) {
      setMsg(errMsg(e));
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!editing || !confirm(`「${editing.title}」の記録を削除します。`)) return;
    setBusy(true);
    try {
      await apiDelete(`/api/network/meetings/${editing.id}`);
      onDeleted();
    } catch (e) {
      setMsg(errMsg(e));
      setBusy(false);
    }
  };

  return (
    <FormShell title={editing ? "会った記録を編集" : "会った記録を追加"} onCancel={onCancel}>
      <label className="mf-fieldlabel required">日付</label>
      <DateWithPrecisionInput state={date} />
      <label className="mf-fieldlabel required">タイトル</label>
      <input className="mf-input" value={title} onChange={(e) => setTitle(e.target.value)} placeholder="例: 渋谷で飲み" />
      <label className="mf-fieldlabel">場所</label>
      <input className="mf-input" value={place} onChange={(e) => setPlace(e.target.value)} />
      <label className="mf-fieldlabel required">参加者（遥希以外）</label>
      <div className="mf-chips" style={{ marginBottom: 6 }}>
        {participants.map((id) => {
          const p = people.find((x) => x.id === id);
          return (
            <button key={id} className="mf-chipbtn on" onClick={() => setParticipants(participants.filter((x) => x !== id))} title="外す">
              {p && <Dot color={groupColor(p.group_name)} />} {p?.name ?? "?"} ×
            </button>
          );
        })}
      </div>
      <PersonPicker
        people={others}
        value={null}
        onChange={(id) => id && setParticipants([...new Set([...participants, id])])}
        exclude={new Set(participants)}
        placeholder="参加者を追加"
      />
      <label style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 12, fontSize: 13.5 }}>
        <input type="checkbox" checked={selfAttended} onChange={(e) => setSelfAttended(e.target.checked)} />
        遥希もその場にいた
      </label>
      <label className="mf-fieldlabel">エピソード</label>
      <textarea className="mf-input" rows={5} value={episode} onChange={(e) => setEpisode(e.target.value)} />
      {msg && <div className="net-error">{msg}</div>}
      <div style={{ display: "flex", gap: 8, marginTop: 14 }}>
        <button className="mf-btn primary" disabled={busy} onClick={save}>
          保存
        </button>
        {editing && (
          <button className="mf-btn danger" disabled={busy} onClick={remove} style={{ marginLeft: "auto" }}>
            削除
          </button>
        )}
      </div>
    </FormShell>
  );
}
