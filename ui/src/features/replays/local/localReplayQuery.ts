import type { LocalReplay, ReplayNote } from "../../../ipc/bindings";
import { noteForReplay } from "../../../shared/rules/replayNotes";
import { matchesLocalGameMode, type LocalGameMode } from "./localGameModes";

export type LocalReplaySortField = "date" | "title" | "map" | "players" | "size";
export type LocalReplayStatusFilter = "all" | LocalReplay["status"];

export interface LocalReplayQuery {
  player: string;
  exactPlayer: boolean;
  /**
   * The slot the first named player sat in, or with no name the slot anybody
   * sat in: the army table's `StartSpot`, 1-based (#791). The same rule as
   * the vault's `ReplayQuery::player_slot`.
   */
  playerSlot: number | null;
  map: string;
  replayId: string;
  /** The exact featured mod, as free text: `fafbeta`, `nomads`. */
  mod: string;
  /**
   * Custom, a matchup size, or co-op: a different question from `mod`, and a
   * question the file answers from its roster rather than from its mod.
   */
  gameMode: LocalGameMode;
  title: string;
  /** Words from the reader's own comment or tags on the replay (#324). */
  note: string;
  /** The reader's own tags: any of them matches (#324). */
  tags: string[];
  recorder: string;
  simMod: string;
  minRating: number | null;
  maxRating: number | null;
  /**
   * Leave out games that lasted less than this, or `null` for no floor. A
   * file that does not say how long its game lasted is kept: it cannot be
   * told apart from a long one, and hiding it would lose real games.
   */
  minDurationMinutes: number | null;
  after: string;
  before: string;
  status: LocalReplayStatusFilter;
  onlyWatchable: boolean;
  sortBy: LocalReplaySortField;
  sortDescending: boolean;
}

export const EMPTY_LOCAL_REPLAY_QUERY: LocalReplayQuery = {
  player: "",
  // Same default as the vault search: a name means that player, not everyone
  // whose name contains it.
  exactPlayer: true,
  playerSlot: null,
  map: "",
  replayId: "",
  mod: "",
  gameMode: "",
  title: "",
  note: "",
  tags: [],
  recorder: "",
  simMod: "",
  minRating: null,
  maxRating: null,
  minDurationMinutes: null,
  after: "",
  before: "",
  status: "all",
  onlyWatchable: false,
  sortBy: "date",
  sortDescending: true,
};

export function localReplayTimestamp(replay: LocalReplay): number {
  return (replay.startTime ?? replay.modifiedTime) * 1000;
}

function contains(value: string, query: string): boolean {
  return value.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase());
}

function dateBoundary(value: string, endOfDay: boolean): number | null {
  if (!value) return null;
  const suffix = endOfDay ? "T23:59:59.999" : "T00:00:00.000";
  const parsed = new Date(`${value}${suffix}`).getTime();
  return Number.isNaN(parsed) ? null : parsed;
}

function playerCount(replay: LocalReplay): number {
  return replay.numPlayers || replay.teams.reduce((sum, team) => sum + team.players.length, 0);
}

