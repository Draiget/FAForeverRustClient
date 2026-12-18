// Whether Forged Alliance can read the vault where it is (#848).
//
// The game mounts the maps and mods folders the client writes into
// fa_path.lua, and two kinds of folder break that on players' machines:
//
// - a folder a sync service owns. OneDrive above all, because Windows moves
//   Documents into it by default, but the others behave the same: the service
//   holds files while it syncs them and keeps only placeholders of the ones it
//   moved to the cloud, so maps and mods go missing in game.
// - a path with characters outside ASCII, a Cyrillic user name being the
//   usual case. The engine cannot open it.
//
// The Java and Python clients warn about both; this decides when the warning
// dialog appears. Only the maps and mods folders count: they are what the
// game reads, and they may be set apart from the vault itself.

export type VaultProblem = "syncFolder" | "nonAscii";

export interface VaultWarning {
  problem: VaultProblem;
  /** The folder that has the problem, as the client resolved it. */
  path: string;
}

/** Folder names sync services create, matched against whole path segments. */
const SYNC_FOLDERS = [
  /^onedrive( - .+)?$/i,
  /^dropbox( \(.+\))?$/i,
  /^google ?drive$/i,
  /^my drive$/i,
  /^icloud ?drive$/i,
];

export function isInSyncFolder(path: string): boolean {
  return path
    .split(/[\\/]+/)
    .some((segment) => SYNC_FOLDERS.some((pattern) => pattern.test(segment.trim())));
}

export function hasNonAsciiCharacters(path: string): boolean {
  return [...path].some((character) => character.charCodeAt(0) > 0x7f);
}

/**
 * The first problem with the maps or mods folder, or `null` when the game can
 * read both. An empty path is one not resolved yet, and has no problem.
 */
export function vaultWarning(mapsDir: string, modsDir: string): VaultWarning | null {
  for (const path of [mapsDir, modsDir]) {
    if (!path) continue;
    if (isInSyncFolder(path)) return { problem: "syncFolder", path };
    if (hasNonAsciiCharacters(path)) return { problem: "nonAscii", path };
  }
  return null;
}
