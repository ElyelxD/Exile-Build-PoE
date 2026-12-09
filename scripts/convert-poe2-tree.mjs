#!/usr/bin/env node
/**
 * Converts the Path of Exile 2 passive tree that Path of Building for PoE2 ships
 * (src/TreeData/<version>/tree.json) into the compact format Poe2TreeCanvas reads.
 *
 * GGG publishes no official PoE2 tree export, so PoB2's copy, which it regenerates
 * from the game files on every patch, is the source.
 *
 * Passive icons: PoB2 ships them as DDS, which a browser cannot draw. poe2db
 * mirrors the game's art as WebP under the same paths, so each distinct icon is
 * fetched from there once, and ffmpeg packs them into one sprite atlas that ships
 * with the app: the tree then needs no network and makes one image request.
 *
 * Usage:
 *   node scripts/convert-poe2-tree.mjs [--version 0_5]
 *
 * Needs: ffmpeg on PATH (with libwebp), for the atlas.
 *
 * Ascendancies: the game shows the ascendancy tree on its own screen, over the
 * ascendancy's illustration. The app draws it in the empty middle of the tree
 * instead, so each one gets its centre and radius here, and its illustration is
 * found through its poe2db page (the art's file name often follows the class's
 * development name: Spirit Walker's is "Wildspeaker") and shipped with the app.
 *
 * Writes: src/data/poe2/tree.json, src/assets/poe2/passive-icons.webp,
 *         src/assets/poe2/ascendancies/<name>.webp
 *
 * Tree data and art (c) Grinding Gear Games.
 */

import { execFileSync } from "child_process";
import { existsSync, mkdirSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join, resolve } from "path";
import { fileURLToPath } from "url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const OUT_PATH = resolve(__dirname, "../src/data/poe2/tree.json");
const POB2_TREE_URL = (version) =>
  `https://raw.githubusercontent.com/PathOfBuildingCommunity/PathOfBuilding-PoE2/dev/src/TreeData/${version}/tree.json`;

const ATLAS_PATH = resolve(__dirname, "../src/assets/poe2/passive-icons.webp");
const ART_CDN = "https://cdn.poe2db.tw/image";
const ASCENDANCY_ART_DIR = resolve(__dirname, "../src/assets/poe2/ascendancies");
const ASCENDANCY_ART_SIZE = 768;
/** Atlas cell size and width, in icons. Read by Poe2TreeCanvas from tree.json. */
const ATLAS_CELL = 64;
const ATLAS_COLUMNS = 24;

/** Passive art paths land in a shipped file and become URLs: plain paths only. */
const SAFE_ART = /^Art\/2DArt\/[A-Za-z0-9_/ -]{1,160}$/;

/** Connection orbit PoB2 uses for links it never draws. */
const HIDDEN_CONNECTION = 2147483647;

/** Node types, shared with Poe2TreeCanvas. */
const TYPE = { normal: 0, notable: 1, keystone: 2, jewel: 4, classStart: 5, ascendancy: 6, attribute: 7 };

/**
 * Downloads each icon (cached between runs) and tiles them, in index order, into
 * one WebP. A missing icon leaves its cell transparent rather than failing the run.
 */
async function buildIconAtlas(iconPaths) {
  const cacheDir = join(tmpdir(), "exile-build-poe-poe2-passive-icons");
  const frameDir = join(cacheDir, "frames");
  mkdirSync(frameDir, { recursive: true });

  let missing = 0;
  const queue = iconPaths.map((path, index) => ({ path, index }));
  const worker = async () => {
    for (let job = queue.shift(); job; job = queue.shift()) {
      const frame = join(frameDir, `${String(job.index).padStart(4, "0")}.webp`);
      const cached = join(cacheDir, `${job.path.replace(/[^A-Za-z0-9]+/g, "_")}.webp`);
      if (!existsSync(cached)) {
        const response = await fetch(`${ART_CDN}/${encodeURI(job.path)}.webp`);
        if (response.ok) writeFileSync(cached, Buffer.from(await response.arrayBuffer()));
      }
      if (existsSync(cached)) {
        // Normalise every icon to one transparent square cell.
        execFileSync("ffmpeg", [
          "-v", "error", "-y", "-i", cached,
          "-vf", `scale=${ATLAS_CELL}:${ATLAS_CELL}:force_original_aspect_ratio=decrease,format=rgba,` +
            `pad=${ATLAS_CELL}:${ATLAS_CELL}:(ow-iw)/2:(oh-ih)/2:color=0x00000000`,
          "-c:v", "png", "-f", "image2", frame.replace(/\.webp$/, ".png"),
        ]);
      } else {
        missing++;
        execFileSync("ffmpeg", [
          "-v", "error", "-y", "-f", "lavfi", "-i", `color=c=0x00000000:s=${ATLAS_CELL}x${ATLAS_CELL},format=rgba`,
          "-frames:v", "1", "-c:v", "png", "-f", "image2", frame.replace(/\.webp$/, ".png"),
        ]);
      }
    }
  };
  // A handful at a time: poe2db is a community site.
  await Promise.all(Array.from({ length: 4 }, worker));

  const rows = Math.ceil(iconPaths.length / ATLAS_COLUMNS);
  mkdirSync(dirname(ATLAS_PATH), { recursive: true });
  execFileSync("ffmpeg", [
    "-v", "error", "-y", "-framerate", "1", "-i", join(frameDir, "%04d.png"),
    "-vf", `tile=${ATLAS_COLUMNS}x${rows}:color=0x00000000`,
    "-frames:v", "1", "-c:v", "libwebp", "-lossless", "0", "-quality", "88", "-pix_fmt", "yuva420p", ATLAS_PATH,
  ]);
  return { missing, rows };
}

