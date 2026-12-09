import { describe, it, expect } from "vitest";
import { CHALLENGE_DIFFICULTIES, TWO_HANDED_WEAPONS, type ChallengeDifficulty, type WeaponFamily } from "@/domain/challenge";
import treeRaw from "@/data/tree-default.json";
import { ASCENDANCY_BY_CLASS_ID, CLASS_ID_TO_NAME } from "@/domain/poe-classes";
import poolData from "@/data/challenge-pool.json";
import { DIFFICULTY_CONFIG, eligibleUniques, generateChallenge } from "../generator";
import { bannableSupports, eligibleSupports, stripSupportSuffix, withSupportSuffix } from "../gem-planner";

/**
 * Business rules under test — from src/services/challenge/README.md §2 and §3:
 *
 * Determinism (D1)
 *   - generateChallenge(difficulty, seed) is pure: same inputs, deeply equal output.
 *   - Different seeds must actually explore the pool, otherwise "random" is a lie.
 *
 * Rubric (R1)
 *   - Constraints are cumulative: easy < medium < hard < extreme in rule count.
 *   - Target levels are 70 / 80 / 90 / 95.
 *   - Only medium and up mandate a weapon and a unique; only hard and up mandate a
 *     keystone, ban other uniques and ban exactly two supports; only extreme adds
 *     exactly two extra rules.
 *
 * Coherence (C2–C7) — a roll that cannot be played is worthless
 *   - The ascendancy always belongs to the rolled class.
 *   - The mandated weapon is one the mandated skill can actually use.
 *   - The mandated keystone fits the skill's tags (requires ⊆ tags, forbids ∩ tags = ∅).
 *   - A mandated weapon unique only appears alongside its own weapon family.
 *   - A mandated off-hand unique (a shield) only appears beside a one-handed weapon:
 *     a bow needs its quiver and a two-handed weapon needs both hands.
 *   - The suggested tree never chooses a notable for gear the build does not hold
 *     (regression: medium:K4MN03, a bow build, was given axe, sword, mace,
 *     two-handed, shield and dual-wield notables).
 *   - Banned supports are supports the skill could actually have used, and distinct.
 *   - Extreme's extra rules are distinct and never redundant with the keystone.
 */

const SEEDS = [
  "8F3K22", "AAAAAA", "ZZZZZZ", "0Q9WMB", "T4V7XN", "3B8HJK", "PPQR55", "1234ZZ",
  "MN0P2Q", "9WXYZ0", "5S6T7V", "HJKMNP", "22B33C", "QRSTVW", "0000ZZ", "G7H8J9",
];

const pool = poolData as unknown as {
  weaponGroups: Record<string, string[]>;
  skills: Array<{ name: string; tags: string[]; weaponGroup: string }>;
  keystones: Array<{ name: string; requires?: string[]; forbids?: string[] }>;
};

function everyRoll(callback: (difficulty: ChallengeDifficulty, seed: string) => void) {
  for (const difficulty of CHALLENGE_DIFFICULTIES) {
    for (const seed of SEEDS) {
      callback(difficulty, seed);
    }
  }
}

describe("determinism", () => {
  it("returns a deeply equal challenge for the same difficulty and seed", () => {
    everyRoll((difficulty, seed) => {
      expect(generateChallenge(difficulty, seed)).toEqual(generateChallenge(difficulty, seed));
    });
  });

  it("carries its own identity in `code`", () => {
    expect(generateChallenge("hard", "8F3K22").code).toBe("hard:8F3K22");
  });

  it("explores the pool across seeds instead of always rolling the same build", () => {
    const skills = new Set(SEEDS.map((seed) => generateChallenge("hard", seed).skill.name));
    const classes = new Set(SEEDS.map((seed) => generateChallenge("hard", seed).className));

    expect(skills.size).toBeGreaterThan(SEEDS.length / 2);
    expect(classes.size).toBeGreaterThan(2);
  });

  it("changes the challenge when only the difficulty changes", () => {
    const easy = generateChallenge("easy", "8F3K22");
    const extreme = generateChallenge("extreme", "8F3K22");

    // Same seed keeps the identity picks stable; the difficulty adds constraints.
    expect(extreme.skill.name).toBe(easy.skill.name);
    expect(extreme.className).toBe(easy.className);
    expect(extreme.rules.length).toBeGreaterThan(easy.rules.length);
  });
});

