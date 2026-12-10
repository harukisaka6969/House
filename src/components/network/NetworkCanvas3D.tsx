"use client";

/**
 * 3D表示（WebGL / three.js）。2D の NetworkCanvas とは完全に別物:
 * - このファイルは 3D に切り替えたときだけ読み込まれる（2D表示中は three.js を一切ダウンロードしない）
 * - ノードオブジェクトは 2D と共有せず自前で複製する（z 座標などが 2D 側に混ざらない）
 * - 2D に戻すとアンマウントされ、WebGL コンテキストも手放す
 */
import { useEffect, useMemo, useRef, useState } from "react";
import ForceGraph3D, { type ForceGraphMethods, type LinkObject, type NodeObject } from "react-force-graph-3d";
import {
  BufferAttribute,
  CanvasTexture,
  Line,
  LineDashedMaterial,
  LinearFilter,
  Sprite,
  SpriteMaterial,
  type Object3D,
  type WebGLRenderer,
} from "three";
import {
  THICK_LINK_MIN_INTIMACY,
  escapeHtml,
  groupColor,
  linkDistance,
  linkWidth,
  nodeRadius,
  type GraphLink,
  type GraphNode,
} from "@/lib/networkGraph";

type N = NodeObject<GraphNode>;
type L = LinkObject<GraphNode, GraphLink>;

const DIM_NODE = "#252C33";

// 点線（親密度4以上なのに1年以上会っていない関係）用のマテリアル。状態ごとに1つを共有する
type DashState = "normal" | "on" | "dim";
function makeDashMaterial(state: DashState): LineDashedMaterial {
  const color = state === "on" ? 0xf5a524 : 0xbecddc;
  const opacity = state === "on" ? 1 : state === "dim" ? 0.08 : 0.8;
  return new LineDashedMaterial({ color, dashSize: 5, gapSize: 4, transparent: opacity < 1, opacity, depthWrite: opacity >= 1 });
}

/** 点線は線分の長さ（lineDistance）が要るので、位置更新を自前で行う。 */
function updateDashedLine(obj: Object3D, start: { x: number; y: number; z: number }, end: { x: number; y: number; z: number }) {
  const line = obj as Line;
  const geom = line.geometry;
  const pos = geom.getAttribute("position") as BufferAttribute | undefined;
  if (!pos || pos.count !== 2) return false;
  pos.setXYZ(0, start.x, start.y, start.z);
  pos.setXYZ(1, end.x, end.y, end.z);
  pos.needsUpdate = true;
  let dist = geom.getAttribute("lineDistance") as BufferAttribute | undefined;
  if (!dist) {
    dist = new BufferAttribute(new Float32Array(2), 1);
    geom.setAttribute("lineDistance", dist);
  }
  dist.setX(1, Math.hypot(end.x - start.x, end.y - start.y, end.z - start.z));
  dist.needsUpdate = true;
  geom.computeBoundingSphere();
  return true;
}

/** 名前ラベルのスプライト（表示するのは自分・選択中・その隣接だけなので数は少ない）。 */
function labelSprite(text: string, bold: boolean, offsetY: number): Sprite {
  const px = 28; // 高解像度で描いて縮小する
  const font = `${bold ? 600 : 400} ${px}px system-ui, -apple-system, "Hiragino Sans", sans-serif`;
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d")!;
  ctx.font = font;
  const w = Math.ceil(ctx.measureText(text).width) + 12;
  const h = px + 12;
  canvas.width = w;
  canvas.height = h;
  ctx.font = font;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.lineWidth = 6;
  ctx.strokeStyle = "rgba(14,18,22,0.9)";
  ctx.strokeText(text, w / 2, h / 2);
  ctx.fillStyle = "#E7ECF2";
  ctx.fillText(text, w / 2, h / 2);
  const tex = new CanvasTexture(canvas);
  tex.minFilter = LinearFilter;
  const sprite = new Sprite(new SpriteMaterial({ map: tex, depthWrite: false, transparent: true }));
  const scale = 0.16; // 1px → ワールド座標
  sprite.scale.set(w * scale, h * scale, 1);
  sprite.position.set(0, -offsetY, 0);
  sprite.renderOrder = 10;
  return sprite;
}

