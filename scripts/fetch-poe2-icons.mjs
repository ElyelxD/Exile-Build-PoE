#!/usr/bin/env node
/**
 * Builds the PoE2 icon lookup (src/data/poe2/icons.json): gem, base type and
 * unique name → art path.
 *
 * GGG publishes no PoE2 icon index, and poe.ninja's PoE1 endpoints that feed
 * poe-icons.json have no PoE2 counterpart. RePoE (repoe-fork) exports the game's
 * base items and uniques with the art each one uses, and hosts that art as WebP on
 * GitHub Pages. Only the path is stored ("Art/2DItems/Gems/New/VolcanoSkillGem");
 * src/services/poe2-icons.ts turns it into a URL.
 *
 * Usage:  node scripts/fetch-poe2-icons.mjs
 *
 * Art (c) Grinding Gear Games.
 */

import { mkdirSync, writeFileSync } from "fs";
import { dirname, resolve } from "path";
import { fileURLToPath } from "url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const OUT_PATH = resolve(__dirname, "../src/data/poe2/icons.json");
const REPOE = "https://repoe-fork.github.io/poe2";

const GEM_CLASSES = new Set(["Active Skill Gem", "Support Skill Gem", "Meta Skill Gem"]);
const EQUIPMENT_CLASSES = new Set([
  "Amulet", "Ring", "Belt", "Body Armour", "Helmet", "Gloves", "Boots", "Shield", "Buckler",
  "Focus", "Quiver", "Bow", "Crossbow", "Wand", "Staff", "Warstaff", "Sceptre", "Spear", "Flail",
  "Claw", "Dagger", "One Hand Mace", "Two Hand Mace", "One Hand Sword", "Two Hand Sword",
  "One Hand Axe", "Two Hand Axe", "Talisman", "LifeFlask", "ManaFlask", "UtilityFlask", "Jewel",
]);

/** Paths land in a file the app ships and become URLs: keep them to plain art paths. */
const SAFE_PATH = /^Art\/[A-Za-z0-9_/ -]{1,160}$/;

function artPath(entry) {
  const path = (entry.visual_identity?.dds_file ?? "").replace(/\.dds$/i, "");
  return SAFE_PATH.test(path) ? path : undefined;
}

async function fetchJSON(name) {
  const response = await fetch(`${REPOE}/${name}`);
  if (!response.ok) throw new Error(`${name}: ${response.status}`);
  return response.json();
}

async function main() {
  const baseItems = await fetchJSON("base_items.min.json");
  const uniqueItems = await fetchJSON("uniques.min.json");

  const gems = {};
  const bases = {};
  for (const entry of Object.values(baseItems)) {
    const path = artPath(entry);
    if (!path || !entry.name) continue;
    if (GEM_CLASSES.has(entry.item_class)) {
      gems[entry.name] ??= path;
    } else if (EQUIPMENT_CLASSES.has(entry.item_class) && entry.release_state !== "unreleased") {
      bases[entry.name] ??= path;
    }
  }

  const uniques = {};
  for (const entry of Object.values(uniqueItems)) {
    const path = artPath(entry);
    if (!path || !entry.name || entry.is_alternate_art) continue;
    uniques[entry.name] ??= path;
  }

  const json = JSON.stringify({ gems, bases, uniques });
  mkdirSync(dirname(OUT_PATH), { recursive: true });
  writeFileSync(OUT_PATH, json);

  console.log(
    `PoE2 icons: ${Object.keys(gems).length} gems, ${Object.keys(bases).length} bases, ` +
      `${Object.keys(uniques).length} uniques`,
  );
  console.log(`Written ${(json.length / 1024).toFixed(0)} KB to ${OUT_PATH}`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
