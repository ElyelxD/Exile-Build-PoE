import passiveIconAtlasUrl from "@/assets/poe2/passive-icons.webp";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { t } from "@/i18n";

/**
 * Passive tree viewer for Path of Exile 2 builds.
 *
 * Kept apart from PassiveTreeCanvas, which is built around PoE1's tree export:
 * its sprite sheets, masteries, cluster jewels and evenly spaced orbits. The PoE2
 * tree has none of that (orbits have their own angle tables, links can curve on
 * any radius) and GGG publishes no web sprite sheets for it. Everything drawn here
 * ships with the app: the passive icons in one atlas
 * (scripts/convert-poe2-tree.mjs), and the frames, jewels, class art and centre
 * ring taken from PoB2's textures (scripts/extract-poe2-tree-art.py), at the
 * sizes PoB2 uses. Zoomed out, nodes are dots.
 *
 * The data is loaded on demand, so PoE1 players never download it.
 */

/** [id, x, y, type, name, stats, group, extra, out: [targetId, orbit][]] */
type RawNode = [number, number, number, number, string, string, number, NodeExtra | null, Array<[number, number]>];

interface NodeExtra {
  asc?: string;
  ascStart?: boolean;
  /** A socket granted by a jewel or an anoint: drawn only when the build has it. */
  sin?: boolean;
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
  /** Where each ascendancy's nodes sit, and the class it belongs to. */
  ascendancies?: Record<string, { cx: number; cy: number; radius: number; class?: string }>;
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
  ascStart?: boolean;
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

/**
 * Half sizes in tree units, as PoB2 draws them (PassiveTree:GetNodeTargetSize):
 * the passive's icon, and the frame around it.
 */
interface NodeLook {
  icon: number;
  frame: number;
  /** Frame sprite family in src/assets/poe2/tree-art/frames. */
  sprite: string;
}

function lookOf(node: TreeNode): NodeLook {
  if (node.asc) {
    if (node.ascStart) return { icon: 0, frame: 50, sprite: "" };
    return node.type === TYPE.notable
      ? { icon: 54, frame: 100, sprite: "asc-large" }
      : { icon: 37, frame: 80, sprite: "asc-small" };
  }
  switch (node.type) {
    case TYPE.notable:
      return { icon: 54, frame: 80, sprite: "notable" };
    case TYPE.keystone:
      return { icon: 82, frame: 120, sprite: "keystone" };
    case TYPE.jewel:
      return { icon: 0, frame: 76, sprite: "jewel" };
    case TYPE.classStart:
      return { icon: 0, frame: 110, sprite: "" };
    default:
      return { icon: 37, frame: 54, sprite: "normal" };
  }
}

const COLOURS = {
  background: "#0b0907",
  edgeShadow: "rgba(0, 0, 0, 0.55)",
  edge: "#4b4134",
  edgeHighlight: "rgba(150, 132, 104, 0.35)",
  edgeAllocated: "#c99a45",
  edgeAllocatedCore: "#ffe7a8",
  glow: "rgba(240, 190, 90, 0.6)",
  dot: "#6d5f4b",
  dotNotable: "#9c8661",
  dotKeystone: "#8aa2b8",
  dotJewel: "#7fb0c9",
  dotAllocated: "#f0c15f",
  dotAllocatedRim: "#fff0c4",
  hover: "#fff7df",
};

/** Below this on-screen half size a node is a dot: frames and icons would be a smudge. */
const DETAIL_MIN_SCREEN = 7;

let cachedTree: Promise<Poe2TreeData> | null = null;

export function loadPoe2Tree(): Promise<Poe2TreeData> {
  cachedTree ??= import("@/data/poe2/tree.json").then((module) => module.default as unknown as Poe2TreeData);
  return cachedTree;
}

/** What a filled jewel socket holds, so the socket can show that jewel. */
export interface Poe2SocketJewel {
  name?: string;
  baseType?: string;
  rarity?: string;
}

interface Props {
  allocatedNodes: Set<number>;
  /** The build's class, whose art fills the middle of the tree before it ascends. */
  className?: string;
  /** The build's ascendancy. Other ascendancies are left out of the drawing. */
  ascendancy?: string;
  /** Jewels in the build's sockets, by node id. */
  sockets?: Map<number, Poe2SocketJewel>;
  height?: number;
}

export function Poe2TreeCanvas({ allocatedNodes, className, ascendancy, sockets, height: fixedHeight }: Props) {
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

  return (
    <Poe2TreeView
      tree={tree}
      allocatedNodes={allocatedNodes}
      className={className}
      ascendancy={ascendancy}
      sockets={sockets}
      height={fixedHeight}
    />
  );
}

function buildGraph(tree: Poe2TreeData, allocated: Set<number>, ascendancy?: string) {
  const nodes = new Map<number, TreeNode>();
  // The build's ascendancy moves into the empty middle of the tree, over its art;
  // where the data puts it, on the outer ring, it is far from everything else.
  const placement = ascendancy ? tree.ascendancies?.[ascendancy] : undefined;

  for (const raw of tree.nodes) {
    const asc = raw[7]?.asc;
    // Every class's ascendancies ring the tree; only the build's own is relevant.
    if (asc && asc !== ascendancy) continue;
    if (raw[7]?.sin && !allocated.has(raw[0])) continue;
    nodes.set(raw[0], {
      id: raw[0],
      x: asc && placement ? raw[1] - placement.cx : raw[1],
      y: asc && placement ? raw[2] - placement.cy : raw[2],
      type: raw[3],
      name: raw[4],
      stats: raw[5],
      asc,
      ascStart: raw[7]?.ascStart,
      icon: raw[7]?.i,
    });
  }

  const edges: Edge[] = [];
  for (const raw of tree.nodes) {
    const from = nodes.get(raw[0]);
    if (!from) continue;
    for (const [targetId, orbit] of raw[8]) {
      const to = nodes.get(targetId);
      if (!to) continue;
      // The link from the class start to the ascendancy would cut across the art.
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

/* ── Art ─────────────────────────────────────────────────────────────────── */

/** Redraws every mounted tree once an image arrives, coalesced into one frame. */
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

/**
 * The tree's frames and class art, extracted from PoB2's textures by
 * scripts/extract-poe2-tree-art.py and bundled by Vite. Each image loads the
 * first time it is drawn and is shared by every tree on the page.
 */
const treeArtUrls = import.meta.glob<string>("@/assets/poe2/tree-art/**/*.webp", {
  eager: true,
  query: "?url",
  import: "default",
});
const artBySlug = new Map<string, string>();
for (const [path, url] of Object.entries(treeArtUrls)) {
  const slug = path.split("/tree-art/")[1]?.replace(/\.webp$/, "");
  if (slug) artBySlug.set(slug, url);
}
const images = new Map<string, HTMLImageElement | null>();

function loadImage(key: string, url: string | undefined): HTMLImageElement | null {
  const known = images.get(key);
  if (known !== undefined) return known?.complete && known.naturalWidth > 0 ? known : null;
  if (!url) {
    images.set(key, null);
    return null;
  }
  const image = new Image();
  image.onload = () => requestRedraw();
  image.onerror = () => images.set(key, null);
  image.src = url;
  images.set(key, image);
  return null;
}

/** "frames/notable-alloc", "classes/spirit-walker", "bg-tree"… */
function art(slug: string): HTMLImageElement | null {
  return loadImage(slug, artBySlug.get(slug));
}

function nameSlug(name: string) {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

function iconAtlas(): HTMLImageElement | null {
  return loadImage("passive-icons", passiveIconAtlasUrl);
}

/** A faint stone grain under the tree, so the backdrop is not a flat black. */
let grain: CanvasPattern | null | undefined;

function grainPattern(context: CanvasRenderingContext2D): CanvasPattern | null {
  if (grain !== undefined) return grain;
  const tile = document.createElement("canvas");
  tile.width = 192;
  tile.height = 192;
  const tileContext = tile.getContext("2d");
  if (!tileContext) return (grain = null);
  const pixels = tileContext.createImageData(192, 192);
  let seed = 7;
  for (let index = 0; index < pixels.data.length; index += 4) {
    seed = (seed * 16807) % 2147483647;
    const value = 18 + (seed % 22);
    pixels.data[index] = value + 6;
    pixels.data[index + 1] = value + 2;
    pixels.data[index + 2] = value - 3;
    pixels.data[index + 3] = 255;
  }
  tileContext.putImageData(pixels, 0, 0);
  grain = context.createPattern(tile, "repeat");
  return grain;
}

/* ── Drawing ─────────────────────────────────────────────────────────────── */

function drawSprite(context: CanvasRenderingContext2D, image: HTMLImageElement, x: number, y: number, half: number) {
  context.drawImage(image, x - half, y - half, half * 2, half * 2);
}

/** Zoomed out, a node is a dot; the build's nodes keep a size so its path reads. */
function drawDot(context: CanvasRenderingContext2D, node: TreeNode, look: NodeLook, allocated: boolean, hovered: boolean, scale: number) {
  const minimum = (allocated ? 3.2 : node.type === TYPE.normal || node.type === TYPE.attribute ? 1.2 : 2) / scale;
  context.beginPath();
  context.arc(node.x, node.y, Math.max(look.frame * 0.55, minimum), 0, Math.PI * 2);
  if (allocated) context.fillStyle = COLOURS.dotAllocated;
  else if (hovered) context.fillStyle = COLOURS.hover;
  else if (node.asc) context.fillStyle = "rgba(226, 204, 160, 0.85)";
  else if (node.type === TYPE.keystone) context.fillStyle = COLOURS.dotKeystone;
  else if (node.type === TYPE.jewel) context.fillStyle = COLOURS.dotJewel;
  else if (node.type === TYPE.notable || node.type === TYPE.classStart) context.fillStyle = COLOURS.dotNotable;
  else context.fillStyle = COLOURS.dot;
  context.fill();
  if (allocated) {
    context.lineWidth = 1.2 / scale;
    context.strokeStyle = COLOURS.dotAllocatedRim;
    context.stroke();
  }
}

function jewelArt(jewel: Poe2SocketJewel | undefined): HTMLImageElement | null {
  if (!jewel) return null;
  // Uniques with their own art (Megalomaniac, From Nothing…), else the base gem.
  if (jewel.rarity?.toUpperCase() === "UNIQUE" && jewel.name && artBySlug.has(`jewels/${nameSlug(jewel.name)}`)) {
    return art(`jewels/${nameSlug(jewel.name)}`);
  }
  const base = jewel.baseType ?? jewel.name ?? "";
  const match = [...artBySlug.keys()]
    .filter((key) => key.startsWith("jewels/"))
    .sort((a, b) => b.length - a.length)
    .find((key) => nameSlug(base).includes(key.slice("jewels/".length)));
  return match ? art(match) : null;
}

function drawNode(
  context: CanvasRenderingContext2D,
  atlas: Poe2TreeData["iconAtlas"],
  node: TreeNode,
  look: NodeLook,
  allocated: boolean,
  hovered: boolean,
  ownStart: boolean,
  jewel: Poe2SocketJewel | undefined,
  scale: number,
) {
  const { x, y } = node;
  if (look.frame * scale < DETAIL_MIN_SCREEN) {
    drawDot(context, node, look, allocated, hovered, scale);
    return;
  }

  if (node.type === TYPE.classStart) {
    const start = art("start-node");
    if (start) {
      context.globalAlpha = ownStart ? 1 : 0.55;
      drawSprite(context, start, x, y, look.frame);
      context.globalAlpha = 1;
    }
    return;
  }

  if (node.ascStart) {
    const middle = art("asc-middle");
    if (middle) drawSprite(context, middle, x, y, look.frame);
    return;
  }

  const state = allocated ? "alloc" : hovered ? "path" : "unalloc";

  if (node.type === TYPE.jewel) {
    const frame = art(`frames/jewel-${state}`);
    if (frame) drawSprite(context, frame, x, y, look.frame);
    const gem = allocated ? jewelArt(jewel) : null;
    if (gem) drawSprite(context, gem, x, y, look.frame);
    return;
  }

  // The build's nodes glow a little, as they do in game.
  if (allocated) {
    const glow = context.createRadialGradient(x, y, look.icon * 0.6, x, y, look.frame * 1.35);
    glow.addColorStop(0, "rgba(255, 205, 110, 0.35)");
    glow.addColorStop(1, "rgba(255, 205, 110, 0)");
    context.fillStyle = glow;
    context.fillRect(x - look.frame * 1.35, y - look.frame * 1.35, look.frame * 2.7, look.frame * 2.7);
  }

  // The passive's icon, dimmed until it is taken (PoB2 halves its brightness).
  const image = iconAtlas();
  if (node.icon !== undefined && atlas && image) {
    const sourceX = (node.icon % atlas.columns) * atlas.cell;
    const sourceY = Math.floor(node.icon / atlas.columns) * atlas.cell;
    context.save();
    context.beginPath();
    context.arc(x, y, look.icon, 0, Math.PI * 2);
    context.clip();
    context.fillStyle = "#0a0806";
    context.fill();
    context.globalAlpha = allocated || hovered ? 1 : 0.5;
    context.drawImage(image, sourceX, sourceY, atlas.cell, atlas.cell, x - look.icon, y - look.icon, look.icon * 2, look.icon * 2);
    context.restore();
  }

  const frame = art(`frames/${look.sprite}-${state}`);
  if (frame) drawSprite(context, frame, x, y, look.frame);
}

/**
 * The middle of the tree, as PoB2 draws it: the class's round art (its
 * ascendancy's, once ascended), the ornate ring around it, and the ring's gold
 * mark turned towards the class's start node.
 */
function drawCentre(
  context: CanvasRenderingContext2D,
  portrait: HTMLImageElement | null,
  startAngle: number | undefined,
) {
  if (portrait) {
    context.save();
    context.beginPath();
    context.arc(0, 0, 1500, 0, Math.PI * 2);
    context.clip();
    context.drawImage(portrait, -1500, -1500, 3000, 3000);
    // Ascendancy nodes sit over the art: keep it under them, quieter at the rim.
    const shade = context.createRadialGradient(0, 0, 500, 0, 0, 1500);
    shade.addColorStop(0, "rgba(8, 6, 4, 0.18)");
    shade.addColorStop(1, "rgba(8, 6, 4, 0.7)");
    context.fillStyle = shade;
    context.fillRect(-1500, -1500, 3000, 3000);
    context.restore();
  }
  const active = art("bg-tree-active");
  if (active && startAngle !== undefined) {
    context.save();
    context.rotate(Math.PI / 2 + startAngle);
    context.drawImage(active, -2000, -2000, 4000, 4000);
    context.restore();
  }
  const ring = art("bg-tree");
  if (ring) context.drawImage(ring, -2000, -2000, 4000, 4000);
}

function Poe2TreeView({
  tree,
  allocatedNodes: allocatedInput,
  className,
  ascendancy,
  sockets: socketsInput,
  height: fixedHeight,
}: {
  tree: Poe2TreeData;
  allocatedNodes: Set<number>;
  className?: string;
  ascendancy?: string;
  sockets?: Map<number, Poe2SocketJewel>;
  height?: number;
}) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [size, setSize] = useState({ width: 720, height: fixedHeight ?? 520 });
  const [tooltip, setTooltip] = useState<{ node: TreeNode; x: number; y: number } | null>(null);
  /** Screen position = (world - centre) * scale + screen centre + offset. */
  const view = useRef({ centreX: 0, centreY: 0, scale: 0.05, offsetX: 0, offsetY: 0, dragging: false, lastX: 0, lastY: 0 });

  // Callers rebuild the set and map on every render; keyed by content, the view
  // keeps its pan and zoom until the build's tree really changes.
  const allocatedKey = [...allocatedInput].sort((a, b) => a - b).join(",");
  const allocatedNodes = useMemo(() => allocatedInput, [allocatedKey]);
  const graph = useMemo(() => buildGraph(tree, allocatedNodes, ascendancy), [tree, allocatedNodes, ascendancy]);
  const socketsKey = socketsInput ? JSON.stringify([...socketsInput]) : "";
  const sockets = useMemo(() => socketsInput, [socketsKey]);
  const ascendancyInfo = ascendancy ? tree.ascendancies?.[ascendancy] : undefined;
  // Before ascending, or with an unknown ascendancy, the class's own art shows.
  const ownClass = (className && tree.classStarts[className] !== undefined ? className : undefined) ?? ascendancyInfo?.class;
  const portraitSlug = ascendancyInfo && ascendancy ? nameSlug(ascendancy) : ownClass ? nameSlug(ownClass) : undefined;
  const ownStartId = ownClass ? tree.classStarts[ownClass] : undefined;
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
    const pattern = grainPattern(context);
    if (pattern) {
      context.globalAlpha = 0.5;
      context.fillStyle = pattern;
      context.fillRect(0, 0, size.width, size.height);
      context.globalAlpha = 1;
    }
    const vignette = context.createRadialGradient(
      size.width / 2, size.height / 2, Math.min(size.width, size.height) * 0.15,
      size.width / 2, size.height / 2, Math.max(size.width, size.height) * 0.75,
    );
    vignette.addColorStop(0, "rgba(70, 52, 30, 0.22)");
    vignette.addColorStop(1, "rgba(0, 0, 0, 0.55)");
    context.fillStyle = vignette;
    context.fillRect(0, 0, size.width, size.height);

    const state = view.current;
    context.save();
    context.translate(size.width / 2 + state.offsetX, size.height / 2 + state.offsetY);
    context.scale(state.scale, state.scale);
    context.translate(-state.centreX, -state.centreY);

    const pixel = 1 / state.scale;
    context.lineCap = "round";

    const traceEdge = (edge: Edge) => {
      const { from, to, orbit } = edge;
      const radius = tree.orbitRadii[Math.abs(orbit)] ?? 0;
      const half = Math.hypot(to.x - from.x, to.y - from.y) / 2;
      context.moveTo(from.x, from.y);
      if (orbit === 0 || radius <= half) {
        context.lineTo(to.x, to.y);
        return;
      }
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
      let sweep = Math.atan2(to.y - centreY, to.x - centreX) - start;
      while (sweep > Math.PI) sweep -= 2 * Math.PI;
      while (sweep < -Math.PI) sweep += 2 * Math.PI;
      context.arc(centreX, centreY, radius, start, start + sweep, sweep < 0);
    };
    /** One path per style: thousands of links stroke in a few calls. */
    const strokeEdges = (edges: Edge[], width: number, colour: string) => {
      context.beginPath();
      for (const edge of edges) traceEdge(edge);
      context.lineWidth = width;
      context.strokeStyle = colour;
      context.stroke();
    };

    const ownStart = ownStartId !== undefined ? graph.nodes.find((node) => node.id === ownStartId) : undefined;
    drawCentre(
      context,
      portraitSlug ? art(`classes/${portraitSlug}`) : null,
      ownStart ? Math.atan2(ownStart.y, ownStart.x) : undefined,
    );

    const taken: Edge[] = [];
    const open: Edge[] = [];
    for (const edge of graph.edges) {
      (allocatedNodes.has(edge.from.id) && allocatedNodes.has(edge.to.id) ? taken : open).push(edge);
    }
    // Links as the game draws them: a dark bed, the stone line, a faint top light.
    strokeEdges(open, Math.max(20, 2.2 * pixel), COLOURS.edgeShadow);
    strokeEdges(open, Math.max(11, 1.2 * pixel), COLOURS.edge);
    if (state.scale > 0.06) strokeEdges(open, 3, COLOURS.edgeHighlight);

    context.save();
    context.shadowColor = COLOURS.glow;
    context.shadowBlur = 12;
    strokeEdges(taken, Math.max(22, 3.4 * pixel), "rgba(40, 26, 8, 0.85)");
    context.restore();
    strokeEdges(taken, Math.max(14, 2.4 * pixel), COLOURS.edgeAllocated);
    strokeEdges(taken, Math.max(4, 0.8 * pixel), COLOURS.edgeAllocatedCore);

    const viewLeft = state.centreX - (size.width / 2 + state.offsetX) / state.scale;
    const viewTop = state.centreY - (size.height / 2 + state.offsetY) / state.scale;
    const viewRight = viewLeft + size.width / state.scale;
    const viewBottom = viewTop + size.height / state.scale;
    const hovered = hoveredRef.current;

    for (const node of graph.nodes) {
      const look = lookOf(node);
      const reach = look.frame * 1.4;
      if (node.x + reach < viewLeft || node.x - reach > viewRight) continue;
      if (node.y + reach < viewTop || node.y - reach > viewBottom) continue;
      drawNode(
        context,
        tree.iconAtlas,
        node,
        look,
        allocatedNodes.has(node.id),
        node.id === hovered,
        node.id === ownStartId,
        sockets?.get(node.id),
        state.scale,
      );
    }

    // Class names over the start nodes, so the tree can be read without hovering.
    if (state.scale > 0.04) {
      context.textAlign = "center";
      context.font = `${Math.round(Math.max(60, 13 * pixel))}px Georgia, serif`;
      const seen = new Set<number>();
      for (const nodeId of Object.values(tree.classStarts)) {
        if (seen.has(nodeId)) continue;
        seen.add(nodeId);
        const node = graph.nodes.find((entry) => entry.id === nodeId);
        if (!node) continue;
        const names = Object.entries(tree.classStarts).filter(([, id]) => id === nodeId).map(([name]) => name);
        const label = names.join(" · ");
        const labelY = node.y - (lookOf(node).frame + Math.max(30, 10 * pixel));
        context.lineWidth = Math.max(14, 3 * pixel);
        context.strokeStyle = "rgba(0, 0, 0, 0.8)";
        context.strokeText(label, node.x, labelY);
        context.fillStyle = nodeId === ownStartId ? "#f3d48e" : "rgba(233, 214, 178, 0.75)";
        context.fillText(label, node.x, labelY);
      }
    }

    context.restore();
  }, [graph, allocatedNodes, size.width, size.height, tree.orbitRadii, tree.classStarts, tree.iconAtlas, portraitSlug, ownStartId, sockets]);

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
    const reach = Math.max(60, 10 / state.scale);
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
      {(ownClass || ascendancy) && (
        <div className="tree-class-badge">
          {portraitSlug && artBySlug.has(`classes/${portraitSlug}`) && (
            <img src={artBySlug.get(`classes/${portraitSlug}`)} alt="" />
          )}
          <div>
            <strong>{ascendancyInfo ? ascendancy : ownClass}</strong>
            {ascendancyInfo && ownClass && <span>{ownClass}</span>}
          </div>
        </div>
      )}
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
