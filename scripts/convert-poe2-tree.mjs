#!/usr/bin/env node
/**
 * Converts the Path of Exile 2 passive tree that Path of Building for PoE2 ships
 * (src/TreeData/<version>/tree.json) into the compact format Poe2TreeCanvas reads.
 *
 * GGG publishes no official PoE2 tree export, so PoB2's copy, which it regenerates
 * from the game files on every patch, is the source.
 *
 * Usage:
 *   node scripts/convert-poe2-tree.mjs [--version 0_5]
 *
 * Writes: src/data/poe2/tree.json
 *
 * Tree data (c) Grinding Gear Games.
 */

import { mkdirSync, writeFileSync } from "fs";
import { dirname, resolve } from "path";
import { fileURLToPath } from "url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const OUT_PATH = resolve(__dirname, "../src/data/poe2/tree.json");
const POB2_TREE_URL = (version) =>
  `https://raw.githubusercontent.com/PathOfBuildingCommunity/PathOfBuilding-PoE2/dev/src/TreeData/${version}/tree.json`;

/** Connection orbit PoB2 uses for links it never draws. */
const HIDDEN_CONNECTION = 2147483647;

/** Node types, shared with Poe2TreeCanvas. */
const TYPE = { normal: 0, notable: 1, keystone: 2, jewel: 4, classStart: 5, ascendancy: 6, attribute: 7 };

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

  const output = {
    game: "poe2",
    version,
    bounds: [source.min_x, source.min_y, source.max_x, source.max_y],
    orbitRadii,
    groups,
    classStarts,
    ascendancyStarts,
    nodes,
  };

  // Re-serialized from a parsed copy, so only plain data reaches the file.
  const json = JSON.stringify(JSON.parse(JSON.stringify(output)));
  mkdirSync(dirname(OUT_PATH), { recursive: true });
  writeFileSync(OUT_PATH, json);

  console.log(`PoE2 tree ${version}: ${nodes.length} nodes (${skipped} decorative skipped), ${Object.keys(groups).length} groups`);
  console.log(`Class starts: ${Object.keys(classStarts).join(", ")}`);
  console.log(`Ascendancies: ${Object.keys(ascendancyStarts).length}`);
  console.log(`Written ${(json.length / 1024).toFixed(0)} KB to ${OUT_PATH}`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