describe("difficulty rubric", () => {
  it("adds rules monotonically from easy to extreme", () => {
    for (const seed of SEEDS) {
      const counts = CHALLENGE_DIFFICULTIES.map(
        (difficulty) => generateChallenge(difficulty, seed).rules.length,
      );

      expect(counts[0]).toBeLessThan(counts[1]);
      expect(counts[1]).toBeLessThan(counts[2]);
      expect(counts[2]).toBeLessThan(counts[3]);
    }
  });

  it("uses the documented target levels", () => {
    const levels = Object.fromEntries(
      CHALLENGE_DIFFICULTIES.map((difficulty) => [
        difficulty,
        generateChallenge(difficulty, "8F3K22").targetLevel,
      ]),
    );

    expect(levels).toEqual({ easy: 70, medium: 80, hard: 90, extreme: 95 });
  });

  it("keeps easy free of gear, keystone and support constraints", () => {
    for (const seed of SEEDS) {
      const spec = generateChallenge("easy", seed);

      expect(spec.weapon).toBeUndefined();
      expect(spec.unique).toBeUndefined();
      expect(spec.keystone).toBeUndefined();
      expect(spec.bannedSupports).toEqual([]);
      expect(spec.extraRules).toEqual([]);
      expect(spec.banMovementSkills).toBe(false);
      expect(spec.banOtherUniques).toBe(false);
    }
  });

  it("mandates a weapon and a unique from medium up", () => {
    for (const difficulty of ["medium", "hard", "extreme"] as const) {
      for (const seed of SEEDS) {
        const spec = generateChallenge(difficulty, seed);

        expect(spec.weapon).toBeDefined();
        expect(spec.unique).toBeDefined();
      }
    }
  });

  /**
   * Movement skills, by tier: easy always ships one, medium is a coin flip, hard
   * allows one in about a tenth of rolls, extreme never does. A build that may
   * move always carries the movement gem; one that may not never does.
   */
  describe("movement skills", () => {
    const ROLLS = Array.from({ length: 400 }, (_, index) => `MV${index.toString(36).toUpperCase()}`);
    const allowedShare = (difficulty: "easy" | "medium" | "hard" | "extreme") =>
      ROLLS.filter((seed) => !generateChallenge(difficulty, seed).banMovementSkills).length / ROLLS.length;

    it("are always allowed on easy and never on extreme", () => {
      expect(allowedShare("easy")).toBe(1);
      expect(allowedShare("extreme")).toBe(0);
    }, 60_000);

    it("are a coin flip on medium and about one in ten on hard", () => {
      expect(allowedShare("medium")).toBeGreaterThan(0.4);
      expect(allowedShare("medium")).toBeLessThan(0.6);
      expect(allowedShare("hard")).toBeGreaterThan(0.05);
      expect(allowedShare("hard")).toBeLessThan(0.16);
    }, 60_000);

    it("ship a movement gem exactly when allowed, and say so as a rule when banned", () => {
      for (const difficulty of ["easy", "medium", "hard", "extreme"] as const) {
        for (const seed of SEEDS) {
          const spec = generateChallenge(difficulty, seed);
          const hasMovementGroup = spec.gemGroups.some((group) => group.kind === "movement");
          const hasBanRule = spec.rules.some((rule) => rule.kind === "ban-movement");

          expect(hasMovementGroup, `${difficulty}:${seed}`).toBe(!spec.banMovementSkills);
          expect(hasBanRule, `${difficulty}:${seed}`).toBe(spec.banMovementSkills);
        }
      }
    });

    it("are rolled on their own channel, so the rest of a challenge does not move", () => {
      for (const seed of SEEDS) {
        const spec = generateChallenge("medium", seed);
        expect(spec.skill.name).toBe(generateChallenge("easy", seed).skill.name);
      }
    });
  });

  /**
   * Easy and medium leave the build open: free sockets get optional gem ideas.
   * Hard and extreme lock the gem layout: a rule says so and nothing is suggested.
   */
  describe("gem layout lock", () => {
    it("locks hard and extreme, and only them", () => {
      for (const difficulty of ["easy", "medium", "hard", "extreme"] as const) {
        const locked = difficulty === "hard" || difficulty === "extreme";

        for (const seed of SEEDS) {
          const spec = generateChallenge(difficulty, seed);

          expect(spec.locksGemLayout).toBe(locked);
          expect(spec.rules.some((rule) => rule.kind === "locked-gems")).toBe(locked);
          if (locked) {
            expect(spec.gemGroups.filter((group) => group.kind === "optional")).toEqual([]);
          }
        }
      }
    });

    it("suggests optional gems for free sockets on open tiers, never a duplicate or a banned movement skill", () => {
      let suggested = 0;

      for (const difficulty of ["easy", "medium"] as const) {
        for (const seed of SEEDS) {
          const spec = generateChallenge(difficulty, seed);
          const optional = spec.gemGroups.filter((group) => group.kind === "optional").flatMap((group) => group.gems);
          const planned = spec.gemGroups.filter((group) => group.kind !== "optional").flatMap((group) => group.gems);
          suggested += optional.length;

          for (const name of optional) {
            expect(planned).not.toContain(name);
            if (spec.banMovementSkills) {
              expect(["Frostblink", "Flame Dash", "Leap Slam", "Whirling Blades"]).not.toContain(name);
            }
          }
          expect(new Set(optional).size).toBe(optional.length);
        }
      }

      expect(suggested).toBeGreaterThan(0);
    });
  });

  it("mandates a keystone and bans two supports and other uniques from hard up", () => {
    for (const difficulty of ["hard", "extreme"] as const) {
      for (const seed of SEEDS) {
        const spec = generateChallenge(difficulty, seed);

        expect(spec.keystone).toBeDefined();
        expect(spec.banOtherUniques).toBe(true);
        expect(spec.bannedSupports).toHaveLength(2);
      }
    }
  });

  it("adds exactly two extra rules on extreme and none below", () => {
    for (const seed of SEEDS) {
      expect(generateChallenge("extreme", seed).extraRules).toHaveLength(2);
      expect(generateChallenge("hard", seed).extraRules).toHaveLength(0);
    }
  });

  it("keeps the config table in step with the rubric", () => {
    expect(DIFFICULTY_CONFIG.extreme.extraRuleCount).toBe(2);
    expect(DIFFICULTY_CONFIG.hard.bannedSupportCount).toBe(2);
    expect(DIFFICULTY_CONFIG.easy.bannedSupportCount).toBe(0);
  });
});

