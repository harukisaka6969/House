"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import ForceGraph2D, { type ForceGraphMethods, type LinkObject, type NodeObject } from "react-force-graph-2d";
import { forceCollide, forceX, forceY } from "d3-force-3d";
import {
  COLLIDE_RADIUS,
  LABEL_FONT_PX,
  LABEL_ZOOM_RATIO,
  chargeStrength,
  escapeHtml,
  fitZoom,
  groupCenters,
  groupColor,
  layoutLinkDistance,
  layoutLinkStrength,
  linkAlpha,
  linkScreenWidth,
  nodeScreenRadius,
  relayoutUnpinned,
  seedPositions,
  showAllLabels,
  type GraphLink,
  type GraphNode,
} from "@/lib/networkGraph";

export type { GraphLink, GraphNode };

type N = NodeObject<GraphNode>;
type L = LinkObject<GraphNode, GraphLink>;

const MIN_ZOOM = 0.3;
const MAX_ZOOM = 6;

/** 全体が収まる倍率（ズームの範囲内）。最大までズームすれば必ずラベルが出るように、上限を MAX_ZOOM ÷ LABEL_ZOOM_RATIO にする。 */
function fitScaleFor(nodes: N[], width: number, height: number): number {
  return Math.min(Math.max(fitZoom(nodes, width, height, 40), MIN_ZOOM), MAX_ZOOM / LABEL_ZOOM_RATIO);
}

