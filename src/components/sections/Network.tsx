"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import dynamic from "next/dynamic";
import { apiGet } from "@/lib/apiClient";
import {
  LAYOUT_STORAGE_KEY,
  degreeMap,
  filterGraph,
  groupColor,
  mergeLayout,
  orderGroups,
  parseLayout,
  personMatches,
  webglAvailable,
  type GraphLink,
  type GraphNode,
  type NetworkGraphResponse,
  type NetworkMeeting,
  type NetworkPerson,
  type NetworkRelationship,
  type PersonDetailResponse,
  type RelationshipDetailResponse,
} from "@/lib/networkGraph";
import { SectionHead } from "../common";
import { PersonPanel, RelationshipPanel } from "../network/NetworkDetail";
import { Dot, MeetingForm, PersonForm, RelationshipForm } from "../network/NetworkForms";

// Canvas/window を使うのでクライアントだけで読み込む
const NetworkCanvas = dynamic(() => import("../network/NetworkCanvas"), {
  ssr: false,
  loading: () => <div className="net-canvas-loading">グラフを準備中…</div>,
});
// 3D は別チャンク。3D に切り替えたときに初めて three.js ごと読み込む（2D表示中は一切読み込まない）
const NetworkCanvas3D = dynamic(() => import("../network/NetworkCanvas3D"), {
  ssr: false,
  loading: () => <div className="net-canvas-loading">3D表示を準備中…</div>,
});

type Selection = { kind: "person"; id: string } | { kind: "rel"; id: string } | null;
type FormState =
  | { kind: "person"; editing: NetworkPerson | null }
  | { kind: "rel"; editing: NetworkRelationship | null; presetA: string | null }
  | { kind: "meeting"; editing: NetworkMeeting | null; preset: string[] }
  | null;

const HOP_OPTIONS: { value: number | null; label: string }[] = [
  { value: null, label: "全体" },
  { value: 1, label: "1ホップ" },
  { value: 2, label: "2ホップ" },
  { value: 3, label: "3ホップ" },
];

