import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { t } from "@/i18n";

/**
 * Passive tree viewer for Path of Exile 2 builds.
 *
 * Kept apart from PassiveTreeCanvas, which is built around PoE1's tree export:
 * its sprite sheets, masteries, cluster jewels and evenly spaced orbits. The PoE2
 * tree has none of that (orbits have their own angle tables, links can curve on
 * any radius) and GGG publishes no web sprite sheets for it, so nodes are drawn as
 * shapes: frame size and colour carry the node type.
 *
 * The data is loaded on demand, so PoE1 players never download it.
 */

/** [id, x, y, type, name, stats, group, extra, out: [targetId, orbit][]] */
type RawNode = [number, number, number, number, string, string, number, NodeExtra | null, Array<[number, number]>];

interface NodeExtra {
  asc?: string;
  ascStart?: boolean;
}

export interface Poe2TreeData {
  game: "poe2";
  version: string;
  bounds: [number, number, number, number];
  orbitRadii: number[];
  groups: Record<string, { x: number; y: number }>;
  classStarts: Record<string, number>;
  ascendancyStarts: Record<string, number>;
  nodes: RawNode[];
}

interface TreeNode {
  id: number;
  x: number;
  y: number;
  type: number;
  name: string;
  stats: string;
  asc?: string;
}

interface Edge {
  from: TreeNode;
  to: TreeNode;
  /** Signed orbit index: 0 is a straight link, otherwise an arc of that orbit's radius. */
  orbit: number;
}

/** Node types written by scripts/convert-poe2-tree.mjs. */
const TYPE = { normal: 0, notable: 1, keystone: 2, jewel: 4, classStart: 5, ascendancy: 6, attribute: 7 } as const;

const RADIUS: Record<number, number> = {
  [TYPE.normal]: 22,
  [TYPE.notable]: 34,
  [TYPE.keystone]: 48,
  [TYPE.jewel]: 34,
  [TYPE.classStart]: 56,
  [TYPE.ascendancy]: 24,
  [TYPE.attribute]: 20,
};

const COLOURS = {
  background: "#080604",
  edge: "rgba(120, 104, 82, 0.35)",
  edgeAllocated: "#e2b55a",
  node: "#2a241c",
  nodeStroke: "#6f6150",
  allocated: "#e2b55a",
  allocatedStroke: "#fff1c9",
  keystone: "#8fb4d8",
  jewel: "#7fc8a9",
  classStart: "#c9a56a",
};

let cachedTree: Promise<Poe2TreeData> | null = null;

export function loadPoe2Tree(): Promise<Poe2TreeData> {
  cachedTree ??= import("@/data/poe2/tree.json").then((module) => module.default as unknown as Poe2TreeData);
  return cachedTree;
}

interface Props {
  allocatedNodes: Set<number>;
  /** The build's ascendancy. Other ascendancies are left out of the drawing. */
  ascendancy?: string;
  height?: number;
}

export function Poe2TreeCanvas({ allocatedNodes, ascendancy, height: fixedHeight }: Props) {
  const [tree, setTree] = useState<Poe2TreeData | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);

  useEffect(() => {
    let active = true;
    loadPoe2Tree()
      .then((data) => active && setTree(data))
      .catch(() => active && setLoadFailed(true));
    return () => {
      active = false;
    };
  }, []);

  if (!tree) {
    return (
      <div className="tree-canvas-wrap">
        <div className="tree-loading" style={{ position: "relative", minHeight: fixedHeight ?? 360 }}>
          {loadFailed ? t("tree.loadFailed") : t("tree.loading")}
        </div>
      </div>
    );
  }

  return <Poe2TreeView tree={tree} allocatedNodes={allocatedNodes} ascendancy={ascendancy} height={fixedHeight} />;
}

function buildGraph(tree: Poe2TreeData, ascendancy?: string) {
  const nodes = new Map<number, TreeNode>();

  for (const raw of tree.nodes) {
    const asc = raw[7]?.asc;
    // Every class's ascendancies ring the tree; only the build's own is relevant.
    if (asc && asc !== ascendancy) continue;
    nodes.set(raw[0], { id: raw[0], x: raw[1], y: raw[2], type: raw[3], name: raw[4], stats: raw[5], asc });
  }

  const edges: Edge[] = [];
  for (const raw of tree.nodes) {
    const from = nodes.get(raw[0]);
    if (!from) continue;
    for (const [targetId, orbit] of raw[8]) {
      const to = nodes.get(targetId);
      if (!to) continue;
      // The ascendancy is drawn where the game puts it, far from the class start;
      // the link between the two would cut across the whole tree.
      if (!!from.asc !== !!to.asc) continue;
      edges.push({ from, to, orbit });
    }
  }

  return { nodes: [...nodes.values()], edges };
}

