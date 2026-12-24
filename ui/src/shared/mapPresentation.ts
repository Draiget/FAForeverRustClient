import type { CoopFaction, CoopMission, MapInstallStatus, MapSummary } from "../ipc/bindings";
import { t } from "../i18n";
import { plainError } from "./plainError";
import { useAppStore } from "../store/store";
import { mapThumbnailUrl } from "./mapCatalogue";
import { native } from "../ipc/native";
import { regional } from "./region";

/** Preview used when a generated map has no rendered map image yet. */
export const GENERATED_MAP_PLACEHOLDER_URL = "/assets/mapgen-placeholder.png";
const LEGACY_GENERATED_MAP_PLACEHOLDER_URL = "/generated-map.svg";

export function isGeneratedMapPlaceholderUrl(url: string | null | undefined): boolean {
  return url === GENERATED_MAP_PLACEHOLDER_URL || url === LEGACY_GENERATED_MAP_PLACEHOLDER_URL;
}

export type MapPresentation = {
  displayName: string;
  thumbnailUrl: string;
  thumbnailUrls: string[];
  coopFaction?: CoopFaction;
  isCoop?: boolean;
};

// Base-game maps are not vault records, so they never appear in the vault
// lookup used by the lobby rows. Keep the same built-in catalog used by the
// reference clients and use the public preview service for their thumbnails.
//
// The numbers below are read off the shipped maps themselves: each map's
// `<folder>_scenario.lua` carries `size = { width, height }` in generator
// units and one `teams` block whose armies are the player slots. Thirteen
// rows disagreed with the game files (issue 360): twelve of the fourteen
// Forged Alliance maps, whose sizes and player counts sat a row or two off
// from the map they belong to, and The Ditch, which is 1024 units square and
// was written down as 512. The vault's own record for a base-game map is not
// a safe substitute either: its row for The Ditch says 1024 by 512, a square
// map described as a strip.
export type OfficialMapInfo = {
  folderName: string;
  displayName: string;
  maxPlayers: number;
  width: number;
  height: number;
};