export default function NetworkCanvas3D({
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
  centerOn: { id: string; seq: number } | null;
  onNodeClick: (id: string) => void;
  onLinkClick: (id: string) => void;
  onBackgroundClick: () => void;
}) {
  const fgRef = useRef<ForceGraphMethods<N, L> | undefined>(undefined);
  const needsFit = useRef(true);
  const [dashMaterials] = useState(() => ({ normal: makeDashMaterial("normal"), on: makeDashMaterial("on"), dim: makeDashMaterial("dim") }));
  // 3D専用のノード複製（id ごとに使い回して、絞り込みを変えても位置が飛ばないようにする）
  const [cache] = useState(() => new Map<string, N>());

  const graphData = useMemo(() => {
    const ns: N[] = nodes.map((src) => {
      const n = cache.get(src.id) ?? ({ id: src.id } as N);
      n.name = src.name;
      n.group = src.group;
      n.isSelf = src.isSelf;
      n.degree = src.degree;
      cache.set(src.id, n);
      return n;
    });
    return { nodes: ns, links: links.map((l) => ({ ...l })) as L[] };
  }, [nodes, links, cache]);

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
    const t = setTimeout(() => fgRef.current?.zoomToFit(400, 40), 900);
    return () => clearTimeout(t);
  }, [graphData]);

  useEffect(() => {
    needsFit.current = true;
    fgRef.current?.zoomToFit(300, 40);
  }, [width, height]);

  useEffect(() => {
    if (!centerOn) return;
    const n = cache.get(centerOn.id);
    if (!n || n.x == null || n.y == null || n.z == null) return;
    // ノードの少し手前（原点から見て外側）にカメラを置いて、そのノードを見る
    const d = Math.hypot(n.x, n.y, n.z) || 1;
    const ratio = 1 + 90 / d;
    fgRef.current?.cameraPosition({ x: n.x * ratio, y: n.y * ratio, z: n.z * ratio }, { x: n.x, y: n.y, z: n.z }, 900);
  }, [centerOn, cache]);

  // 2D に戻したら WebGL コンテキストを確実に手放す（切り替えを繰り返してもブラウザの上限に当たらないように）
  useEffect(() => {
    let renderer: WebGLRenderer | undefined;
    const t = setTimeout(() => {
      renderer = fgRef.current?.renderer();
    }, 0);
    return () => {
      clearTimeout(t);
      for (const m of Object.values(dashMaterials)) m.dispose();
      renderer?.forceContextLoss();
    };
  }, [dashMaterials]);

  return (
    <ForceGraph3D<GraphNode, GraphLink>
      ref={fgRef}
      graphData={graphData}
      width={width}
      height={height}
      backgroundColor="#0E1216"
      showNavInfo={false}
      controlType="orbit"
      cooldownTicks={250}
      warmupTicks={40}
      d3VelocityDecay={0.35}
      onEngineStop={() => {
        if (needsFit.current) {
          needsFit.current = false;
          fgRef.current?.zoomToFit(500, 40);
        }
      }}
      nodeRelSize={1}
      nodeVal={(n) => nodeRadius(n) ** 3}
      nodeResolution={12}
      nodeOpacity={0.95}
      nodeColor={(n) => (highlight.active && !highlight.ids.has(n.id) ? DIM_NODE : groupColor(n.group))}
      nodeLabel={(n) => escapeHtml(`${n.name}（${n.group}）`)}
      nodeThreeObjectExtend
      nodeThreeObject={(node) => {
        const n = node as N;
        const show = n.isSelf || highlight.ids.has(n.id);
        if (!show || (highlight.active && !highlight.ids.has(n.id))) return undefined as unknown as Sprite;
        return labelSprite(n.name, n.isSelf || n.id === selectedNodeId, nodeRadius(n) + 4);
      }}
      linkOpacity={0.55}
      linkResolution={4}
      linkHoverPrecision={4}
      linkColor={(l) => {
        const on = highlight.linkIds.has(l.id);
        if (highlight.active && !on) return "rgba(160,175,190,0.12)";
        if (on) return "#F5A524";
        return l.intimacy == null ? "rgba(160,175,190,0.35)" : `rgba(190,205,220,${0.3 + l.intimacy * 0.12})`;
      }}
      // 親密度の高い線と選択中の線だけ円柱（太さあり）にし、それ以外は軽い1px線にする。点線は常に1px線
      linkWidth={(l) => {
        if (l.stale) return 0;
        if (highlight.linkIds.has(l.id)) return Math.max(1.2, linkWidth(l.intimacy) * 0.5);
        if (l.intimacy != null && l.intimacy >= THICK_LINK_MIN_INTIMACY) return linkWidth(l.intimacy) * 0.35;
        return 0;
      }}
      linkMaterial={(l) => {
        if (!l.stale) return undefined as unknown as LineDashedMaterial;
        if (highlight.linkIds.has(l.id)) return dashMaterials.on;
        return highlight.active ? dashMaterials.dim : dashMaterials.normal;
      }}
      linkPositionUpdate={(obj, { start, end }, l) => (l.stale ? updateDashedLine(obj, start, end) : false)}
      onNodeClick={(n) => onNodeClick(String(n.id))}
      onLinkClick={(l) => onLinkClick(String(l.id))}
      onBackgroundClick={onBackgroundClick}
      onNodeDragEnd={(n) => {
        n.fx = undefined;
        n.fy = undefined;
        n.fz = undefined;
      }}
    />
  );
}