/** Bounding box of the nodes worth framing: the allocated ones, or the whole tree. */
function frameBounds(nodes: TreeNode[], allocated: Set<number>) {
  const framed = nodes.filter((node) => allocated.has(node.id) && !node.asc);
  const source = framed.length >= 2 ? framed : nodes.filter((node) => !node.asc);
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const node of source) {
    minX = Math.min(minX, node.x);
    minY = Math.min(minY, node.y);
    maxX = Math.max(maxX, node.x);
    maxY = Math.max(maxY, node.y);
  }
  const pad = 600;
  return { minX: minX - pad, minY: minY - pad, maxX: maxX + pad, maxY: maxY + pad };
}

function Poe2TreeView({
  tree,
  allocatedNodes,
  ascendancy,
  height: fixedHeight,
}: {
  tree: Poe2TreeData;
  allocatedNodes: Set<number>;
  ascendancy?: string;
  height?: number;
}) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [size, setSize] = useState({ width: 720, height: fixedHeight ?? 520 });
  const [tooltip, setTooltip] = useState<{ node: TreeNode; x: number; y: number } | null>(null);
  /** Screen position = (world - centre) * scale + screen centre + offset. */
  const view = useRef({ centreX: 0, centreY: 0, scale: 0.05, offsetX: 0, offsetY: 0, dragging: false, lastX: 0, lastY: 0 });

  const graph = useMemo(() => buildGraph(tree, ascendancy), [tree, ascendancy]);

  useEffect(() => {
    const element = wrapRef.current;
    if (!element) return;
    const measure = () => {
      const width = element.clientWidth;
      if (width > 0) setSize({ width, height: fixedHeight ?? Math.round(width * 0.72) });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [fixedHeight]);

  const fit = useCallback(() => {
    const bounds = frameBounds(graph.nodes, allocatedNodes);
    const state = view.current;
    state.centreX = (bounds.minX + bounds.maxX) / 2;
    state.centreY = (bounds.minY + bounds.maxY) / 2;
    state.scale = Math.min(size.width / (bounds.maxX - bounds.minX), size.height / (bounds.maxY - bounds.minY));
    state.offsetX = 0;
    state.offsetY = 0;
  }, [graph, allocatedNodes, size.width, size.height]);

  const draw = useCallback(() => {
    const canvas = canvasRef.current;
    const context = canvas?.getContext("2d");
    if (!canvas || !context) return;

    const dpr = window.devicePixelRatio || 1;
    canvas.width = size.width * dpr;
    canvas.height = size.height * dpr;
    context.setTransform(dpr, 0, 0, dpr, 0, 0);
    context.fillStyle = COLOURS.background;
    context.fillRect(0, 0, size.width, size.height);

    const state = view.current;
    context.save();
    context.translate(size.width / 2 + state.offsetX, size.height / 2 + state.offsetY);
    context.scale(state.scale, state.scale);
    context.translate(-state.centreX, -state.centreY);

    const pixel = 1 / state.scale;
    context.lineCap = "round";

    const strokeEdge = (edge: Edge) => {
      const { from, to, orbit } = edge;
      const radius = tree.orbitRadii[Math.abs(orbit)] ?? 0;
      const half = Math.hypot(to.x - from.x, to.y - from.y) / 2;
      context.beginPath();
      if (orbit === 0 || radius <= half) {
        context.moveTo(from.x, from.y);
        context.lineTo(to.x, to.y);
      } else {
        // An arc of the orbit's radius through both nodes; the sign picks the side.
        const midX = (from.x + to.x) / 2;
        const midY = (from.y + to.y) / 2;
        const rise = Math.sqrt(radius * radius - half * half);
        const normalX = -(to.y - from.y) / (2 * half);
        const normalY = (to.x - from.x) / (2 * half);
        const side = orbit > 0 ? 1 : -1;
        const centreX = midX + normalX * rise * side;
        const centreY = midY + normalY * rise * side;
        const start = Math.atan2(from.y - centreY, from.x - centreX);
        let end = Math.atan2(to.y - centreY, to.x - centreX);
        let sweep = end - start;
        while (sweep > Math.PI) sweep -= 2 * Math.PI;
        while (sweep < -Math.PI) sweep += 2 * Math.PI;
        end = start + sweep;
        context.arc(centreX, centreY, radius, start, end, sweep < 0);
      }
      context.stroke();
    };

    context.strokeStyle = COLOURS.edge;
    context.lineWidth = Math.max(6, 1.5 * pixel);
    for (const edge of graph.edges) {
      if (!(allocatedNodes.has(edge.from.id) && allocatedNodes.has(edge.to.id))) strokeEdge(edge);
    }

    context.strokeStyle = COLOURS.edgeAllocated;
    context.lineWidth = Math.max(12, 3 * pixel);
    for (const edge of graph.edges) {
      if (allocatedNodes.has(edge.from.id) && allocatedNodes.has(edge.to.id)) strokeEdge(edge);
    }

    for (const node of graph.nodes) {
      const allocated = allocatedNodes.has(node.id);
      const radius = RADIUS[node.type] ?? 22;
      context.beginPath();
      if (node.type === TYPE.jewel) {
        context.rect(node.x - radius, node.y - radius, radius * 2, radius * 2);
      } else {
        context.arc(node.x, node.y, radius, 0, Math.PI * 2);
      }

      let fill = COLOURS.node;
      if (node.type === TYPE.keystone) fill = "#1d2a36";
      if (node.type === TYPE.classStart) fill = "#3a2d18";
      if (allocated) fill = COLOURS.allocated;
      context.fillStyle = fill;
      context.fill();

      let stroke = COLOURS.nodeStroke;
      if (node.type === TYPE.keystone) stroke = COLOURS.keystone;
      if (node.type === TYPE.jewel) stroke = COLOURS.jewel;
      if (node.type === TYPE.classStart) stroke = COLOURS.classStart;
      if (allocated) stroke = COLOURS.allocatedStroke;
      context.strokeStyle = stroke;
      context.lineWidth = Math.max(node.type === TYPE.notable || node.type === TYPE.keystone ? 6 : 3, pixel);
      context.stroke();
    }

    context.restore();
  }, [graph, allocatedNodes, size.width, size.height, tree.orbitRadii]);

  useEffect(() => {
    fit();
    draw();
  }, [fit, draw]);

  const drawRef = useRef(draw);
  drawRef.current = draw;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const state = view.current;
      const rect = canvas.getBoundingClientRect();
      // Zoom around the cursor: the world point under it stays put.
      const localX = event.clientX - rect.left - rect.width / 2 - state.offsetX;
      const localY = event.clientY - rect.top - rect.height / 2 - state.offsetY;
      const factor = event.deltaY < 0 ? 1.15 : 1 / 1.15;
      const next = Math.min(Math.max(state.scale * factor, 0.005), 1);
      const ratio = next / state.scale;
      state.offsetX -= localX * (ratio - 1);
      state.offsetY -= localY * (ratio - 1);
      state.scale = next;
      drawRef.current();
    };
    canvas.addEventListener("wheel", onWheel, { passive: false });
    return () => canvas.removeEventListener("wheel", onWheel);
  }, []);

  const hitTest = (screenX: number, screenY: number): TreeNode | null => {
    const state = view.current;
    const worldX = (screenX - size.width / 2 - state.offsetX) / state.scale + state.centreX;
    const worldY = (screenY - size.height / 2 - state.offsetY) / state.scale + state.centreY;
    const reach = Math.max(40, 10 / state.scale);
    let best: TreeNode | null = null;
    let bestDistance = reach * reach;
    for (const node of graph.nodes) {
      const distance = (node.x - worldX) ** 2 + (node.y - worldY) ** 2;
      if (distance < bestDistance) {
        bestDistance = distance;
        best = node;
      }
    }
    return best;
  };

  const onPointerDown = (event: React.PointerEvent) => {
    const state = view.current;
    state.dragging = true;
    state.lastX = event.clientX;
    state.lastY = event.clientY;
    (event.target as HTMLElement).setPointerCapture(event.pointerId);
  };

  const onPointerMove = (event: React.PointerEvent) => {
    const state = view.current;
    if (state.dragging) {
      state.offsetX += event.clientX - state.lastX;
      state.offsetY += event.clientY - state.lastY;
      state.lastX = event.clientX;
      state.lastY = event.clientY;
      setTooltip(null);
      draw();
      return;
    }
    const rect = canvasRef.current?.getBoundingClientRect();
    if (!rect) return;
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    const hit = hitTest(x, y);
    setTooltip(hit && hit.name ? { node: hit, x, y } : null);
  };

  const zoomBy = (factor: number) => {
    view.current.scale = Math.min(Math.max(view.current.scale * factor, 0.005), 1);
    draw();
  };

  return (
    <div className="tree-canvas-wrap" ref={wrapRef}>
      <canvas
        ref={canvasRef}
        className="tree-canvas"
        style={{ width: size.width, height: size.height }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={() => (view.current.dragging = false)}
        onPointerCancel={() => (view.current.dragging = false)}
        onPointerLeave={() => setTooltip(null)}
      />
      <div className="tree-canvas-controls">
        <button type="button" className="tree-ctrl-btn" onClick={() => zoomBy(1.3)}>+</button>
        <button type="button" className="tree-ctrl-btn" onClick={() => zoomBy(1 / 1.3)}>−</button>
        <button type="button" className="tree-ctrl-btn" onClick={() => { fit(); draw(); }}>⌂</button>
      </div>
      {tooltip && (
        <div
          className="tree-tooltip"
          style={{
            left: Math.min(tooltip.x + 12, size.width - 340),
            top: tooltip.y > size.height - 120 ? tooltip.y - 80 : tooltip.y + 16,
          }}
        >
          <strong className="tree-tooltip-name">{tooltip.node.name}</strong>
          {tooltip.node.stats && (
            <div className="tree-tooltip-stats">
              {tooltip.node.stats.split("\n").map((line, index) => (
                <span key={index}>{line}</span>
              ))}
            </div>
          )}
          {allocatedNodes.has(tooltip.node.id) && <span className="tree-tooltip-alloc">ALLOCATED</span>}
        </div>
      )}
    </div>
  );
}