/** "Spirit Walker" → "spirit-walker": the art's file name in the app. */
export function ascendancySlug(name) {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

/** Finds each ascendancy's illustration on its poe2db page and stores it resized. */
async function fetchAscendancyArt(names) {
  mkdirSync(ASCENDANCY_ART_DIR, { recursive: true });
  const found = [];
  for (const name of names) {
    const page = await fetch(`https://poe2db.tw/us/${encodeURIComponent(name.replace(/ /g, "_"))}`);
    const html = page.ok ? await page.text() : "";
    const art = html.match(/Art\/2DArt\/BaseClassIllustrations\/([A-Za-z0-9_]+)\.webp/)?.[1];
    if (!art) {
      console.warn(`  no illustration found for ${name}`);
      continue;
    }
    const response = await fetch(`${ART_CDN}/Art/2DArt/BaseClassIllustrations/${art}.webp`);
    if (!response.ok) {
      console.warn(`  ${name}: ${art} → ${response.status}`);
      continue;
    }
    const source = join(tmpdir(), `exile-build-poe-asc-${art}.webp`);
    writeFileSync(source, Buffer.from(await response.arrayBuffer()));
    execFileSync("ffmpeg", [
      "-v", "error", "-y", "-i", source,
      "-vf", `scale=${ASCENDANCY_ART_SIZE}:${ASCENDANCY_ART_SIZE}:force_original_aspect_ratio=increase,` +
        `crop=${ASCENDANCY_ART_SIZE}:${ASCENDANCY_ART_SIZE}`,
      "-c:v", "libwebp", "-quality", "80", join(ASCENDANCY_ART_DIR, `${ascendancySlug(name)}.webp`),
    ]);
    found.push(name);
    await new Promise((done) => setTimeout(done, 300));
  }
  return found;
}

function argValue(name, fallback) {
  const index = process.argv.indexOf(name);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

function round(value) {
  return Math.round(value * 100) / 100;
}

/** Node names and stats end up on screen: plain strings only, no markup. */
function cleanText(value) {
  return typeof value === "string" ? value.replace(/[<>]/g, "").trim() : "";
}

function nodeType(node) {
  if (node.classesStart) return TYPE.classStart;
  if (node.isKeystone) return TYPE.keystone;
  if (node.isNotable) return TYPE.notable;
  if (node.isJewelSocket) return TYPE.jewel;
  if (node.ascendancyName) return TYPE.ascendancy;
  if (node.isAttribute) return TYPE.attribute;
  return TYPE.normal;
}

async function main() {
  const version = argValue("--version", "0_5");
  if (!/^\d+_\d+$/.test(version)) throw new Error(`Invalid tree version: ${version}`);

  const response = await fetch(POB2_TREE_URL(version));
  if (!response.ok) throw new Error(`Fetch failed for ${version}: ${response.status}`);
  const source = JSON.parse(await response.text());

  const { orbitRadii, orbitAnglesByOrbit } = source.constants;
  // Nodes share icons (every "+5 to any Attribute" looks the same): store each path
  // once; extra.i is the icon's cell in the atlas.
  const iconPaths = [];
  const iconIndex = new Map();
  const iconFor = (dds) => {
    const path = (dds ?? "").replace(/\.dds$/i, "");
    if (!SAFE_ART.test(path)) return undefined;
    if (!iconIndex.has(path)) {
      iconIndex.set(path, iconPaths.length);
      iconPaths.push(path);
    }
    return iconIndex.get(path);
  };
  let withIcon = 0;
  // PoB2 numbers groups from 1; the array is 0-based.
  const groupOf = (id) => source.groups[id - 1];

  const nodes = [];
  const classStarts = {};
  const ascendancyStarts = {};
  let skipped = 0;

  for (const [key, node] of Object.entries(source.nodes)) {
    const id = Number(node.skill ?? key);
    const group = groupOf(node.group);

    // Decorative mastery art: no stats, never allocated.
    if (!Number.isInteger(id) || !group || node.isOnlyImage) {
      skipped++;
      continue;
    }

    const radius = orbitRadii[node.orbit] ?? 0;
    const angle = orbitAnglesByOrbit[node.orbit]?.[node.orbitIndex] ?? 0;
    const x = round(group.x + radius * Math.sin(angle));
    const y = round(group.y - radius * Math.cos(angle));

    const extra = {};
    const icon = iconFor(node.icon);
    if (icon !== undefined) {
      extra.i = icon;
      withIcon++;
    }
    if (node.ascendancyName) extra.asc = cleanText(node.ascendancyName);
    if (node.isAscendancyStart) {
      extra.ascStart = true;
      ascendancyStarts[cleanText(node.ascendancyName)] = id;
    }
    if (node.classesStart) {
      for (const className of node.classesStart) classStarts[cleanText(className)] = id;
    }

    const out = (node.connections ?? [])
      .filter((link) => link.orbit !== HIDDEN_CONNECTION)
      .map((link) => [Number(link.id), Number(link.orbit) || 0])
      .filter(([target]) => Number.isInteger(target) && target > 0);

    nodes.push([
      id,
      x,
      y,
      nodeType(node),
      cleanText(node.name),
      (node.stats ?? []).map(cleanText).join("\n"),
      Number(node.group),
      Object.keys(extra).length > 0 ? extra : null,
      out,
    ]);
  }

  const groups = {};
  source.groups.forEach((group, index) => {
    if (group) groups[index + 1] = { x: round(group.x), y: round(group.y) };
  });

  // Centre and radius of each ascendancy's nodes, so the app can move it into the
  // middle of the tree and frame it with its art.
  const ascendancies = {};
  for (const name of Object.keys(ascendancyStarts)) {
    const own = nodes.filter((node) => node[7]?.asc === name);
    const xs = own.map((node) => node[1]);
    const ys = own.map((node) => node[2]);
    const cx = (Math.min(...xs) + Math.max(...xs)) / 2;
    const cy = (Math.min(...ys) + Math.max(...ys)) / 2;
    const radius = Math.max(...own.map((node) => Math.hypot(node[1] - cx, node[2] - cy)));
    ascendancies[name] = { cx: round(cx), cy: round(cy), radius: round(radius), art: false };
  }
  for (const name of await fetchAscendancyArt(Object.keys(ascendancies))) ascendancies[name].art = true;

  const output = {
    game: "poe2",
    version,
    bounds: [source.min_x, source.min_y, source.max_x, source.max_y],
    orbitRadii,
    groups,
    classStarts,
    ascendancyStarts,
    ascendancies,
    iconAtlas: { cell: ATLAS_CELL, columns: ATLAS_COLUMNS, count: iconPaths.length },
    nodes,
  };

  const atlas = await buildIconAtlas(iconPaths);


  // Re-serialized from a parsed copy, so only plain data reaches the file.
  const json = JSON.stringify(JSON.parse(JSON.stringify(output)));
  mkdirSync(dirname(OUT_PATH), { recursive: true });
  writeFileSync(OUT_PATH, json);

  console.log(`PoE2 tree ${version}: ${nodes.length} nodes (${skipped} decorative skipped), ${Object.keys(groups).length} groups`);
  console.log(`Class starts: ${Object.keys(classStarts).join(", ")}`);
  const withArt = Object.values(ascendancies).filter((entry) => entry.art).length;
  console.log(`Ascendancies: ${Object.keys(ascendancyStarts).length}, ${withArt} with art`);
  console.log(`Icons: ${withIcon}/${nodes.length} nodes, ${iconPaths.length} distinct images, ${atlas.missing} not found`);
  console.log(`Atlas: ${ATLAS_COLUMNS}x${atlas.rows} cells of ${ATLAS_CELL}px → ${ATLAS_PATH}`);
  console.log(`Written ${(json.length / 1024).toFixed(0)} KB to ${OUT_PATH}`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
