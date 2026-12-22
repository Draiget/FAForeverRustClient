// Reporting a series game by game (#866).
//
// An event with `gameResults` on (the tournament service's decision 122,
// FAForever/faf-tournaments#52) takes every game with its map, its winner or a
// draw, and its replay, and counts the score from them. These are the
// website's own rules (`gameRowsUI`, `plannedGameMaps`, `gameMapChoices` in
// public/app.results.js and app.bracket.js), kept apart from the dialogs so
// they can be read and tested on their own.

import type { BracketSide, Tourney, TourneyGame, TourneyMatch } from "../../../ipc/bindings";
import { roundKeyOf } from "../../../shared/rules/tourneyRules";
import { poolForMatch } from "./poolPresentation";

/** Who won one game, as the editor holds it. Empty until chosen. */
export type GameWinner = "team1" | "team2" | "draw" | "";

/** One row of the editor. */
export interface GameRow {
  map: string;
  winner: GameWinner;
  replay: string;
}

/** The score and numbering a list of rows comes to. */
export interface GameTally {
  score1: number;
  score2: number;
  /** Each row's game number: a draw keeps its number for the game after it. */
  numbers: number[];
  /** The number of the next game to be played. */
  next: number;
  /** Whether a side has the wins the series needs. */
  over: boolean;
}

/** Where a series starts: the confirmed score, and how many games decided it. */
export interface GameStart {
  score1: number;
  score2: number;
  played: number;
}

/** What the rows still lack, as the message to show and the game it is about. */
export type GameProblem =
  | { kind: "winner"; game: number }
  | { kind: "map"; game: number }
  | { kind: "replay"; game: number };

function needed(entry: TourneyMatch): number {
  return Math.ceil(Math.max(1, entry.bestOf) / 2);
}

/** The head start a grand final's upper-bracket side has, as a score. */
function headStart(entry: TourneyMatch): number {
  return entry.handicap > 0 ? 1 : 0;
}

/** A player's report starts from the confirmed score. */
export function confirmedStart(entry: TourneyMatch): GameStart {
  const score1 = entry.score1 !== null && entry.score1 >= 0 ? entry.score1 : headStart(entry);
  const score2 = entry.score2 !== null && entry.score2 >= 0 ? entry.score2 : 0;
  return { score1, score2, played: Math.max(0, score1 - headStart(entry) + score2) };
}

/** An organiser's report is the whole series, from its head start. */
export function seriesStart(entry: TourneyMatch): GameStart {
  return { score1: headStart(entry), score2: 0, played: 0 };
}

export function tally(entry: TourneyMatch, start: GameStart, rows: readonly GameRow[]): GameTally {
  const wins = needed(entry);
  let score1 = start.score1;
  let score2 = start.score2;
  let played = start.played;
  const numbers: number[] = [];
  for (const row of rows) {
    numbers.push(played + 1);
    if (row.winner === "team1") score1 += 1;
    if (row.winner === "team2") score2 += 1;
    if (row.winner === "team1" || row.winner === "team2") played += 1;
  }
  return { score1, score2, numbers, next: played + 1, over: score1 >= wins || score2 >= wins };
}

/**
 * The rows with `winner` set on row `index`, and every row after the game that
 * decides the series dropped: a game after it cannot have been played.
 */
export function withWinner(
  entry: TourneyMatch,
  start: GameStart,
  rows: readonly GameRow[],
  index: number,
  winner: GameWinner,
): GameRow[] {
  const next = rows.map((row, at) => (at === index ? { ...row, winner } : row));
  for (let at = 0; at < next.length; at += 1) {
    if (tally(entry, start, next.slice(0, at + 1)).over) return next.slice(0, at + 1);
  }
  return next;
}

/** A new row for the next game: after a draw on the same map, else the planned one. */
export function nextRow(event: Tourney, entry: TourneyMatch, start: GameStart, rows: readonly GameRow[]): GameRow {
  const last = rows[rows.length - 1];
  if (last !== undefined && last.winner === "draw") return { map: last.map, winner: "", replay: "" };
  const planned = plannedGameMaps(event, entry);
  return { map: planned[tally(entry, start, rows).next - 1] ?? "", winner: "", replay: "" };
}

