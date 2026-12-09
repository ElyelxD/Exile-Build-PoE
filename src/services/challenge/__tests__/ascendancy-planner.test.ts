import { describe, it, expect } from "vitest";
import treeRaw from "@/data/tree-default.json";
import { ASCENDANCY_BY_CLASS_ID } from "@/domain/poe-classes";
import { ascendancyPointsForLevel, ascendancyStartNodeId, planAscendancy } from "../tree-planner";

/**
 * Business rules under test — from how the game's ascendancies work:
 *
 *   - Points come from the Labyrinth, two per trial: none before the first
 *     (Normal), eight once the Eternal one is done. Never more than eight.
 *   - Every allocated node must connect to the ascendancy's start node through
 *     allocated nodes of the same ascendancy — never the main tree or another class.
 *   - The start node is free and left out, as Path of Building writes it.
 *   - A level that has earned points spends them: an ascendancy left empty was the
 *     bug (regression: a Scion Reliquarian Rain of Arrows challenge had none).
 *   - The Reliquarian's "Grants 1 Passive Skill Point" nodes are reported, so the
 *     main tree can be planned with the points they hand over.
 *   - Effects that switch damage off ("Critical Strikes deal no Damage") are never
 *     auto-picked.
 */

type RawNode = [number, number, number, number, string, string, string, number, number, number, unknown, number[]?];

const nodes = (treeRaw as unknown as { nodes: RawNode[] }).nodes;
const nodeById = new Map(nodes.map((node) => [node[0], node]));
const ascOf = (id: number) => (nodeById.get(id)?.[10] as { asc?: string } | null)?.asc;

const adjacency = new Map<number, Set<number>>();
for (const node of nodes) {
  for (const target of node[11] ?? []) {
    if (!adjacency.has(node[0])) adjacency.set(node[0], new Set());
    if (!adjacency.has(target)) adjacency.set(target, new Set());
    adjacency.get(node[0])!.add(target);
    adjacency.get(target)!.add(node[0]);
  }
}

const ALL_ASCENDANCIES = Object.values(ASCENDANCY_BY_CLASS_ID).flatMap((byId) => Object.values(byId));

describe("ascendancy point budget", () => {
  it("grants two points per Labyrinth, up to eight", () => {
    expect(ascendancyPointsForLevel(20)).toBe(0);
    expect(ascendancyPointsForLevel(40)).toBe(2);
    expect(ascendancyPointsForLevel(60)).toBe(4);
    expect(ascendancyPointsForLevel(70)).toBe(6);
    expect(ascendancyPointsForLevel(80)).toBe(8);
    expect(ascendancyPointsForLevel(100)).toBe(8);
  });
});

describe.each(ALL_ASCENDANCIES)("%s plan", (ascendancy) => {
  const plan = planAscendancy({ ascendancy, tags: ["attack", "projectile"], weapons: ["bow"], level: 90 });
  const start = ascendancyStartNodeId(ascendancy)!;

  it("has a start node in the bundled tree", () => {
    expect(start).toBeDefined();
  });

  it("spends every point it can, and no more", () => {
    expect(plan.pointsAvailable).toBe(8);
    expect(plan.pointsUsed).toBeLessThanOrEqual(8);
    expect(plan.pointsUsed).toBeGreaterThanOrEqual(6);
    expect(plan.highlights.length).toBeGreaterThan(0);
  });

  it("stays inside its own ascendancy and connects to its start", () => {
    const allocated = new Set([start, ...plan.nodes]);
    expect(plan.nodes).not.toContain(start);

    const reached = new Set([start]);
    const queue = [start];
    while (queue.length) {
      for (const next of adjacency.get(queue.pop()!) ?? []) {
        if (allocated.has(next) && !reached.has(next)) {
          reached.add(next);
          queue.push(next);
        }
      }
    }

    for (const id of plan.nodes) {
      expect(ascOf(id)).toBe(ascendancy);
      expect(reached.has(id), `${id} disconnected`).toBe(true);
    }
  });

  it("never takes an effect that switches damage off", () => {
    for (const id of plan.nodes) {
      expect(nodeById.get(id)![6]).not.toMatch(/deal no damage/i);
    }
  });
});

describe("Reliquarian", () => {
  it("reports the main-tree points its path nodes grant", () => {
    const plan = planAscendancy({ ascendancy: "Reliquarian", tags: ["attack", "projectile"], weapons: ["bow"], level: 80 });
    const granted = plan.nodes.filter((id) => nodeById.get(id)![6] === "Grants 1 Passive Skill Point").length;

    expect(granted).toBeGreaterThan(0);
    expect(plan.grantedPassivePoints).toBe(granted);
  });

  it("is deterministic", () => {
    const a = planAscendancy({ ascendancy: "Reliquarian", tags: ["spell", "fire"], weapons: ["staff"], level: 90 });
    const b = planAscendancy({ ascendancy: "Reliquarian", tags: ["spell", "fire"], weapons: ["staff"], level: 90 });
    expect(a).toEqual(b);
  });
});

describe("before the first Labyrinth", () => {
  it("allocates nothing", () => {
    const plan = planAscendancy({ ascendancy: "Deadeye", tags: ["attack"], weapons: ["bow"], level: 20 });
    expect(plan.nodes).toEqual([]);
  });
});