export const OFFICIAL_BASE_MAPS: OfficialMapInfo[] = [
  { folderName: "scmp_001", displayName: "Burial Mounds", maxPlayers: 8, width: 1024, height: 1024 },
  { folderName: "scmp_002", displayName: "Concord Lake", maxPlayers: 8, width: 1024, height: 1024 },
  { folderName: "scmp_003", displayName: "Drake's Ravine", maxPlayers: 4, width: 1024, height: 1024 },
  { folderName: "scmp_004", displayName: "Emerald Crater", maxPlayers: 4, width: 1024, height: 1024 },
  { folderName: "scmp_005", displayName: "Gentleman's Reef", maxPlayers: 7, width: 2048, height: 2048 },
  { folderName: "scmp_006", displayName: "Ian's Cross", maxPlayers: 4, width: 1024, height: 1024 },
  { folderName: "scmp_007", displayName: "Open Palms", maxPlayers: 6, width: 512, height: 512 },
  { folderName: "scmp_008", displayName: "Seraphim Glaciers", maxPlayers: 8, width: 1024, height: 1024 },
  { folderName: "scmp_009", displayName: "Seton's Clutch", maxPlayers: 8, width: 1024, height: 1024 },
  { folderName: "scmp_010", displayName: "Sung Island", maxPlayers: 5, width: 1024, height: 1024 },
  { folderName: "scmp_011", displayName: "The Great Void", maxPlayers: 8, width: 2048, height: 2048 },
  { folderName: "scmp_012", displayName: "Theta Passage", maxPlayers: 2, width: 256, height: 256 },
  { folderName: "scmp_013", displayName: "Winter Duel", maxPlayers: 2, width: 256, height: 256 },
  { folderName: "scmp_014", displayName: "The Bermuda Locket", maxPlayers: 8, width: 1024, height: 1024 },
  { folderName: "scmp_015", displayName: "Fields Of Isis", maxPlayers: 4, width: 512, height: 512 },
  { folderName: "scmp_016", displayName: "Canis River", maxPlayers: 2, width: 256, height: 256 },
  { folderName: "scmp_017", displayName: "Syrtis Major", maxPlayers: 4, width: 512, height: 512 },
  { folderName: "scmp_018", displayName: "Sentry Point", maxPlayers: 3, width: 256, height: 256 },
  { folderName: "scmp_019", displayName: "Finn's Revenge", maxPlayers: 2, width: 512, height: 512 },
  { folderName: "scmp_020", displayName: "Roanoke Abyss", maxPlayers: 6, width: 1024, height: 1024 },
  { folderName: "scmp_021", displayName: "Alpha 7 Quarantine", maxPlayers: 8, width: 2048, height: 2048 },
  { folderName: "scmp_022", displayName: "Artic Refuge", maxPlayers: 4, width: 512, height: 512 },
  { folderName: "scmp_023", displayName: "Varga Pass", maxPlayers: 2, width: 512, height: 512 },
  { folderName: "scmp_024", displayName: "Crossfire Canal", maxPlayers: 6, width: 1024, height: 1024 },
  { folderName: "scmp_025", displayName: "Saltrock Colony", maxPlayers: 6, width: 512, height: 512 },
  { folderName: "scmp_026", displayName: "Vya-3 Protectorate", maxPlayers: 4, width: 512, height: 512 },
  { folderName: "scmp_027", displayName: "The Scar", maxPlayers: 6, width: 1024, height: 1024 },
  { folderName: "scmp_028", displayName: "Hanna oasis", maxPlayers: 8, width: 2048, height: 2048 },
  { folderName: "scmp_029", displayName: "Betrayal Ocean", maxPlayers: 8, width: 4096, height: 4096 },
  { folderName: "scmp_030", displayName: "Frostmill Ruins", maxPlayers: 8, width: 4096, height: 4096 },
  { folderName: "scmp_031", displayName: "Four-Leaf Clover", maxPlayers: 4, width: 512, height: 512 },
  { folderName: "scmp_032", displayName: "The Wilderness", maxPlayers: 4, width: 512, height: 512 },
  { folderName: "scmp_033", displayName: "White Fire", maxPlayers: 6, width: 512, height: 512 },
  { folderName: "scmp_034", displayName: "High Noon", maxPlayers: 4, width: 512, height: 512 },
  { folderName: "scmp_035", displayName: "Paradise", maxPlayers: 4, width: 512, height: 512 },
  { folderName: "scmp_036", displayName: "Blasted Rock", maxPlayers: 4, width: 256, height: 256 },
  { folderName: "scmp_037", displayName: "Sludge", maxPlayers: 3, width: 256, height: 256 },
  { folderName: "scmp_038", displayName: "Ambush Pass", maxPlayers: 4, width: 256, height: 256 },
  { folderName: "scmp_039", displayName: "Four-Corners", maxPlayers: 4, width: 256, height: 256 },
  { folderName: "scmp_040", displayName: "The Ditch", maxPlayers: 6, width: 1024, height: 1024 },
  { folderName: "x1mp_001", displayName: "Crag Dunes", maxPlayers: 2, width: 256, height: 256 },
  { folderName: "x1mp_002", displayName: "Williamson's Bridge", maxPlayers: 2, width: 256, height: 256 },
  { folderName: "x1mp_003", displayName: "Snoey Triangle", maxPlayers: 3, width: 512, height: 512 },
  { folderName: "x1mp_004", displayName: "Haven Reef", maxPlayers: 4, width: 512, height: 512 },
  { folderName: "x1mp_005", displayName: "The Dark Heart", maxPlayers: 6, width: 512, height: 512 },
  { folderName: "x1mp_006", displayName: "Daroza's Sanctuary", maxPlayers: 4, width: 512, height: 512 },
  { folderName: "x1mp_007", displayName: "Strip Mine", maxPlayers: 4, width: 1024, height: 1024 },
  { folderName: "x1mp_008", displayName: "Thawing Glacier", maxPlayers: 6, width: 1024, height: 1024 },
  { folderName: "x1mp_009", displayName: "Liberiam Battles", maxPlayers: 8, width: 1024, height: 1024 },
  { folderName: "x1mp_010", displayName: "Shards", maxPlayers: 8, width: 2048, height: 2048 },
  { folderName: "x1mp_011", displayName: "Shuriken Island", maxPlayers: 8, width: 2048, height: 2048 },
  { folderName: "x1mp_012", displayName: "Debris", maxPlayers: 8, width: 4096, height: 4096 },
  { folderName: "x1mp_014", displayName: "Flooded Strip Mine", maxPlayers: 4, width: 1024, height: 1024 },
  { folderName: "x1mp_017", displayName: "Eye Of The Storm", maxPlayers: 4, width: 512, height: 512 },
];