describe("coherence", () => {
  it("only picks an ascendancy that belongs to the rolled class (C2)", () => {
    everyRoll((difficulty, seed) => {
      const spec = generateChallenge(difficulty, seed);

      expect(CLASS_ID_TO_NAME[spec.classId]).toBe(spec.className);
      expect(ASCENDANCY_BY_CLASS_ID[spec.classId][spec.ascendancyId]).toBe(spec.ascendancy);
    });
  });

  it("only mandates a weapon the skill can actually use (C3)", () => {
    everyRoll((difficulty, seed) => {
      const spec = generateChallenge(difficulty, seed);

      if (spec.weapon) {
        expect(spec.skill.weapons).toContain(spec.weapon);
      }
    });
  });

  it("never mandates a bow for a non-bow skill (C3, spot check)", () => {
    everyRoll((difficulty, seed) => {
      const spec = generateChallenge(difficulty, seed);
      const isBowSkill = pool.skills.find((s) => s.name === spec.skill.name)?.weaponGroup === "bow";

      if (spec.weapon === "bow") {
        expect(isBowSkill).toBe(true);
      }
    });
  });

  it("only mandates a keystone that fits the skill (C4)", () => {
    everyRoll((difficulty, seed) => {
      const spec = generateChallenge(difficulty, seed);

      if (!spec.keystone) {
        return;
      }

      const definition = pool.keystones.find((k) => k.name === spec.keystone!.name)!;

      for (const tag of definition.requires ?? []) {
        expect(spec.skill.tags).toContain(tag);
      }

      for (const tag of definition.forbids ?? []) {
        expect(spec.skill.tags).not.toContain(tag);
      }
    });
  });

  it("only mandates a weapon unique alongside its own weapon family (C5)", () => {
    everyRoll((difficulty, seed) => {
      const spec = generateChallenge(difficulty, seed);

      if (spec.unique?.weapon) {
        expect(spec.unique.weapon).toBe(spec.weapon);
      }
    });
  });

  it("only mandates an off-hand unique beside a one-handed weapon (C5)", () => {
    const offHandUniques = (weapon: WeaponFamily) =>
      eligibleUniques(weapon).filter((unique) => unique.slot === "Weapon 2");

    for (const weapon of TWO_HANDED_WEAPONS) {
      expect(offHandUniques(weapon), weapon).toEqual([]);
    }

    for (const weapon of ["wand", "sceptre", "dagger", "claw", "oneHandSword", "oneHandAxe", "oneHandMace", "unarmed"] as const) {
      expect(offHandUniques(weapon).length, weapon).toBeGreaterThan(0);
    }
  });

  it("never mandates an off-hand unique the rolled weapon cannot carry", () => {
    // Swept across seeds because it guards the roll itself, not just the filter.
    for (let index = 0; index < 120; index++) {
      const spec = generateChallenge("medium", `OFFHAND${index}`);

      if (spec.unique?.slot === "Weapon 2") {
        expect(TWO_HANDED_WEAPONS, spec.code).not.toContain(spec.weapon);
      }
    }
  }, 15_000);

  it("keeps the unique of a challenge that was already coherent (D1, medium:K4MN03)", () => {
    // Saved challenges are regenerated from their seed on every start: fixing an
    // incoherent roll must not move the mandated unique of a valid one.
    expect(generateChallenge("medium", "K4MN03").unique?.name).toBe("Rat's Nest");
  });

  it("plans no notable for gear the bow build of medium:K4MN03 does not hold", () => {
    const spec = generateChallenge("medium", "K4MN03");
    const stats = new Map(
      (treeRaw as unknown as { nodes: Array<[number, ...unknown[]]> }).nodes.map((node) => [node[5] as string, node[6] as string]),
    );
    const offWeapon = /\b(axes?|swords?|maces?|sceptres?|two handed melee|dual wield\w*|(?<!energy )shields?)\b/i;

    expect(spec.weapon).toBe("bow");
    expect(spec.tree.highlights.filter((name) => offWeapon.test(stats.get(name)!))).toEqual([]);
  });

  it("only bans supports the skill could have used, without repeats (C6)", () => {
    everyRoll((difficulty, seed) => {
      const spec = generateChallenge(difficulty, seed);
      const wanted = bannableSupports(spec.skill.name, spec.skill.tags).map(withSupportSuffix);

      expect(new Set(spec.bannedSupports).size).toBe(spec.bannedSupports.length);

      for (const name of spec.bannedSupports) {
        expect(wanted).toContain(name);
      }
    });
  });

  it("never suggests a support it just banned", () => {
    everyRoll((difficulty, seed) => {
      const spec = generateChallenge(difficulty, seed);

      for (const banned of spec.bannedSupports) {
        expect(spec.links).not.toContain(banned);
      }
    });
  });

  it("suggests only supports that legally link to the skill", () => {
    everyRoll((difficulty, seed) => {
      const spec = generateChallenge(difficulty, seed);
      const legal = eligibleSupports(spec.skill.name);

      expect(spec.links.length).toBeGreaterThan(0);

      for (const link of spec.links) {
        expect(legal).toContain(stripSupportSuffix(link));
      }
    });
  });

  it("never suggests a movement skill a rule forbids", () => {
    everyRoll((difficulty, seed) => {
      const spec = generateChallenge(difficulty, seed);

      if (spec.banMovementSkills) {
        expect(spec.gemGroups.some((group) => group.kind === "movement")).toBe(false);
      }
    });
  });

  it("never suggests an aura when the challenge banned auras", () => {
    for (const seed of SEEDS) {
      const spec = generateChallenge("extreme", seed);

      if (spec.extraRules.some((rule) => rule.id === "noAuras")) {
        expect(spec.gemGroups.some((group) => group.kind === "aura")).toBe(false);
      }
    }
  });

  it("keeps extreme's extra rules distinct and non-redundant (C7)", () => {
    for (const seed of SEEDS) {
      const spec = generateChallenge("extreme", seed);
      const ids = spec.extraRules.map((rule) => rule.id);

      expect(new Set(ids).size).toBe(ids.length);

      for (const rule of spec.extraRules) {
        expect(rule.redundantWithKeystones ?? []).not.toContain(spec.keystone?.name);
      }
    }
  });
});

describe("rendered rules", () => {
  it("renders one non-empty rule line per constraint", () => {
    everyRoll((difficulty, seed) => {
      const spec = generateChallenge(difficulty, seed);

      expect(spec.rules.length).toBeGreaterThan(0);

      for (const rule of spec.rules) {
        expect(rule.text.trim()).not.toBe("");
        // An unresolved {{param}} means a missing interpolation, not a rule.
        expect(rule.text).not.toMatch(/\{\{/);
      }
    });
  });

  it("names the picked skill, class and level in the rule list", () => {
    const spec = generateChallenge("extreme", "8F3K22");
    const text = spec.rules.map((rule) => rule.text).join("\n");

    expect(text).toContain(spec.skill.name);
    expect(text).toContain(spec.className);
    expect(text).toContain(String(spec.targetLevel));
    expect(text).toContain(spec.keystone!.name);
    expect(text).toContain(spec.unique!.name);
  });
});