/** 人間関係ネットワーク（遥希専用）。 */
export default function Network() {
  const [data, setData] = useState<NetworkGraphResponse | null>(null);
  const [loadError, setLoadError] = useState("");
  const [query, setQuery] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const [hiddenGroups, setHiddenGroups] = useState<Set<string>>(new Set());
  const [hideSelf, setHideSelf] = useState(false);
  const [view, setView] = useState<"2d" | "3d">("2d");
  const [viewError, setViewError] = useState("");
  const [hops, setHops] = useState<number | null>(null);
  const [focusId, setFocusId] = useState<string | null>(null);
  const [selection, setSelection] = useState<Selection>(null);
  const [personDetail, setPersonDetail] = useState<PersonDetailResponse | null>(null);
  const [relDetail, setRelDetail] = useState<RelationshipDetailResponse | null>(null);
  const [form, setForm] = useState<FormState>(null);
  const [centerOn, setCenterOn] = useState<{ id: string; seq: number } | null>(null);
  const [size, setSize] = useState({ width: 600, height: 560 });
  const wrapRef = useRef<HTMLDivElement>(null);
  // force-graph が書き込む位置(x/y)を保つため、ノードオブジェクトを id ごとに使い回す（再描画を起こさない可変キャッシュ）
  const [nodeCache] = useState(() => new Map<string, GraphNode>());
  // 前回収束したときの配置（localStorage）。中身は id と座標だけ
  const [savedLayout] = useState(() => (typeof window === "undefined" ? {} : parseLayout(window.localStorage.getItem(LAYOUT_STORAGE_KEY))));
  const [relayoutSeq, setRelayoutSeq] = useState(0);

  const loadGraph = useCallback(() => {
    apiGet<NetworkGraphResponse>("/api/network/graph")
      .then((d) => {
        setData(d);
        setLoadError("");
      })
      .catch((e) => setLoadError(e instanceof Error ? e.message : "読み込めませんでした"));
  }, []);
  useEffect(loadGraph, [loadGraph]);

  // グラフ領域の大きさ
  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const update = () => {
      const width = el.clientWidth;
      const height = Math.round(Math.min(760, Math.max(420, window.innerHeight * 0.7)));
      setSize((s) => (s.width === width && s.height === height ? s : { width, height }));
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    window.addEventListener("resize", update);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", update);
    };
  }, [data]);

  // 詳細の読み込み
  // 古い選択の詳細が残っていても、表示側で選択中のidと一致するときだけ使う
  const loadDetail = useCallback((sel: Selection) => {
    if (!sel) return;
    if (sel.kind === "person") {
      apiGet<PersonDetailResponse>(`/api/network/people/${sel.id}`).then(setPersonDetail).catch(() => setSelection(null));
    } else {
      apiGet<RelationshipDetailResponse>(`/api/network/relationships/${sel.id}`).then(setRelDetail).catch(() => setSelection(null));
    }
  }, []);
  useEffect(() => loadDetail(selection), [selection, loadDetail]);

  const people = useMemo(() => data?.people ?? [], [data]);
  const selfId = useMemo(() => people.find((p) => p.is_self)?.id ?? null, [people]);
  const groups = useMemo(() => {
    const counts = new Map<string, number>();
    for (const p of people) if (!p.is_self) counts.set(p.group_name, (counts.get(p.group_name) ?? 0) + 1);
    return orderGroups(counts.keys()).map((g) => [g, counts.get(g)!] as [string, number]);
  }, [people]);

  const effectiveFocus = hops == null ? null : focusId ?? selfId;

  const { nodes, links } = useMemo(() => {
    if (!data) return { nodes: [] as GraphNode[], links: [] as GraphLink[] };
    const allGroups = new Set(groups.map(([g]) => g));
    for (const g of hiddenGroups) allGroups.delete(g);
    const filtered = filterGraph(data.people, data.relationships, {
      groups: hiddenGroups.size > 0 ? allGroups : null,
      hideSelf,
      focusId: effectiveFocus,
      hops: hops ?? 0,
    });
    const deg = degreeMap(data.relationships);
    const cache = nodeCache;
    const nodes: GraphNode[] = [];
    for (const p of data.people) {
      if (!filtered.nodeIds.has(p.id)) continue;
      // 同じオブジェクトを使い回して、絞り込みを変えてもノードの位置が飛ばないようにする
      let n = cache.get(p.id);
      if (!n) {
        n = { id: p.id, name: p.name, group: p.group_name, isSelf: p.is_self, degree: 0 };
        // 前回の配置から始める（固定していた人は固定のまま）
        const saved = savedLayout[p.id];
        if (saved) {
          const sn = n as GraphNode & { x?: number; y?: number; fx?: number; fy?: number };
          sn.x = saved[0];
          sn.y = saved[1];
          if (saved[2] === 1) {
            sn.fx = saved[0];
            sn.fy = saved[1];
          }
        }
      }
      n.name = p.name;
      n.group = p.group_name;
      n.isSelf = p.is_self;
      n.degree = deg.get(p.id) ?? 0;
      cache.set(p.id, n);
      nodes.push(n);
    }
    const links: GraphLink[] = filtered.relationships.map((r) => ({
      id: r.id,
      source: r.person_a_id,
      target: r.person_b_id,
      intimacy: r.intimacy,
      type: r.type,
      stale: data.stats[r.id]?.stale ?? false,
      touchesSelf: r.person_a_id === selfId || r.person_b_id === selfId,
    }));
    return { nodes, links };
  }, [data, groups, hiddenGroups, hideSelf, effectiveFocus, hops, nodeCache, savedLayout, selfId]);

  // 物理演算が止まったら配置を保存する（隠れている人の保存済み座標は残し、削除された人は消す）
  const saveLayout = useCallback(
    (shown: GraphNode[]) => {
      if (!data) return;
      try {
        const prev = parseLayout(window.localStorage.getItem(LAYOUT_STORAGE_KEY));
        const keep = new Set(data.people.map((p) => p.id));
        const next = mergeLayout(prev, shown as (GraphNode & { x?: number; y?: number; fx?: number; fy?: number })[], keep);
        window.localStorage.setItem(LAYOUT_STORAGE_KEY, JSON.stringify(next));
      } catch {
        // 保存できなくても表示には影響しない（プライベートモード等）
      }
    },
    [data]
  );

  const searchHits = useMemo(() => (query.trim() ? people.filter((p) => personMatches(p, query)).slice(0, 10) : []), [people, query]);

  const selectPerson = (id: string, center = false) => {
    setForm(null);
    setSelection({ kind: "person", id });
    if (center) setCenterOn((c) => ({ id, seq: (c?.seq ?? 0) + 1 }));
  };

  const afterSave = (sel: Selection) => {
    setForm(null);
    loadGraph();
    setSelection(sel);
    loadDetail(sel);
  };

  const toggleGroup = (g: string) => {
    setHiddenGroups((prev) => {
      const next = new Set(prev);
      if (next.has(g)) next.delete(g);
      else next.add(g);
      return next;
    });
  };

  if (loadError) {
    return (
      <section className="mf-section">
        <SectionHead no="31" title="人間関係" sub="" />
        <div className="mf-empty">{loadError}</div>
      </section>
    );
  }

  const focusName = effectiveFocus ? people.find((p) => p.id === effectiveFocus)?.name : null;

  let panel: React.ReactNode;
  if (form?.kind === "person") {
    panel = (
      <PersonForm
        key={form.editing?.id ?? "new"}
        editing={form.editing}
        groups={groups.map(([g]) => g)}
        onSaved={(id) => afterSave({ kind: "person", id })}
        onDeleted={() => afterSave(null)}
        onCancel={() => setForm(null)}
      />
    );
  } else if (form?.kind === "rel") {
    panel = (
      <RelationshipForm
        key={form.editing?.id ?? `new-${form.presetA}`}
        people={people}
        editing={form.editing}
        presetA={form.presetA}
        onSaved={(id) => afterSave({ kind: "rel", id })}
        onDeleted={() => afterSave(null)}
        onCancel={() => setForm(null)}
      />
    );
  } else if (form?.kind === "meeting") {
    panel = (
      <MeetingForm
        key={form.editing?.id ?? `new-${form.preset.join()}`}
        people={people}
        selfId={selfId}
        editing={form.editing}
        presetParticipantIds={form.preset}
        onSaved={() => afterSave(selection)}
        onDeleted={() => afterSave(selection)}
        onCancel={() => setForm(null)}
      />
    );
  } else if (selection?.kind === "person" && personDetail?.person.id === selection.id) {
    const p = personDetail.person;
    panel = (
      <PersonPanel
        detail={personDetail}
        selfId={selfId}
        onSelectPerson={(id) => selectPerson(id, true)}
        onSelectRelationship={(id) => setSelection({ kind: "rel", id })}
        onEdit={() => setForm({ kind: "person", editing: p })}
        onAddRelationship={() => setForm({ kind: "rel", editing: null, presetA: p.id })}
        onAddMeeting={() => setForm({ kind: "meeting", editing: null, preset: p.is_self ? [] : [p.id] })}
        onEditMeeting={(m) => setForm({ kind: "meeting", editing: m, preset: [] })}
        onFocus={() => {
          setFocusId(p.id);
          if (hops == null) setHops(1);
          if (p.is_self) setHideSelf(false);
        }}
      />
    );
  } else if (selection?.kind === "rel" && relDetail?.relationship.id === selection.id) {
    panel = (
      <RelationshipPanel
        detail={relDetail}
        selfId={selfId}
        onSelectPerson={(id) => selectPerson(id, true)}
        onEdit={() => setForm({ kind: "rel", editing: relDetail.relationship, presetA: null })}
        onAddMeeting={() =>
          setForm({ kind: "meeting", editing: null, preset: [relDetail.a, relDetail.b].filter((x) => !x.is_self).map((x) => x.id) })
        }
        onEditMeeting={(m) => setForm({ kind: "meeting", editing: m, preset: [] })}
      />
    );
  } else if (selection) {
    panel = <div className="net-muted">読み込み中…</div>;
  } else {
    panel = (
      <div className="net-muted" style={{ fontSize: 13.5, lineHeight: 1.7 }}>
        人（丸）をクリックするとプロフィール・繋がり・会った記録、線をクリックすると2人の関係と共通の記録が出ます。
        <br />
        線は親密なほど太く・濃く・短く（親密度が空欄の線は細く薄い）。自分につながる線は薄め。点線は「親密度4以上なのに1年以上会っていない」関係です。
        <br />
        人をドラッグするとその位置に固定（右クリックで解除）。「再配置」で固定していない人を並べ直します。
        <br />
        {people.length}人 ・ {data?.relationships.length ?? 0}本の関係
      </div>
    );
  }

  // 2D/3D 共通のプロパティ（描画部分だけが別物で、選択や詳細パネルは共通）
  const canvasProps = {
    nodes,
    links,
    width: size.width,
    height: size.height,
    selectedNodeId: selection?.kind === "person" ? selection.id : null,
    selectedLinkId: selection?.kind === "rel" ? selection.id : null,
    centerOn,
    onNodeClick: (id: string) => selectPerson(id),
    onLinkClick: (id: string) => {
      setForm(null);
      setSelection({ kind: "rel", id });
    },
    onBackgroundClick: () => {
      if (!form) setSelection(null);
    },
  };

  return (
    <section className="mf-section net-root">
      <SectionHead no="31" title="人間関係" sub="友人・家族・仕事の繋がり。遥希だけが見られます。" />

      <div className="net-toolbar">
        <div style={{ position: "relative", flex: "1 1 220px", minWidth: 180 }}>
          <input
            className="mf-input"
            value={query}
            placeholder="🔍 名前・読み・ニックネーム"
            onChange={(e) => {
              setQuery(e.target.value);
              setSearchOpen(true);
            }}
            onFocus={() => setSearchOpen(true)}
            onBlur={() => setTimeout(() => setSearchOpen(false), 150)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && searchHits[0]) {
                selectPerson(searchHits[0].id, true);
                setSearchOpen(false);
              }
            }}
          />
          {searchOpen && searchHits.length > 0 && (
            <div className="net-dropdown">
              {searchHits.map((p) => (
                <button
                  key={p.id}
                  className="net-dropitem"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => {
                    selectPerson(p.id, true);
                    setSearchOpen(false);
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
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
          <button className="mf-btn primary net-sm" onClick={() => setForm({ kind: "person", editing: null })}>
            ＋人
          </button>
          <button className="mf-btn ghost net-sm" onClick={() => setForm({ kind: "rel", editing: null, presetA: null })}>
            ＋関係
          </button>
          <button className="mf-btn ghost net-sm" onClick={() => setForm({ kind: "meeting", editing: null, preset: [] })}>
            ＋会った記録
          </button>
        </div>
      </div>

      <div className="net-toolbar">
        <div className="mf-chips">
          {groups.map(([g, n]) => (
            <button key={g} className={"mf-chipbtn net-chip" + (hiddenGroups.has(g) ? " off" : " on")} onClick={() => toggleGroup(g)}>
              <Dot color={groupColor(g)} /> {g} <span className="net-muted">{n}</span>
            </button>
          ))}
          {hiddenGroups.size > 0 && (
            <button className="mf-chipbtn net-chip" onClick={() => setHiddenGroups(new Set())}>
              全部表示
            </button>
          )}
        </div>
      </div>

      <div className="net-toolbar">
        <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 13 }}>
          <span className="net-muted">表示</span>
          <div className="mf-chips">
            <button className={"mf-chipbtn net-chip" + (view === "2d" ? " on" : "")} onClick={() => setView("2d")}>
              2D
            </button>
            <button
              className={"mf-chipbtn net-chip" + (view === "3d" ? " on" : "")}
              onClick={() => {
                if (!webglAvailable()) {
                  setViewError("このブラウザでは3D表示（WebGL）が使えません");
                  return;
                }
                setViewError("");
                setView("3d");
              }}
            >
              3D
            </button>
          </div>
          {viewError && <span className="net-error">{viewError}</span>}
        </div>
        {view === "2d" && (
          <button className="mf-btn ghost net-sm" onClick={() => setRelayoutSeq((n) => n + 1)} title="固定していない人を並べ直す">
            再配置
          </button>
        )}
        <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 13 }}>
          <input type="checkbox" checked={hideSelf} onChange={(e) => setHideSelf(e.target.checked)} />
          自分ノードを隠す
        </label>
        <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 13 }}>
          <span className="net-muted">フォーカス</span>
          <div className="mf-chips">
            {HOP_OPTIONS.map((o) => (
              <button
                key={o.label}
                className={"mf-chipbtn net-chip" + (hops === o.value ? " on" : "")}
                onClick={() => {
                  setHops(o.value);
                  if (o.value != null && !focusId && selection?.kind === "person") setFocusId(selection.id);
                }}
              >
                {o.label}
              </button>
            ))}
          </div>
          {hops != null && focusName && (
            <span className="net-muted">
              起点: {focusName}
              {focusId && (
                <button className="net-link" style={{ marginLeft: 6 }} onClick={() => setFocusId(null)}>
                  自分に戻す
                </button>
              )}
            </span>
          )}
          {hops != null && hideSelf && effectiveFocus === selfId && <span className="net-error">起点が自分なので全体表示中</span>}
        </div>
      </div>

      <div className="net-layout">
        <div className="net-graph" ref={wrapRef}>
          {data ? (
            view === "3d" ? (
              <NetworkCanvas3D {...canvasProps} />
            ) : (
              <NetworkCanvas {...canvasProps} relayoutSeq={relayoutSeq} onLayoutSettled={saveLayout} />
            )
          ) : (
            <div className="net-canvas-loading" style={{ height: size.height }}>
              読み込み中…
            </div>
          )}
          <div className="net-legend">
            {nodes.length}人表示中
            {view === "3d" && <span className="net-muted"> ・ドラッグで回転／右ドラッグで移動／ホイールでズーム</span>}
          </div>
        </div>
        <aside className="net-panel">{panel}</aside>
      </div>
    </section>
  );
}