// Base-game maps are not vault records, so they never appear in the vault
// lookup used by the lobby rows. Keep the same built-in catalog used by the
// reference clients and use the public preview service for their thumbnails.
const OFFICIAL_MAPS: Record<string, string> = Object.fromEntries(
  OFFICIAL_BASE_MAPS.map((m) => [m.folderName, m.displayName]),
);

/** The same catalogue by folder name, for the fields beyond the display name. */
const OFFICIAL_MAPS_BY_FOLDER = new Map(
  OFFICIAL_BASE_MAPS.map((map) => [map.folderName, map] as const),
);

const OFFICIAL_MAP_KEYS_BY_DISPLAY_NAME = new Map(
  Object.entries(OFFICIAL_MAPS).map(([key, displayName]) => [displayName.toLocaleLowerCase(), key]),
);

/**
 * The base-game map a name refers to, or `undefined`.
 *
 * Every question about a map -- what it is called, how big it is, what it
 * looks like -- goes through this, and they must all get the same answer. They
 * did not: the display name preferred this catalogue, the size preferred the
 * vault, and the picture preferred the vault's art. A lobby on a base-game map
 * the vault also holds a record for therefore showed the catalogue's name
 * beside the vault record's size and the vault record's picture, which is one
 * map's name over another map's everything else.
 */
export function officialMapFor(mapName: string): OfficialMapInfo | undefined {
  const byFolder = OFFICIAL_MAPS_BY_FOLDER.get(baseMapName(mapName));
  if (byFolder) return byFolder;
  const key = OFFICIAL_MAP_KEYS_BY_DISPLAY_NAME.get(mapName.trim().toLocaleLowerCase());
  return key ? OFFICIAL_MAPS_BY_FOLDER.get(key) : undefined;
}

type VaultMapLookup = {
  byBaseName: Map<string, MapSummary>;
  byDisplayName: Map<string, MapSummary>;
  byFolderName: Map<string, MapSummary>;
};

const VAULT_MAP_LOOKUPS = new WeakMap<MapSummary[], VaultMapLookup>();