function roundMaps(event: Tourney, bracket: BracketSide, round: number): string[] {
  const of = (key: string) => event.roundMaps.find((held) => held.round === key)?.mapIds ?? [];
  const own = of(roundKeyOf(bracket, round));
  if (own.length > 0) return own;
  if (bracket === "thirdPlace") return of(roundKeyOf("winners", round - 1));
  if (bracket === "decider") {
    const lastSwiss = Math.max(0, ...event.matches.filter((held) => held.bracket === "swiss").map((held) => held.round));
    return lastSwiss > 0 ? of(roundKeyOf("swiss", lastSwiss)) : [];
  }
  return [];
}

/**
 * The map each game is meant to be played on, by game: the veto's picks and
 * its decider; without a veto, the maps pinned to the round. A game not known
 * yet is left out.
 */
export function plannedGameMaps(event: Tourney, entry: TourneyMatch): string[] {
  const veto = entry.veto;
  if (veto !== null && (veto.picks.length > 0 || veto.decider !== null)) {
    const planned: string[] = [];
    for (const pick of veto.picks) {
      if (pick.game !== null && pick.game >= 1) planned[pick.game - 1] = pick.map;
    }
    if (veto.decider !== null && veto.decider.game >= 1) planned[veto.decider.game - 1] = veto.decider.map;
    return planned;
  }
  return roundMaps(event, entry.bracket, entry.round);
}

/**
 * The maps a game can be reported on: the planned ones first, then the rest of
 * the match's pool; with neither, or for an organiser, every map of the event.
 * Never one the viewer may not see yet.
 */
export function gameMapChoices(event: Tourney, entry: TourneyMatch): string[] {
  const seen = new Set<string>();
  const choices: string[] = [];
  const add = (id: string | undefined) => {
    if (id === undefined || id === "" || seen.has(id)) return;
    const map = event.mapDb.find((held) => held.id === id);
    if (map === undefined || map.masked) return;
    seen.add(id);
    choices.push(id);
  };
  plannedGameMaps(event, entry).forEach(add);
  if (event.vetoEnabled) poolForMatch(event, entry)?.pool.mapIds.forEach(add);
  if (choices.length === 0 || event.viewer.organiser) event.mapDb.forEach((map) => add(map.id));
  return choices;
}

/**
 * The first thing the rows lack, or null. A player's report needs a map
 * wherever there are maps to choose from, and a replay for every game won; an
 * organiser's needs neither.
 */
export function gameProblem(
  entry: TourneyMatch,
  start: GameStart,
  rows: readonly GameRow[],
  options: { mapsOffered: boolean; strict: boolean },
): GameProblem | null {
  const { numbers } = tally(entry, start, rows);
  for (let at = 0; at < rows.length; at += 1) {
    const row = rows[at];
    const game = numbers[at];
    if (row.winner === "") return { kind: "winner", game };
    if (options.strict && options.mapsOffered && row.map === "") return { kind: "map", game };
    if (options.strict && row.winner !== "draw" && row.replay === "") return { kind: "replay", game };
  }
  return null;
}

/** The rows as the report sends them. The service numbers the games itself. */
export function gamesOf(entry: TourneyMatch, start: GameStart, rows: readonly GameRow[]): TourneyGame[] {
  const { numbers } = tally(entry, start, rows);
  return rows.map((row, at) => ({
    number: numbers[at],
    map: row.map === "" ? null : row.map,
    winner: row.winner === "team1" ? entry.team1 : row.winner === "team2" ? entry.team2 : null,
    replay: row.replay,
  }));
}

/** Stored games as editor rows, for an organiser's correction. */
export function rowsOf(entry: TourneyMatch, games: readonly TourneyGame[]): GameRow[] {
  return games.map((game) => ({
    map: game.map ?? "",
    winner:
      game.winner === null
        ? "draw"
        : game.winner === entry.team1
          ? "team1"
          : game.winner === entry.team2
            ? "team2"
            : "",
    replay: game.replay,
  }));
}
