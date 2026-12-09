import passiveIconAtlasUrl from "@/assets/poe2/passive-icons.webp";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { t } from "@/i18n";

/**
 * Passive tree viewer for Path of Exile 2 builds.
 *
 * Kept apart from PassiveTreeCanvas, which is built around PoE1's tree export:
 * its sprite sheets, masteries, cluster jewels and evenly spaced orbits. The PoE2
 * tree has none of that (orbits have their own angle tables, links can curve on
 * any radius) and GGG publishes no web sprite sheets for it. Frames are drawn
 * here; the passive icons inside them come from a sprite atlas that ships with the
 * app (built by scripts/convert-poe2-tree.mjs), drawn once a node is large enough
 * on screen to show one.
 *
 * The data is loaded on demand, so PoE1 players never download it.
 */

/** [id, x, y, type, name, stats, group, extra, out: [targetId, orbit][]] */
type RawNode = [number, number, number, number, string, string, number, NodeExtra | null, Array<[number, number]>];

interface NodeExtra {
  asc?: string;
  ascStart?: boolean;
  /** The icon's cell in the passive icon atlas. */
  i?: number;
}

export interface Poe2TreeData {
  game: "poe2";
  version: string;
  bounds: [number, number, number, number];
  orbitRadii: number[];
  groups: Record<string, { x: number; y: number }>;
  classStarts: Record<string, number>;
  ascendancyStarts: Record<string, number>;
  /** Where each ascendancy's nodes sit, and whether its illustration ships with the app. */
  ascendancies?: Record<string, { cx: number; cy: number; radius: number; art: boolean }>;
  iconAtlas?: { cell: number; columns: number; count: number };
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
  icon?: number;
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
  background: "#070504",
  edge: "rgba(104, 90, 70, 0.4)",
  edgeAllocated: "#e8bb5c",
  glow: "rgba(232, 187, 92, 0.55)",
  node: "#16120d",
  frame: "#5a4c3a",
  frameNotable: "#8a7350",
  frameKeystone: "#7f97ad",
  frameAllocated: "#e8bb5c",
  frameAllocatedInner: "#fff0c4",
  jewel: "#6fb39a",
  classStart: "#b89763",
  hover: "#fff7df",
};

/** Below this on-screen radius a node is a dot: an icon would be a smudge. */
const ICON_MIN_SCREEN_RADIUS = 6;

/** The passive icon atlas, loaded once and shared by every tree on the page. */
let atlasImage: HTMLImageElement | null = null;
let atlasState: "idle" | "loading" | "ready" | "failed" = "idle";