// Remote art goes over https whatever the record says. The shell's own
// schemes are the exception: on Windows they are served as
// `http://<scheme>.localhost`, and upgraded they no longer resolve.
function secureUrl(url: string): string {
  return url.trim().replace(/^http:\/\/(?![^/?#]*\.localhost(?:[/:?#]|$))/i, "https://");
}

function uniqueUrls(urls: Array<string | undefined>): string[] {
  return [...new Set(urls.map((url) => secureUrl(url ?? "")).filter(Boolean))];
}

/**
 * Lobby payloads normally contain a map folder, but older servers and test
 * environments may send a scenario path. Reduce all of those forms to the
 * folder name used by the preview service and vault catalogue.
 */
export function normalizeMapName(mapName: string): string {
  const normalized = mapName.trim().replace(/\\/g, "/").replace(/\/+$/, "");
  const parts = normalized.split("/").filter(Boolean);
  const fileName = parts[parts.length - 1] ?? normalized;
  if (/_scenario\.lua$/i.test(fileName) && parts.length > 1) {
    return parts[parts.length - 2].toLocaleLowerCase();
  }
  return fileName
    .replace(/_scenario\.lua$/i, "")
    .replace(/\.(zip|fafmap)$/i, "")
    .toLocaleLowerCase();
}

export function baseMapName(mapName: string): string {
  return normalizeMapName(mapName).replace(/\.v\d+$/i, "");
}

/**
 * The version number a vault map folder carries (`scmp_009.v0004` is 4), or
 * `null` for a folder that states none.
 *
 * Leading zeroes go, because `v0004` is the filesystem's spelling of the
 * number and `v4` is everyone else's. A base-game map, a generated one and a
 * hand-made folder all answer `null`: they have no vault version, and a "v1"
 * invented for them would be a claim nobody made.
 */
export function mapVersionOf(mapName: string): number | null {
  const match = /\.v(\d+)$/i.exec(normalizeMapName(mapName));
  if (!match) return null;
  const version = Number.parseInt(match[1], 10);
  return Number.isFinite(version) && version > 0 ? version : null;
}

function findCoopMission(mapName: string, missions?: CoopMission[]): CoopMission | undefined {
  const coopMissions = missions ?? (typeof window !== "undefined" ? useAppStore.getState?.()?.state?.coop?.missions : []);
  if (!coopMissions || coopMissions.length === 0) return undefined;
  const normalized = normalizeMapName(mapName);
  const baseName = baseMapName(mapName);
  const cleanName = mapName.trim().toLocaleLowerCase();
  return coopMissions.find((m) => {
    const folder = normalizeMapName(m.mapFolderName);
    const missionBase = baseMapName(m.mapFolderName);
    const missionName = m.name.trim().toLocaleLowerCase();
    return (
      folder === normalized ||
      folder === baseName ||
      missionBase === normalized ||
      missionBase === baseName ||
      missionName === cleanName ||
      cleanName.includes(missionName) ||
      missionName.includes(cleanName)
    );
  });
}

function vaultMapLookup(vault: MapSummary[]): VaultMapLookup {
  const cached = VAULT_MAP_LOOKUPS.get(vault);
  if (cached) return cached;

  const lookup: VaultMapLookup = {
    byBaseName: new Map(),
    byDisplayName: new Map(),
    byFolderName: new Map(),
  };
  for (const map of vault) {
    const folderName = normalizeMapName(map.folderName);
    // Preserve Array.find's first-match behavior when aliases collide.
    if (!lookup.byFolderName.has(folderName)) lookup.byFolderName.set(folderName, map);
    const baseName = baseMapName(folderName);
    if (!lookup.byBaseName.has(baseName)) lookup.byBaseName.set(baseName, map);
    const displayName = map.displayName.toLocaleLowerCase();
    if (!lookup.byDisplayName.has(displayName)) lookup.byDisplayName.set(displayName, map);
  }
  VAULT_MAP_LOOKUPS.set(vault, lookup);
  return lookup;
}

/** Twin of `faf_domain::protocol::map_generator::is_generated_map`. */
export function isGeneratedMap(mapName: string): boolean {
  if (!mapName) return false;
  const trimmed = mapName.trim();
  const normalized = normalizeMapName(mapName);
  return (
    /^neroxis_map_generator_.+/i.test(normalized) ||
    /^(neroxis_map_generator_|neroxis\s+map\s+generator\s+).+/i.test(trimmed) ||
    trimmed.toLowerCase().startsWith("neroxis") ||
    trimmed.toLowerCase().includes("neroxis_map_generator")
  );
}

export function extractGeneratedMapSeed(mapName: string): string | undefined {
  if (!mapName) return undefined;
  const clean = mapName.trim().replace(/\.(zip|fafmap)$/i, "");
  const stdMatch = clean.match(/^neroxis_map_generator_[0-9.]+(?:-pre\d+)?_(.+)$/i);
  if (stdMatch && stdMatch[1]) {
    return stdMatch[1];
  }
  const spaceMatch = clean.match(/^neroxis\s+map\s+generator\s+[0-9.]+(?:-pre\d+)?\s+(.+)$/i);
  if (spaceMatch && spaceMatch[1]) {
    return spaceMatch[1];
  }
  const shortMatch = clean.match(/^neroxis[_\s]+([0-9.]+[_\s]+)?(.+)$/i);
  if (shortMatch && shortMatch[2]) {
    const candidate = shortMatch[2].trim();
    if (candidate.toLowerCase() !== "map generator" && candidate.toLowerCase() !== "map_generator") {
      return candidate;
    }
  }
  return undefined;
}

/**
 * What the backend writes into a vault listing when the API named no map at
 * all. Kept as a value rather than an empty string so a listing that never had
 * a map stays distinguishable from a field that was dropped on the way here.
 */
export const UNKNOWN_VAULT_MAP = "unknown map";

/** Did this listing arrive without a map? */
export function isUnknownVaultMap(mapName: string): boolean {
  const trimmed = mapName.trim();
  return trimmed === "" || trimmed.toLocaleLowerCase() === UNKNOWN_VAULT_MAP;
}

/**
 * Did this listing name a generated map only as the generator, without the
 * seed? The vault records most generated games that way, and a name without
 * its seed can neither be generated nor matched to a preview: the replay file
 * has the whole name, as it has a co-op mission's.
 */
export function isSeedlessGeneratedMap(mapName: string): boolean {
  return isGeneratedMap(mapName) && !extractGeneratedMapSeed(mapName);
}

/**
 * Prefer the technical map name from a matching local replay when a vault
 * replay only contains the generic Neroxis display name. The technical name
 * is the key used by the locally generated preview cache.
 *
 * The same file answers a second question the vault cannot: a co-op game has
 * no map version in the API, so the listing carries no map, while the replay
 * header names the mission's own folder.
 */
export function effectiveReplayMapName(replayMap: string, localMap?: string | null): string {
  if (localMap && isGeneratedMap(localMap) && Boolean(extractGeneratedMapSeed(localMap))) {
    return localMap;
  }
  if (localMap && localMap.trim() && isUnknownVaultMap(replayMap)) return localMap;
  return replayMap;
}

function fallbackDisplayName(mapName: string): string {
  return baseMapName(mapName)
    .replace(/_/g, " ")
    .replace(/\b\w/g, (letter: string) => letter.toLocaleUpperCase());
}

export function findVaultMap(vault: MapSummary[], mapName: string): MapSummary | undefined {
  return findVaultMapByFolder(vault, mapName)
    ?? vaultMapLookup(vault).byDisplayName.get(mapName.trim().toLocaleLowerCase());
}

/**
 * The catalogue entry whose *folder* a map name refers to, ignoring the
 * `.vNNNN` the name may carry and the catalogue's folder does not.
 *
 * Separate from [`findVaultMap`] because a caller deciding whether a game is
 * ranked must not fall through to a display-name match: the name it holds came
 * off the wire as a folder, and a coincidental title collision would quietly
 * mark somebody's game unranked.
 */
export function findVaultMapByFolder(vault: MapSummary[], mapName: string): MapSummary | undefined {
  const lookup = vaultMapLookup(vault);
  return lookup.byFolderName.get(normalizeMapName(mapName))
    ?? lookup.byBaseName.get(baseMapName(mapName));
}

export function mapThumbnailCandidates(
  vault: MapSummary[],
  mapName: string,
  large = false,
  missions?: CoopMission[],
  customGeneratedPreview?: string,
  customUrl?: string,
  preferCanonicalPreview = false,
): string[] {
  const isGen = isGeneratedMap(mapName);
  const normalized = normalizeMapName(mapName);

  if (isGen) {
    const generatedPreview =
      customGeneratedPreview ??
      (typeof window !== "undefined"
        ? useAppStore.getState?.()?.state?.mapGenerator?.previews?.[mapName] ||
          useAppStore.getState?.()?.state?.mapGenerator?.previews?.[normalized] ||
          useAppStore.getState?.()?.state?.mapGenerator?.previews?.[mapName.toLowerCase()]
        : undefined);

    return uniqueUrls([
      generatedPreview,
      customUrl && !isGeneratedMapPlaceholderUrl(customUrl) ? customUrl : undefined,
      GENERATED_MAP_PLACEHOLDER_URL,
    ]);
  }

  const vaultMap = findVaultMap(vault, mapName);
  const coopMission = findCoopMission(mapName, missions);
  const baseName = baseMapName(mapName);
  const officialKey = officialMapFor(mapName)?.folderName;
  const size = large ? "large" : "small";
  // Built from the folder name, as Java builds every game tile's preview
  // (`MapService.loadPreview` with the folder, escaped and lower-cased). A
  // folder with spaces in it is an old vault map's, `Phenom Spartiate v2`
  // being one, and the preview service has those too
  // (`previews/small/phenom%20spartiate%20v2.png`): leaving them out left such
  // a map with no art at all whenever the vault record was missing (#385).
  const canonicalPreviewUrls = [
    officialKey
      ? `https://content.faforever.com/maps/previews/${size}/${officialKey}.png`
      : undefined,
    normalized
      ? `https://content.faforever.com/maps/previews/${size}/${encodeURIComponent(normalized)}.png`
      : undefined,
    baseName !== normalized && baseName
      ? `https://content.faforever.com/maps/previews/${size}/${encodeURIComponent(baseName)}.png`
      : undefined,
  ];
  // Chat uses the same unmarked small art as the reference clients. Do not
  // fall through to a large preview there: large map art can include resource
  // and structure markers that are useful in map details but noisy at 22px.
  const coopPreviewUrls = large
    ? [coopMission?.thumbnailUrlLarge, coopMission?.thumbnailUrlSmall]
    : preferCanonicalPreview
      ? [coopMission?.thumbnailUrlSmall]
      : [coopMission?.thumbnailUrlSmall, coopMission?.thumbnailUrlLarge];
  const smallVaultPreview = vaultMap ? mapThumbnailUrl(vaultMap) : undefined;
  const largeVaultPreview = vaultMap ? mapThumbnailUrl(vaultMap, true) : undefined;
  const vaultPreviewUrls = large
    ? [largeVaultPreview, smallVaultPreview]
    : preferCanonicalPreview
      ? [smallVaultPreview]
      : [smallVaultPreview, largeVaultPreview];

  // A base-game map's own preview outranks any vault art, whatever the caller
  // asked for. The vault can hold a record whose folder collides with a
  // base-game one, and its art is then a picture of a different map entirely --
  // shown, in the Play tab, beside the base-game map's name.
  const canonicalFirst = preferCanonicalPreview || officialKey !== undefined;
  // And ahead of that, the same terrain out of the original game's own files
  // (`native.officialMapPreviewUrl`): the preview service's small art for
  // these maps is 100 pixels, blown up on every game tile, where this is 256
  // and needs no download. A large request keeps the service's art, which
  // draws the mass, hydro and spawn markers a detail view is for. Where the
  // game or the map is missing the shell answers 404, and the walk moves on
  // to the service as before.
  const originalGamePreview = officialKey && !large ? native.officialMapPreviewUrl(officialKey) : null;
  // The caller's own URL leads only when it is art of the size being asked
  // for. A replay listing carries `mapVersion.thumbnailUrlSmall`, and leading
  // with that for a `large` request is why an enlarged replay preview was a
  // 256 px picture blown up to nine hundred while the Play tab, which passes
  // no URL of its own, showed the full-resolution one. It stays in the list,
  // last, because for a map neither the preview service nor the vault knows it
  // is the only art there is.
  return uniqueUrls([
    originalGamePreview ?? undefined,
    ...(large ? [] : [customUrl]),
    ...(canonicalFirst ? canonicalPreviewUrls : []),
    ...coopPreviewUrls,
    ...vaultPreviewUrls,
    ...(!canonicalFirst ? canonicalPreviewUrls : []),
    ...(large ? [customUrl] : []),
  ].map((url) => url && regional(url)));
}

export function inferCoopFaction(mapName: string): CoopFaction {
  const normalized = normalizeMapName(mapName);
  if (
    normalized.includes("scca_coop_e") ||
    normalized.includes("uef") ||
    normalized.includes("theta") ||
    normalized.includes("earth") ||
    normalized.includes("black_day") ||
    normalized.includes("black day") ||
    normalized.includes("procyon")
  ) return "uef";
  if (
    normalized.includes("scca_coop_c") ||
    normalized.includes("cybran") ||
    normalized.includes("symbiont") ||
    normalized.includes("brackman") ||
    normalized.includes("hex5") ||
    normalized.includes("qai")
  ) return "cybran";
  if (
    normalized.includes("scca_coop_a") ||
    normalized.includes("aeon") ||
    normalized.includes("holy") ||
    normalized.includes("princess") ||
    normalized.includes("crusade") ||
    normalized.includes("illuminate")
  ) return "aeon";
  if (
    normalized.includes("x1ca_coop_") ||
    normalized.includes("seraphim") ||
    normalized.includes("alien") ||
    normalized.includes("ou-eatha")
  ) return "seraphim";
  return "custom";
}

export function mapPresentation(vault: MapSummary[], mapName: string, missions?: CoopMission[]): MapPresentation {
  const vaultMap = findVaultMap(vault, mapName);
  const coopMission = findCoopMission(mapName, missions);
  const officialEntry = officialMapFor(mapName);
  const thumbnailUrls = mapThumbnailCandidates(vault, mapName, false, missions);

  if (isGeneratedMap(mapName)) {
    return {
      displayName: "Neroxis Map Generator",
      thumbnailUrl: thumbnailUrls[0] || GENERATED_MAP_PLACEHOLDER_URL,
      thumbnailUrls: thumbnailUrls.length > 0 ? thumbnailUrls : [GENERATED_MAP_PLACEHOLDER_URL],
    };
  }

  if (coopMission) {
    const coopFaction = coopMission.scenarioId
      ? (typeof window !== "undefined"
          ? useAppStore.getState?.()?.state?.coop?.scenarios?.find((s) => s.id === coopMission.scenarioId)?.faction
          : undefined) ?? inferCoopFaction(coopMission.mapFolderName)
      : inferCoopFaction(coopMission.mapFolderName);
    return {
      displayName: coopMission.name,
      thumbnailUrl: thumbnailUrls[0] ?? "",
      thumbnailUrls,
      isCoop: true,
      coopFaction,
    };
  }

  const isCoopMap = /^(scca_coop_|x1ca_coop_)/i.test(normalizeMapName(mapName)) || mapName.toLowerCase().includes("coop");
  if (isCoopMap) {
    return {
      displayName: fallbackDisplayName(mapName),
      thumbnailUrl: thumbnailUrls[0] ?? "",
      thumbnailUrls,
      isCoop: true,
      coopFaction: inferCoopFaction(mapName),
    };
  }

  if (officialEntry) {
    return {
      displayName: officialEntry.displayName,
      thumbnailUrl: thumbnailUrls[0] ?? "",
      thumbnailUrls,
    };
  }
  if (vaultMap) {
    return {
      displayName: vaultMap.displayName,
      thumbnailUrl: thumbnailUrls[0] ?? "",
      thumbnailUrls,
    };
  }

  return {
    displayName: fallbackDisplayName(mapName),
    thumbnailUrl: thumbnailUrls[0] ?? "",
    thumbnailUrls,
  };
}

// ── Map size ────────────────────────────────────────────────────────────────
//
// Asked for on the game tiles: the list said which map a game was on and not
// how big it is, which is most of what "do I want this game" turns on. The
// size is not on the lobby's `Game` record at all, so it comes from whichever
// of the three sources knows this particular map.

/** Generator units per kilometre. A 512-unit map is the familiar 10 km one. */
const UNITS_PER_KM = 51.2;

export type MapSize = {
  /** `10 × 10 km`, for a tooltip or a facts list. */
  full: string;
  /**
   * `10 km` for the square maps that almost all of them are, `10 × 5 km`
   * otherwise. For the badge on a tile, where the space is a corner of a
   * thumbnail and "10 × 10 km" spends most of it repeating itself.
   */
  compact: string;
};

/**
 * A size in generator units as kilometres: `10`, `17.5`, `1.25`.
 *
 * Rounding to whole kilometres was wrong for most of the sizes that exist.
 * The generator steps in 64 units, which is 1.25 km, so a 896-unit map is
 * 17.5 km and used to be announced as 18 -- a number no map has -- and the
 * smallest maps, 64 and 128 units, were announced as 1 km and 3 km. Whole
 * kilometres stay whole; the rest get as many decimals as they need, and 64
 * units divides into 1.25 exactly, so two are always enough.
 */
export function kilometresLabel(units: number): string {
  return (units / UNITS_PER_KM).toFixed(2).replace(/\.?0+$/, "");
}

/**
 * `10 km`: a length already in kilometres, with the unit as the catalogue
 * writes it. Every map size in the client goes through this or
 * `kilometresArea`, so the unit is worded in one place.
 */
export function kilometres(size: string | number): string {
  return t("common.kilometres", { size });
}

/** `10 × 5 km`: a width and a height already in kilometres. */
export function kilometresArea(width: string | number, height: string | number): string {
  return t("common.kilometresArea", { width, height });
}

/** Both renderings of a width and height in generator units. */
export function mapSizeOf(width: number, height: number): MapSize | null {
  if (!(width > 0) || !(height > 0)) return null;
  const w = kilometresLabel(width);
  const h = kilometresLabel(height);
  return {
    full: kilometresArea(w, h),
    compact: w === h ? kilometres(w) : kilometresArea(w, h),
  };
}

/**
 * How big the map a game is on is, from whichever source knows it.
 *
 * A generated map's own name first, since it encodes the size and
 * `decodedSize` is that number once the map generator slice has read it. Then
 * the built-in catalogue of base-game maps, which is also where the name comes
 * from, so the two describe the same map. Then the vault, the authority for
 * everything anybody uploaded.
 *
 * `null` where none of the three knows, which is honest: a badge saying
 * nothing is better than one guessing 10 km because that is the common case.
 */
export function mapSize(
  vault: MapSummary[],
  mapName: string,
  decodedSize?: number,
): MapSize | null {
  if (isGeneratedMap(mapName)) {
    return decodedSize ? mapSizeOf(decodedSize, decodedSize) : null;
  }
  // The catalogue first, because the name already comes from it: a size read
  // off a colliding vault record described a different map from the one named
  // directly above it.
  const official = officialMapFor(mapName);
  if (official) return mapSizeOf(official.width, official.height);
  const vaultMap = findVaultMap(vault, mapName);
  return vaultMap ? mapSizeOf(vaultMap.width, vaultMap.height) : null;
}

// ── Labels and predicates over a vault map ──────────────────────────────
// Used by the vault, the game browser, the host dialog and the tournament map
// picker alike, so they live here rather than in the maps feature.

export function installNote(status: MapInstallStatus): string | null {
  switch (status.type) {
    case "idle":
      return null;
    case "installing":
      return t("maps.vault.working", { folder: status.payload.folderName });
    case "failed":
      return t("maps.vault.operationFailed", { reason: plainError(status.payload.reason) });
  }
}

export function sizeLabel(map: { width?: number; height?: number }): string {
  const w = map.width ?? 512;
  const h = map.height ?? 512;
  return kilometresArea(kilometresLabel(w), kilometresLabel(h));
}

export function ratingLabel(map: MapSummary): string {
  return map.reviews > 0 ? `${(map.ratingTenths / 10).toFixed(1)} (${map.reviews})` : t("maps.vault.notRated");
}

export function isOfficialMap(folderName: string): boolean {
  const match = /^(scmp|x1mp)_(\d{3})$/i.exec(folderName);
  if (!match) return false;
  const number = Number(match[2]);
  return match[1].toLocaleLowerCase() === "scmp"
    ? number >= 1 && number <= 40
    : (number >= 1 && number <= 12) || number === 14 || number === 17;
}

export function mapInstalled(map: MapSummary, installedFolders: Set<string>): boolean {
  return isOfficialMap(map.folderName) || installedFolders.has(map.folderName.toLocaleLowerCase());
}
