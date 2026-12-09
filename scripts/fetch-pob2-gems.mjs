#!/usr/bin/env node
/**
 * Fetches PoE2 gem data from Path of Building for PoE2 and writes a gem id →
 * socket colour table to src/data/poe2/gem-colors.json.
 *
 * PoE2 colours a gem by the attribute it asks for most. Gems that ask for two
 * attributes equally take the first one PoB lists among their tags, which follows
 * the game's own ordering; gems that ask for none are white.
 *
 * Keyed by the last segment of the game id PoB2 writes into a build (`gemId`), not
 * by display name: names are reused across variants ("Multishot II"). Only the last
 * segment, because builds carry both "Metadata/Items/Gems/X" and "…/Gem/X".
 *
 * Usage:  node scripts/fetch-pob2-gems.mjs
 *
 * Gem data (c) Grinding Gear Games.
 */

import { mkdirSync, writeFileSync } from "fs";
import { dirname, resolve } from "path";
import { fileURLToPath } from "url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const OUT_PATH = resolve(__dirname, "../src/data/poe2/gem-colors.json");
const GEMS_URL =
  "https://raw.githubusercontent.com/PathOfBuildingCommunity/PathOfBuilding-PoE2/dev/src/Data/Gems.lua";

const SAFE_ID = /^[A-Za-z0-9_]{1,96}$/;
const ATTRIBUTES = [
  { key: "reqStr", tag: "strength", code: "R" },
  { key: "reqDex", tag: "dexterity", code: "G" },
  { key: "reqInt", tag: "intelligence", code: "B" },
];

function colourOf(body) {
  const requirement = (key) => Number(body.match(new RegExp(`\\b${key}\\s*=\\s*(\\d+)`))?.[1] ?? 0);
  const values = ATTRIBUTES.map((attribute) => ({ ...attribute, value: requirement(attribute.key) }));
  const highest = Math.max(...values.map((attribute) => attribute.value));
  if (highest <= 0) return "W";

  const tied = values.filter((attribute) => attribute.value === highest);
  if (tied.length === 1) return tied[0].code;

  const tagsBlock = body.match(/\btags\s*=\s*\{([\s\S]*?)\}/)?.[1] ?? "";
  const order = [...tagsBlock.matchAll(/\b(strength|dexterity|intelligence)\s*=\s*true/g)].map((match) => match[1]);
  return tied.find((attribute) => attribute.tag === order.find((tag) => tied.some((t) => t.tag === tag)))?.code ?? tied[0].code;
}

async function main() {
  const response = await fetch(GEMS_URL);
  if (!response.ok) throw new Error(`Fetch failed: ${response.status}`);
  const lua = await response.text();

  const colours = {};
  let rejected = 0;
  const pattern = /^\t\["([^"]+)"\]\s*=\s*\{/gm;
  const starts = [...lua.matchAll(pattern)];

  starts.forEach((match, index) => {
    const body = lua.slice(match.index, starts[index + 1]?.index ?? lua.length);
    const gameId = body.match(/\bgameId\s*=\s*"([^"]+)"/)?.[1] ?? match[1];
    const id = gameId.split("/").at(-1) ?? "";
    if (!SAFE_ID.test(id)) {
      rejected++;
      return;
    }
    colours[id] = colourOf(body);
  });

  const json = JSON.stringify(JSON.parse(JSON.stringify(colours)));
  mkdirSync(dirname(OUT_PATH), { recursive: true });
  writeFileSync(OUT_PATH, json);

  const counts = Object.values(colours).reduce((acc, code) => ({ ...acc, [code]: (acc[code] ?? 0) + 1 }), {});
  console.log(`${Object.keys(colours).length} PoE2 gems (${rejected} rejected): ${JSON.stringify(counts)}`);
  console.log(`Written to ${OUT_PATH}`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
