import { readFileSync } from "fs";
import { resolve } from "path";
import { DOMParser } from "@xmldom/xmldom";
import { beforeAll, describe, expect, it } from "vitest";
import { parsePobData, treeVersionLabel } from "../importer";

/**
 * Business rules under test — PoE2 import:
 *
 *   - Path of Building for PoE2 exports `<PathOfBuilding2>`; that root, not the
 *     class name (both games have a Witch), marks the build as PoE2.
 *   - The allocated passives come from the Spec's `nodes` attribute, because the
 *     PoE2 tree URL is not encoded the way PoE1's is.
 *   - A character that has not ascended yet is written as "None" by PoB and must not
 *     be shown as an ascendancy called "None".
 *   - PoE1's icon tables never decorate a PoE2 build.
 *
 * Fixture: a public PoE2 leveling build (Witch, minions) exported from PoB2.
 */

const FIXTURE = resolve(__dirname, "fixtures/poe2-witch-minions.xml");

beforeAll(() => {
  // The importer runs in the renderer, where the browser provides these.
  class NodeConstants {
    static readonly ELEMENT_NODE = 1;
  }
  Object.assign(globalThis, { DOMParser, Node: NodeConstants });
});

describe("PoE2 import", () => {
  it("marks a PathOfBuilding2 export as a PoE2 build", () => {
    const { pob, className } = parsePobData(readFileSync(FIXTURE, "utf-8"));

    expect(pob.game).toBe("poe2");
    expect(className).toBe("Witch");
    expect(pob.level).toBe(38);
  });

  it("reads the allocated passives from the Spec's node list", () => {
    const { pob } = parsePobData(readFileSync(FIXTURE, "utf-8"));
    const spec = pob.treeSpecs[0];

    expect(spec.treeVersion).toBe("0_5");
    expect(spec.nodeIds).toHaveLength(50);
    expect(spec.nodeIds).toContain(95);
    expect(spec.nodeIds).toContain(64653);
  });

  it("does not call an unascended character's ascendancy 'None', nor name the build after it", () => {
    const { ascendancy, name } = parsePobData(readFileSync(FIXTURE, "utf-8"));

    expect(ascendancy).not.toBe("None");
    expect(name).toBe("Witch Raging Spirits");
  });

  it("takes the main skill from PoB's mainSocketGroup, not the first group", () => {
    const { pob } = parsePobData(readFileSync(FIXTURE, "utf-8"));

    // mainSocketGroup="6": the sixth group of the active set.
    expect(pob.mainSkill).toBe("Raging Spirits");
  });

  it("keeps the skills with the supports socketed in them", () => {
    const { pob } = parsePobData(readFileSync(FIXTURE, "utf-8"));
    const volcano = pob.skillGroups.find((group) => group.gems.some((gem) => gem.name === "Volcano"));

    expect(volcano).toBeDefined();
    expect(volcano!.gems.map((gem) => gem.name)).toEqual(["Volcano", "Rapid Casting I"]);
  });

  it("names gems the way the game does, not by PoB2's internal skill id", () => {
    const { pob } = parsePobData(readFileSync(FIXTURE, "utf-8"));
    const names = pob.skillGroups.flatMap((group) => group.gems.map((gem) => gem.name));

    expect(names).toContain("Multishot II");
    expect(names.some((name) => /Player\b/.test(name))).toBe(false);
  });

  it("gives PoE2 gems and items PoE2 art, never PoE1's", () => {
    const { pob } = parsePobData(readFileSync(FIXTURE, "utf-8"));
    const gems = pob.skillGroups.flatMap((group) => group.gems);
    const icons = [...gems.map((gem) => gem.iconUrl), ...pob.items.map((item) => item.iconUrl)].filter(Boolean);

    expect(icons.length).toBeGreaterThan(20);
    expect(icons.every((url) => url!.startsWith("https://repoe-fork.github.io/poe2/Art/"))).toBe(true);
    expect(gems.find((gem) => gem.name === "Volcano")?.iconUrl).toContain("VolcanoSkillGem");
    expect(gems.find((gem) => gem.name === "Spectre: Vaal Guard")?.iconUrl).toBeTruthy();
    // A magic ring, its affixes in the name.
    expect(pob.items.find((item) => item.title === "Buzzing Topaz Ring of the Crystal")?.iconUrl).toContain("TopazRing");
  });

  it("colours PoE2 gems from PoE2's own gem data", () => {
    const { pob } = parsePobData(readFileSync(FIXTURE, "utf-8"));
    const colour = (name: string) =>
      pob.skillGroups.flatMap((group) => group.gems).find((gem) => gem.name === name)?.gemColor;

    expect(colour("Volcano")).toBe("red");
    expect(colour("Frost Bomb")).toBe("blue");
    expect(colour("Multishot II")).toBe("green");
    // Written as "Metadata/Items/Gem/…" in this build, singular.
    expect(colour("Raging Spirits")).toBe("blue");
  });

  it("labels PoE2 tree versions apart from PoE1's", () => {
    expect(treeVersionLabel("0_5", "poe2")).toBe("PoE2 0.5");
    expect(treeVersionLabel("0_6", "poe2")).toBe("PoE2 0.6");
    expect(treeVersionLabel("3_28", "poe1")).toBe("3.28 Mirage");
  });
});