export function filterLocalReplays(
  replays: LocalReplay[],
  query: LocalReplayQuery,
  mapDisplayName: (replay: LocalReplay) => string = (replay) => replay.map,
  replayNotes: readonly ReplayNote[] = [],
): LocalReplay[] {
  const targetPlayers = query.player
    .split(",")
    .map((p) => p.trim().toLocaleLowerCase())
    .filter(Boolean);
  const replayId = query.replayId.trim().replace(/^#/, "");
  const after = dateBoundary(query.after, false);
  const before = dateBoundary(query.before, true);
  const noteWords = query.note.toLocaleLowerCase().split(/\s+/).filter(Boolean);
  const tags = new Set(query.tags.map(tag => tag.toLocaleLowerCase()));
  const matchesNotes = (replay: LocalReplay): boolean => {
    if (noteWords.length === 0 && tags.size === 0) return true;
    const note = noteForReplay(replayNotes, replay.uid, replay.path);
    if (!note) return false;
    const text = noteWords.length > 0 ? [note.comment, ...note.tags].join(" ").toLocaleLowerCase() : "";
    return noteWords.every(word => text.includes(word))
      && (tags.size === 0 || note.tags.some(tag => tags.has(tag.toLocaleLowerCase())));
  };
  const mapNames = new Map<LocalReplay, string>();
  const mapName = (replay: LocalReplay): string => {
    let name = mapNames.get(replay);
    if (name === undefined) {
      name = mapDisplayName(replay);
      mapNames.set(replay, name);
    }
    return name;
  };

  const slot = query.playerSlot !== null && query.playerSlot > 0 ? query.playerSlot : null;
  const filtered = replays.filter((replay) => {
    const players = targetPlayers.length > 0 || slot !== null
      ? replay.teams.flatMap((team) => team.players)
      : [];
    const named = (name: string, target: string) => {
      const normalized = name.toLocaleLowerCase();
      return query.exactPlayer ? normalized === target : normalized.includes(target);
    };
    const matchesPlayer = targetPlayers.length === 0 || targetPlayers.every((target, index) =>
      players.some((player) =>
        // The slot narrows the first name only, as it does in the vault.
        named(player.name, target) && (index > 0 || slot === null || player.startSpot === slot))
      // An observer has no army, so the teams leave out a player who only
      // watched. The recorder is who saved the file, and was in the game
      // either way: without this "My replays" hid every game the player
      // hosted or joined as an observer (issue 841). It has no slot.
      || (index > 0 || slot === null) && replay.recorder !== "" && named(replay.recorder, target)
    );
    const matchesSlot = slot === null
      || targetPlayers.length > 0
      || players.some((player) => player.startSpot === slot);
    const timestamp = localReplayTimestamp(replay);
    return matchesPlayer
      && matchesSlot
      && (!query.map || contains(replay.map, query.map) || contains(mapName(replay), query.map))
      && (!replayId || replay.uid !== null && String(replay.uid).includes(replayId))
      && (!query.mod || contains(replay.modName, query.mod))
      && matchesLocalGameMode(replay, query.gameMode)
      && (!query.title || contains(replay.title || replay.fileName, query.title))
      && matchesNotes(replay)
      && (!query.recorder || contains(replay.recorder, query.recorder))
      && (!query.simMod || replay.simMods.some((mod) => contains(mod, query.simMod)))
      && (query.minRating === null || replay.averageRating !== null && replay.averageRating >= query.minRating)
      && (query.maxRating === null || replay.averageRating !== null && replay.averageRating <= query.maxRating)
      && (query.minDurationMinutes === null
        || replay.durationSeconds === null
        || replay.durationSeconds >= query.minDurationMinutes * 60)
      && (query.status === "all" || replay.status === query.status)
      && (!query.onlyWatchable || replay.watchable)
      && (after === null || timestamp >= after)
      && (before === null || timestamp <= before);
  });

  const direction = query.sortDescending ? -1 : 1;
  return filtered.sort((left, right) => {
    let comparison = 0;
    switch (query.sortBy) {
      case "title": comparison = (left.title || left.fileName).localeCompare(right.title || right.fileName); break;
      case "map": comparison = mapName(left).localeCompare(mapName(right)); break;
      case "players": comparison = playerCount(left) - playerCount(right); break;
      case "size": comparison = left.fileSizeBytes - right.fileSizeBytes; break;
      case "date": comparison = localReplayTimestamp(left) - localReplayTimestamp(right); break;
    }
    return comparison * direction;
  });
}

export function localReplayAdvancedFilterCount(query: LocalReplayQuery): number {
  return [
    query.exactPlayer,
    // The slot filter sits under More filters (#791).
    query.playerSlot != null,
    query.mod !== "",
    query.title !== "",
    query.note.trim() !== "",
    query.tags.length > 0,
    query.recorder !== "",
    query.simMod !== "",
    query.after !== "" || query.before !== "",
    query.onlyWatchable,
  ].filter(Boolean).length;
}

/// How far into the folder the details have to be read for the page on screen.
///
/// The backend lists every replay it finds but only reads the headers of the
/// newest `limit` of them, and the rest arrive as `unread`: a file name, a date
/// and a size, with no title, map or roster. Whether those rows reach the list
/// depends on the query. A player filter drops them, because a replay with no
/// roster matches nobody, so the pager ends where the read files end. With no
/// player filter they are listed like any other, so page 11 of a large archive
/// is reachable, sits well inside the pager, and shows nothing but file names
/// until someone asks for those headers.
///
/// Returns the limit to ask for, or `null` when what is loaded already covers
/// the page. `atLastPage` keeps the older behaviour for the filtered case:
/// arriving at the end of the results asks for the next batch, since there
/// would otherwise be no page to walk onto.
export function nextLocalDetailLimit(options: {
  /// Every replay the backend reported, newest first: that order is what the
  /// read limit counts along.
  all: LocalReplay[];
  /// The replays the current page renders.
  page: LocalReplay[];
  /// How many headers have been asked for so far.
  detailLimit: number;
  atLastPage: boolean;
  batch: number;
}): number | null {
  const { all, page, detailLimit, atLastPage, batch } = options;
  if (detailLimit >= all.length) return null;

  let depth = 0;
  if (page.some((replay) => replay.status === "unread")) {
    const positions = new Map(all.map((replay, index) => [replay.path, index]));
    for (const replay of page) {
      if (replay.status !== "unread") continue;
      const index = positions.get(replay.path);
      if (index !== undefined) depth = Math.max(depth, index + 1);
    }
  }

  if (depth <= detailLimit && !atLastPage) return null;
  return Math.min(all.length, Math.max(depth, detailLimit + batch));
}
