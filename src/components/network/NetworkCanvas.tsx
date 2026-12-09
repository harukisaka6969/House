"use client";

import { useEffect, useMemo, useRef } from "react";
import ForceGraph2D, { type ForceGraphMethods, type LinkObject, type NodeObject } from "react-force-graph-2d";
import { groupColor, linkDistance, linkWidth } from "@/lib/networkGraph";

/** force-graph が x/y/vx/vy を書き込むノード。再描画をまたいで同じオブジェクトを使い回し、位置を保つ。 */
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
}

type N = NodeObject<GraphNode>;
type L = LinkObject<GraphNode, GraphLink>;

function radius(n: GraphNode): number {
  return n.isSelf ? 9 : 3.2 + Math.sqrt(n.degree) * 1.5;
}

export default function NetworkCanvas({
  nodes,
  links,
  width,
  height,
  selectedNodeId,
  selectedLinkId,
  centerOn,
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
  onNodeClick: (id: string) => void;
  onLinkClick: (id: string) => void;
  onBackgroundClick: () => void;
}) {
  const fgRef = useRef<ForceGraphMethods<N, L> | undefined>(undefined);
  const hoverRef = useRef<string | null>(null);
  // データ・絞り込み・サイズが変わった後の最初の停止で全体が収まるように合わせる（ドラッグ後は合わせ直さない）
  const needsFit = useRef(true);

  // force-graph は links の source/target をノードオブジェクトに置き換えるので、毎回新しいオブジェクトを渡す
  const graphData = useMemo(() => ({ nodes: nodes as N[], links: links.map((l) => ({ ...l })) as L[] }), [nodes, links]);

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

  useEffect(() => {
    const fg = fgRef.current;
    if (!fg) return;
    const link = fg.d3Force("link") as unknown as
      | { distance: (fn: (l: L) => number) => unknown; strength: (fn: (l: L) => number) => unknown }
      | undefined;
    link?.distance((l) => linkDistance(l.intimacy ?? null));
    link?.strength((l) => (l.intimacy == null ? 0.25 : 0.15 + l.intimacy * 0.12));
    const charge = fg.d3Force("charge") as unknown as { strength: (v: number) => unknown; distanceMax: (v: number) => unknown } | undefined;
    charge?.strength(-70);
    charge?.distanceMax(420);
    needsFit.current = true;
    fg.d3ReheatSimulation();
    // 物理演算の停止を待たずに一度合わせる（絞り込み直後に画面外で空に見えるのを防ぐ）
    const t = setTimeout(() => fgRef.current?.zoomToFit(400, 40), 700);
    return () => clearTimeout(t);
  }, [graphData]);

  useEffect(() => {
    needsFit.current = true;
    fgRef.current?.zoomToFit(300, 40);
  }, [width, height]);

  useEffect(() => {
    if (!centerOn) return;
    const n = nodes.find((x) => x.id === centerOn.id) as N | undefined;
    if (n && n.x != null && n.y != null) {
      fgRef.current?.centerAt(n.x, n.y, 600);
      fgRef.current?.zoom(2.4, 600);
    }
  }, [centerOn, nodes]);

  return (
    <ForceGraph2D<GraphNode, GraphLink>
      ref={fgRef}
      graphData={graphData}
      width={width}
      height={height}
      backgroundColor="#0E1216"
      cooldownTicks={250}
      warmupTicks={40}
      d3VelocityDecay={0.35}
      minZoom={0.15}
      maxZoom={8}
      onEngineStop={() => {
        if (needsFit.current) {
          needsFit.current = false;
          fgRef.current?.zoomToFit(500, 40);
        }
      }}
      linkColor={(l) => {
        const on = highlight.linkIds.has(l.id);
        if (highlight.active && !on) return "rgba(160,175,190,0.08)";
        if (on) return "rgba(245,165,36,0.9)";
        return l.intimacy == null ? "rgba(160,175,190,0.25)" : `rgba(190,205,220,${0.18 + l.intimacy * 0.09})`;
      }}
      linkWidth={(l) => linkWidth(l.intimacy) * (highlight.linkIds.has(l.id) ? 1.6 : 1)}
      linkLineDash={(l) => (l.intimacy == null ? [2, 2] : null)}
      linkHoverPrecision={6}
      nodeRelSize={1}
      nodeVal={(n) => radius(n) ** 2}
      nodeLabel={(n) => `${n.name}（${n.group}）`}
      nodeCanvasObject={(node, ctx, scale) => {
        const n = node as N;
        if (n.x == null || n.y == null) return;
        const r = radius(n);
        const dim = highlight.active && !highlight.ids.has(n.id);
        ctx.globalAlpha = dim ? 0.18 : 1;
        ctx.beginPath();
        ctx.arc(n.x, n.y, r, 0, 2 * Math.PI);
        ctx.fillStyle = groupColor(n.group);
        ctx.fill();
        if (n.id === selectedNodeId || n.isSelf) {
          ctx.lineWidth = 2 / scale;
          ctx.strokeStyle = n.isSelf ? "#FFF3D6" : "#FFFFFF";
          ctx.stroke();
        }
        const showLabel = n.isSelf || scale >= 1.4 || highlight.ids.has(n.id) || hoverRef.current === n.id;
        if (showLabel && !dim) {
          const fs = Math.max(11 / scale, 2.2);
          ctx.font = `${n.isSelf ? 600 : 400} ${fs}px system-ui, -apple-system, "Hiragino Sans", sans-serif`;
          ctx.textAlign = "center";
          ctx.textBaseline = "top";
          ctx.lineWidth = 3 / scale;
          ctx.strokeStyle = "rgba(14,18,22,0.85)";
          ctx.strokeText(n.name, n.x, n.y + r + 1.5 / scale);
          ctx.fillStyle = "#E7ECF2";
          ctx.fillText(n.name, n.x, n.y + r + 1.5 / scale);
        }
        ctx.globalAlpha = 1;
      }}
      nodePointerAreaPaint={(node, color, ctx) => {
        const n = node as N;
        if (n.x == null || n.y == null) return;
        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.arc(n.x, n.y, radius(n) + 2, 0, 2 * Math.PI);
        ctx.fill();
      }}
      onNodeHover={(n) => {
        hoverRef.current = n ? String(n.id) : null;
      }}
      onNodeClick={(n) => onNodeClick(String(n.id))}
      onLinkClick={(l) => onLinkClick(String(l.id))}
      onBackgroundClick={onBackgroundClick}
      onNodeDragEnd={(n) => {
        // ドラッグした位置に固定しない（物理演算に戻す）
        n.fx = undefined;
        n.fy = undefined;
      }}
    />
  );
}