export default function NetworkCanvas({
  nodes,
  links,
  width,
  height,
  selectedNodeId,
  selectedLinkId,
  centerOn,
  relayoutSeq = 0,
  onLayoutSettled,
  onNodeClick,
  onLinkClick,
  onBackgroundClick,
}: {
  nodes: GraphNode[];
  links: GraphLink[];
  width: number;
  height: number;
  selectedNodeId: string | null;
  selectedLinkId: string | null;
  /** 値が変わるたびにそのノードへ移動する（検索から選んだとき用）。 */
  centerOn: { id: string; seq: number } | null;
  /** 値が増えるたびに「再配置」する（固定していない人をグループの中心から並べ直す）。 */
  relayoutSeq?: number;
  /** 物理演算が止まったとき（収束・ドラッグ後）に呼ぶ。配置の保存用。 */
  onLayoutSettled?: (nodes: GraphNode[]) => void;
  onNodeClick: (id: string) => void;
  onLinkClick: (id: string) => void;
  onBackgroundClick: () => void;
}) {
  const fgRef = useRef<ForceGraphMethods<N, L> | undefined>(undefined);
  const [hoverId, setHoverId] = useState<string | null>(null);
  // 今のズーム倍率（点線の間隔を画面px基準にするため。描画ごとに読むだけなので state にはしない）
  const zoomRef = useRef(1);
  // 全体が収まる倍率（ラベルを出すズームの基準。物理演算が止まるたびに測り直す）
  const fitScaleRef = useRef(1);
  // データ・絞り込み・サイズが変わった後の最初の停止で全体が収まるように合わせる（ドラッグ後は合わせ直さない）
  const needsFit = useRef(true);
  const settledRef = useRef(onLayoutSettled);
  useEffect(() => {
    settledRef.current = onLayoutSettled;
  }, [onLayoutSettled]);

  // グループの島の中心（表示中のグループと人数から決まる）
  const centers = useMemo(() => groupCenters(nodes.map((n) => n.group), nodes.length), [nodes]);

  // force-graph は links の source/target をノードオブジェクトに置き換えるので、毎回新しいオブジェクトを渡す。
  // 座標の無い人（新しく追加された人）だけ、つながりのある人かグループの中心の近くに置く（全員がランダムに飛ばないように）。
  const graphData = useMemo(() => {
    seedPositions(nodes as N[] as (N & GraphNode)[], links, centers);
    return { nodes: nodes as N[], links: links.map((l) => ({ ...l })) as L[] };
  }, [nodes, links, centers]);

  // 選択中のノード（またはリンクの両端）とその隣接を強調する
  const highlight = useMemo(() => {
    const ids = new Set<string>();
    const linkIds = new Set<string>();
    if (selectedNodeId) {
      ids.add(selectedNodeId);
      for (const l of links) {
        if (l.source === selectedNodeId || l.target === selectedNodeId) {
          ids.add(l.source);
          ids.add(l.target);
          linkIds.add(l.id);
        }
      }
    } else if (selectedLinkId) {
      const l = links.find((x) => x.id === selectedLinkId);
      if (l) {
        ids.add(l.source);
        ids.add(l.target);
        linkIds.add(l.id);
      }
    }
    return { ids, linkIds, active: ids.size > 0 };
  }, [links, selectedNodeId, selectedLinkId]);

  // 力の設定 → 今の配置を初期値にして再加熱
  useEffect(() => {
    const fg = fgRef.current;
    if (!fg) return;
    const link = fg.d3Force("link") as unknown as
      | { distance: (fn: (l: L) => number) => unknown; strength: (fn: (l: L) => number) => unknown }
      | undefined;
    link?.distance((l) => layoutLinkDistance(l.intimacy ?? null));
    link?.strength((l) => layoutLinkStrength(l.intimacy ?? null, !!l.touchesSelf));
    const charge = fg.d3Force("charge") as unknown as { strength: (v: number) => unknown; distanceMax: (v: number) => unknown } | undefined;
    charge?.strength(chargeStrength(nodes.length));
    charge?.distanceMax(420);
    // 中心への引き寄せはグループごとの forceX/forceY が担う
    fg.d3Force("center", null);
    const at = (n: N) => centers.get(n.group) ?? { x: 0, y: 0 };
    fg.d3Force("x", forceX<N>((n) => at(n).x).strength((n) => (n.isSelf ? 0.5 : 0.07)) as never);
    fg.d3Force("y", forceY<N>((n) => at(n).y).strength((n) => (n.isSelf ? 0.5 : 0.07)) as never);
    fg.d3Force("collide", forceCollide<N>(COLLIDE_RADIUS).strength(0.9).iterations(2) as never);
    needsFit.current = true;
    fg.d3ReheatSimulation();
    // 物理演算の停止を待たずに一度合わせる（絞り込み直後に画面外で空に見えるのを防ぐ）
    const t = setTimeout(() => {
      fitScaleRef.current = fitScaleFor(nodes as N[], width, height);
      fgRef.current?.zoomToFit(400, 40);
    }, 700);
    return () => clearTimeout(t);
    // 幅・高さの変化は下の effect が合わせ直す
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [graphData, centers, nodes.length]);

  // 再配置: 固定していない人だけ、グループの中心の近くから並べ直す
  useEffect(() => {
    if (!relayoutSeq) return;
    relayoutUnpinned(nodes as N[] as (N & GraphNode)[], links, centers);
    needsFit.current = true;
    fgRef.current?.d3ReheatSimulation();
    // nodes/links/centers が変わったときはデータ側の再加熱が走るので、ボタンの回数だけを見る
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [relayoutSeq]);

  useEffect(() => {
    needsFit.current = true;
    fitScaleRef.current = fitScaleFor(nodes as N[], width, height);
    fgRef.current?.zoomToFit(300, 40);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [width, height]);

  useEffect(() => {
    if (!centerOn) return;
    const n = nodes.find((x) => x.id === centerOn.id) as N | undefined;
    if (n && n.x != null && n.y != null) {
      fgRef.current?.centerAt(n.x, n.y, 600);
      fgRef.current?.zoom(2.4, 600);
    }
  }, [centerOn, nodes]);

  const emphasized = (id: string) => id === hoverId || id === selectedNodeId;

  return (
    <ForceGraph2D<GraphNode, GraphLink>
      ref={fgRef}
      graphData={graphData}
      width={width}
      height={height}
      backgroundColor="#0E1216"
      cooldownTicks={300}
      warmupTicks={30}
      d3VelocityDecay={0.35}
      minZoom={MIN_ZOOM}
      maxZoom={MAX_ZOOM}
      onZoom={({ k }) => {
        zoomRef.current = k;
      }}
      onEngineStop={() => {
        fitScaleRef.current = fitScaleFor(nodes as N[], width, height);
        settledRef.current?.(nodes);
        if (needsFit.current) {
          needsFit.current = false;
          fgRef.current?.zoomToFit(500, 40);
        }
      }}
      linkColor={(l) => {
        const on = highlight.linkIds.has(l.id);
        if (on) return "rgba(245,165,36,0.9)";
        const a = linkAlpha(l.intimacy, !!l.touchesSelf);
        return `rgba(190,205,220,${highlight.active ? a * 0.3 : a})`;
      }}
      // 線の太さは画面px（force-graph が ÷ globalScale する）
      linkWidth={(l) => linkScreenWidth(l.intimacy, !!l.touchesSelf) * (highlight.linkIds.has(l.id) ? 1.8 : 1)}
      // 点線 = 親密度4以上なのに1年以上会っていない（会った記録から計算）。間隔も画面px基準
      linkLineDash={(l) => (l.stale ? [5 / zoomRef.current, 4 / zoomRef.current] : null)}
      linkHoverPrecision={6}
      nodeLabel={(n) => escapeHtml(`${n.name}（${n.group}）`)}
      nodeCanvasObject={(node, ctx, scale) => {
        const n = node as N;
        if (n.x == null || n.y == null) return;
        const emph = emphasized(n.id);
        // 半径 = 画面px ÷ globalScale（ズームしても見た目の大きさは一定）
        const r = nodeScreenRadius(n, emph) / scale;
        const dim = highlight.active && !highlight.ids.has(n.id) && !emph;
        ctx.globalAlpha = dim ? 0.2 : 1;
        ctx.beginPath();
        ctx.arc(n.x, n.y, r, 0, 2 * Math.PI);
        ctx.fillStyle = groupColor(n.group);
        ctx.fill();
        if (emph) {
          ctx.lineWidth = 1.5 / scale;
          ctx.strokeStyle = "#FFFFFF";
          ctx.stroke();
        }
        // ドラッグで固定した人は中心に小さな点
        if (n.fx != null && n.fy != null) {
          ctx.beginPath();
          ctx.arc(n.x, n.y, 1.1 / scale, 0, 2 * Math.PI);
          ctx.fillStyle = "#0E1216";
          ctx.fill();
        }
        // ラベルはズームインした時とホバー中だけ
        if ((showAllLabels(scale, fitScaleRef.current) && !dim) || n.id === hoverId) {
          ctx.font = `${n.isSelf || emph ? 600 : 400} ${LABEL_FONT_PX / scale}px system-ui, -apple-system, "Hiragino Sans", sans-serif`;
          ctx.textAlign = "center";
          ctx.textBaseline = "top";
          ctx.lineWidth = 3 / scale;
          ctx.strokeStyle = "rgba(14,18,22,0.85)";
          const y = n.y + r + 2 / scale;
          ctx.strokeText(n.name, n.x, y);
          ctx.fillStyle = "#E7ECF2";
          ctx.fillText(n.name, n.x, y);
        }
        ctx.globalAlpha = 1;
      }}
      // クリック判定も描画と同じ式（見た目と判定をずらさない）
      nodePointerAreaPaint={(node, color, ctx, scale) => {
        const n = node as N;
        if (n.x == null || n.y == null) return;
        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.arc(n.x, n.y, nodeScreenRadius(n, emphasized(n.id)) / scale, 0, 2 * Math.PI);
        ctx.fill();
      }}
      onNodeHover={(n) => setHoverId(n ? String(n.id) : null)}
      onNodeClick={(n) => onNodeClick(String(n.id))}
      // 右クリックで固定を解除
      onNodeRightClick={(n) => {
        n.fx = undefined;
        n.fy = undefined;
        fgRef.current?.d3ReheatSimulation();
      }}
      onLinkClick={(l) => onLinkClick(String(l.id))}
      onBackgroundClick={onBackgroundClick}
      onNodeDragEnd={(n) => {
        // ドラッグした位置に固定する（再配置しても動かない）
        n.fx = n.x;
        n.fy = n.y;
      }}
    />
  );
}