function iconAtlas(): HTMLImageElement | null {
  if (atlasState === "ready") return atlasImage;
  if (atlasState === "idle") {
    atlasState = "loading";
    const image = new Image();
    image.onload = () => {
      atlasImage = image;
      atlasState = "ready";
      requestRedraw();
    };
    image.onerror = () => {
      atlasState = "failed";
    };
    image.src = passiveIconAtlasUrl;
  }
  return null;
}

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
  // The build's ascendancy moves into the empty middle of the tree, as PoB2 shows
  // it; where the data puts it, on the outer ring, it is far from everything else.
  const placement = ascendancy ? tree.ascendancies?.[ascendancy] : undefined;

  for (const raw of tree.nodes) {
    const asc = raw[7]?.asc;
    // Every class's ascendancies ring the tree; only the build's own is relevant.
    if (asc && asc !== ascendancy) continue;
    const iconIndex = raw[7]?.i;
    nodes.set(raw[0], {
      id: raw[0],
      x: asc && placement ? raw[1] - placement.cx : raw[1],
      y: asc && placement ? raw[2] - placement.cy : raw[2],
      type: raw[3],
      name: raw[4],
      stats: raw[5],
      asc,
      icon: iconIndex,
    });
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
  const framed = nodes.filter((node) => allocated.has(node.id));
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

function drawNode(
  context: CanvasRenderingContext2D,
  atlas: Poe2TreeData["iconAtlas"],
  node: TreeNode,
  radius: number,
  allocated: boolean,
  hovered: boolean,
  scale: number,
  pixel: number,
) {
  const { x, y } = node;
  const screenRadius = radius * scale;

  // Zoomed out, a node is a dot: frames and icons would only be noise. The
  // build's nodes keep a minimum size so its path still reads as a chain.
  if (screenRadius < ICON_MIN_SCREEN_RADIUS) {
    const minimum = (allocated ? 3.2 : node.type === TYPE.normal || node.type === TYPE.attribute ? 1.2 : 2) / scale;
    context.beginPath();
    context.arc(x, y, Math.max(radius * 0.8, minimum), 0, Math.PI * 2);
    if (allocated) {
      context.fillStyle = COLOURS.frameAllocated;
    } else if (hovered) {
      context.fillStyle = COLOURS.hover;
    } else if (node.asc) {
      // Over the ascendancy art the usual dim dot would vanish.
      context.fillStyle = "rgba(226, 204, 160, 0.85)";
    } else if (node.type === TYPE.keystone) {
      context.fillStyle = COLOURS.frameKeystone;
    } else if (node.type === TYPE.jewel) {
      context.fillStyle = COLOURS.jewel;
    } else if (node.type === TYPE.notable || node.type === TYPE.classStart) {
      context.fillStyle = COLOURS.frameNotable;
    } else {
      context.fillStyle = COLOURS.frame;
    }
    context.fill();
    if (allocated) {
      context.lineWidth = 1.2 / scale;
      context.strokeStyle = COLOURS.frameAllocatedInner;
      context.stroke();
    }
    return;
  }

  if (node.type === TYPE.jewel) {
    context.beginPath();
    context.moveTo(x, y - radius);
    context.lineTo(x + radius, y);
    context.lineTo(x, y + radius);
    context.lineTo(x - radius, y);
    context.closePath();
    context.fillStyle = allocated ? "#24453a" : COLOURS.node;
    context.fill();
    context.lineWidth = Math.max(5, 1.5 * pixel);
    context.strokeStyle = allocated ? COLOURS.frameAllocated : COLOURS.jewel;
    context.stroke();
    return;
  }

  if (allocated) {
    context.save();
    context.shadowColor = COLOURS.glow;
    context.shadowBlur = 14;
  }

  context.beginPath();
  context.arc(x, y, radius, 0, Math.PI * 2);
  context.fillStyle = COLOURS.node;
  context.fill();
  if (allocated) context.restore();

  // The passive's own icon, once the node is big enough on screen to show it.
  if (node.icon !== undefined && atlas && screenRadius >= ICON_MIN_SCREEN_RADIUS) {
    const image = iconAtlas();
    if (image) {
      const sourceX = (node.icon % atlas.columns) * atlas.cell;
      const sourceY = Math.floor(node.icon / atlas.columns) * atlas.cell;
      context.save();
      context.beginPath();
      context.arc(x, y, radius * 0.86, 0, Math.PI * 2);
      context.clip();
      context.globalAlpha = allocated ? 1 : 0.42;
      context.drawImage(
        image,
        sourceX,
        sourceY,
        atlas.cell,
        atlas.cell,
        x - radius * 0.86,
        y - radius * 0.86,
        radius * 1.72,
        radius * 1.72,
      );
      context.restore();
    }
  }

  const heavy = node.type === TYPE.notable || node.type === TYPE.keystone || node.type === TYPE.classStart;
  let frame: string = COLOURS.frame;
  if (node.type === TYPE.notable) frame = COLOURS.frameNotable;
  if (node.type === TYPE.keystone) frame = COLOURS.frameKeystone;
  if (node.type === TYPE.classStart) frame = COLOURS.classStart;
  if (allocated) frame = COLOURS.frameAllocated;
  if (hovered) frame = COLOURS.hover;

  context.beginPath();
  context.arc(x, y, radius, 0, Math.PI * 2);
  context.lineWidth = Math.max(heavy ? 7 : 4, (heavy ? 2.2 : 1.3) * pixel);
  context.strokeStyle = frame;
  context.stroke();

  // Notables and keystones get the second, outer ring the game gives them.
  if (heavy) {
    context.beginPath();
    context.arc(x, y, radius + Math.max(7, 2.5 * pixel), 0, Math.PI * 2);
    context.lineWidth = Math.max(3, pixel);
    context.strokeStyle = allocated ? COLOURS.frameAllocatedInner : frame;
    context.globalAlpha = 0.55;
    context.stroke();
    context.globalAlpha = 1;
  }
}

/** Redraws every mounted tree once the atlas arrives, coalesced into one frame. */
let redrawScheduled = false;
const redrawListeners = new Set<() => void>();

function requestRedraw() {
  if (redrawScheduled) return;
  redrawScheduled = true;
  requestAnimationFrame(() => {
    redrawScheduled = false;
    for (const listener of redrawListeners) listener();
  });
}

/** Ascendancy illustrations by file slug, bundled by Vite; each loads only when shown. */
const ascendancyArtUrls = import.meta.glob<string>("@/assets/poe2/ascendancies/*.webp", {
  eager: true,
  query: "?url",
  import: "default",
});
const ascendancyArtImages = new Map<string, HTMLImageElement | null>();

function ascendancySlug(name: string) {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

function ascendancyArt(name: string | undefined): HTMLImageElement | null {
  if (!name) return null;
  const slug = ascendancySlug(name);
  if (ascendancyArtImages.has(slug)) {
    const image = ascendancyArtImages.get(slug)!;
    return image?.complete && image.naturalWidth > 0 ? image : null;
  }
  const url = Object.entries(ascendancyArtUrls).find(([path]) => path.endsWith(`/${slug}.webp`))?.[1];
  if (!url) {
    ascendancyArtImages.set(slug, null);
    return null;
  }
  const image = new Image();
  image.onload = () => requestRedraw();
  image.src = url;
  ascendancyArtImages.set(slug, image);
  return null;
}

/** The ascendancy's illustration in a gold-rimmed circle, under its nodes. */
function drawAscendancyBackdrop(
  context: CanvasRenderingContext2D,
  info: { radius: number },
  art: HTMLImageElement | null,
  pixel: number,
) {
  const radius = info.radius + 150;
  context.save();
  context.beginPath();
  context.arc(0, 0, radius, 0, Math.PI * 2);
  context.fillStyle = "#0d0a07";
  context.fill();
  if (art) {
    context.clip();
    context.globalAlpha = 0.5;
    context.drawImage(art, -radius, -radius, radius * 2, radius * 2);
    context.globalAlpha = 1;
    // Darken the edge so nodes near the rim stay readable.
    const shade = context.createRadialGradient(0, 0, radius * 0.55, 0, 0, radius);
    shade.addColorStop(0, "rgba(7, 5, 4, 0)");
    shade.addColorStop(1, "rgba(7, 5, 4, 0.85)");
    context.fillStyle = shade;
    context.fillRect(-radius, -radius, radius * 2, radius * 2);
  }
  context.restore();
  context.beginPath();
  context.arc(0, 0, radius, 0, Math.PI * 2);
  context.lineWidth = Math.max(10, 2.5 * pixel);
  context.strokeStyle = "rgba(200, 160, 90, 0.75)";
  context.stroke();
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
  const ascendancyInfo = ascendancy ? tree.ascendancies?.[ascendancy] : undefined;
  const hoveredRef = useRef<number | null>(null);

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
    const vignette = context.createRadialGradient(
      size.width / 2, size.height / 2, Math.min(size.width, size.height) * 0.1,
      size.width / 2, size.height / 2, Math.max(size.width, size.height) * 0.75,
    );
    vignette.addColorStop(0, "rgba(60, 44, 24, 0.35)");
    vignette.addColorStop(1, "rgba(0, 0, 0, 0)");
    context.fillStyle = vignette;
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

    if (ascendancyInfo) drawAscendancyBackdrop(context, ascendancyInfo, ascendancyArt(ascendancy), pixel);

    // Allocated links glow; everything else stays quiet so the build's path reads first.
    context.strokeStyle = COLOURS.edge;
    context.lineWidth = Math.max(5, 1.2 * pixel);
    for (const edge of graph.edges) {
      if (!(allocatedNodes.has(edge.from.id) && allocatedNodes.has(edge.to.id))) strokeEdge(edge);
    }

    context.save();
    context.strokeStyle = COLOURS.edgeAllocated;
    context.shadowColor = COLOURS.glow;
    context.shadowBlur = 10;
    context.lineWidth = Math.max(10, 3 * pixel);
    for (const edge of graph.edges) {
      if (allocatedNodes.has(edge.from.id) && allocatedNodes.has(edge.to.id)) strokeEdge(edge);
    }
    context.restore();

    const viewLeft = state.centreX - (size.width / 2 + state.offsetX) / state.scale;
    const viewTop = state.centreY - (size.height / 2 + state.offsetY) / state.scale;
    const viewRight = viewLeft + size.width / state.scale;
    const viewBottom = viewTop + size.height / state.scale;
    const hovered = hoveredRef.current;

    for (const node of graph.nodes) {
      const radius = RADIUS[node.type] ?? 22;
      if (node.x + radius < viewLeft || node.x - radius > viewRight) continue;
      if (node.y + radius < viewTop || node.y - radius > viewBottom) continue;
      drawNode(context, tree.iconAtlas, node, radius, allocatedNodes.has(node.id), node.id === hovered, state.scale, pixel);
    }

    // Class names on the start nodes, so the tree can be read without hovering.
    if (state.scale > 0.1) {
      context.fillStyle = "rgba(233, 214, 178, 0.85)";
      context.font = `${Math.round(13 * pixel)}px Georgia, serif`;
      context.textAlign = "center";
      for (const [className, nodeId] of Object.entries(tree.classStarts)) {
        const node = graph.nodes.find((entry) => entry.id === nodeId);
        if (!node) continue;
        const sharing = Object.entries(tree.classStarts).filter(([, id]) => id === nodeId).map(([name]) => name);
        if (sharing[0] !== className) continue;
        context.fillText(sharing.join(" · "), node.x, node.y - (RADIUS[TYPE.classStart] + 18 * pixel));
      }
    }

    context.restore();
  }, [graph, allocatedNodes, size.width, size.height, tree.orbitRadii, tree.classStarts, tree.iconAtlas, ascendancy, ascendancyInfo]);

  useEffect(() => {
    fit();
    draw();
  }, [fit, draw]);

  const drawRef = useRef(draw);
  drawRef.current = draw;

  useEffect(() => {
    const listener = () => drawRef.current();
    redrawListeners.add(listener);
    return () => {
      redrawListeners.delete(listener);
    };
  }, []);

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
    const hoveredId = hit?.id ?? null;
    if (hoveredRef.current !== hoveredId) {
      hoveredRef.current = hoveredId;
      draw();
    }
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
