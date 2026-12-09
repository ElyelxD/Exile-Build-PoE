/**
 * Which game a build belongs to. Path of Exile 1 and 2 share the Path of Building
 * export format but not their data: classes, passive tree, gems and items all
 * differ, so every lookup into bundled game data has to know which game it is for.
 *
 * Builds saved before PoE2 support carry no game at all; they are PoE1.
 */
export type Game = "poe1" | "poe2";

export const GAMES: readonly Game[] = ["poe1", "poe2"];

export function gameOf(build: { game?: Game } | null | undefined): Game {
  return build?.game ?? "poe1";
}

/**
 * Path of Building for PoE2 writes `<PathOfBuilding2>` as the document root; the
 * PoE1 fork writes `<PathOfBuilding>`. That root is the one reliable signal: the
 * class names overlap (both games have a Witch and a Ranger).
 */
export function detectGameFromRoot(rootTagName: string | undefined): Game {
  return rootTagName === "PathOfBuilding2" ? "poe2" : "poe1";
}
