// The games of a series, one row each, for an event that reports game by game
// (#866): the editor both report dialogs use, and the table the match details
// and the confirming side read. The rules live in `gameReport.ts`.

import { Button } from "../../../design-system/Button";
import { Select } from "../../../design-system/Select";
import type { Tourney, TourneyGame, TourneyMatch } from "../../../ipc/bindings";
import { useTranslation } from "../../../i18n/useTranslation";
import {
  gameMapChoices,
  nextRow,
  tally,
  withWinner,
  type GameProblem,
  type GameRow,
  type GameStart,
  type GameWinner,
} from "./gameReport";

function teamLabel(event: Tourney, teamId: string | null, fallback: string): string {
  const team = event.teams.find((candidate) => candidate.id === teamId);
  if (team === undefined) return fallback;
  const named = team.name.trim();
  if (named !== "") return named;
  return event.players.find((player) => player.id === team.playerIds[0])?.name ?? fallback;
}

function mapLabel(event: Tourney, id: string): string {
  return event.mapDb.find((held) => held.id === id)?.name ?? id;
}

interface GameRowsEditorProps {
  event: Tourney;
  entry: TourneyMatch;
  start: GameStart;
  rows: GameRow[];
  onChange: (rows: GameRow[]) => void;
  /** Rows that must stay: a player sends at least one game. */
  minimum: number;
  /** The organiser's rows: no replay or map required. */
  lenient: boolean;
  problem: GameProblem | null;
}

export function GameRowsEditor({ event, entry, start, rows, onChange, minimum, lenient, problem }: GameRowsEditorProps) {
  const { t } = useTranslation();
  const choices = gameMapChoices(event, entry);
  const counted = tally(entry, start, rows);
  const tbd = t("tournaments.bracket.tbd");
  const name1 = teamLabel(event, entry.team1, tbd);
  const name2 = teamLabel(event, entry.team2, tbd);
  const winners: { value: GameWinner; label: string }[] = [
    { value: "team1", label: name1 },
    { value: "team2", label: name2 },
    { value: "draw", label: t("tournaments.games.draw") },
  ];
  const set = (index: number, change: Partial<GameRow>) =>
    onChange(rows.map((row, at) => (at === index ? { ...row, ...change } : row)));

  return (
    <div className="tournament-games-editor">
      {rows.length === 0 && <p className="muted">{t("tournaments.games.none")}</p>}
      {rows.map((row, index) => (
        <div className="tournament-games-row" key={index}>
          <span className="tournament-games-number">
            {t("tournaments.mapblock.gameLabel", { number: counted.numbers[index] })}
            {index > 0 && rows[index - 1].winner === "draw" && (
              <span className="muted"> {t("tournaments.games.again")}</span>
            )}
          </span>
          {choices.length > 0 && (
            <Select<string>
              className="tournament-games-map"
              label={t("tournaments.games.map")}
              placeholder={t("tournaments.games.chooseMap")}
              value={row.map}
              options={[
                ...(lenient ? [{ value: "", label: t("tournaments.games.noMap") }] : []),
                ...choices.map((id) => ({ value: id, label: mapLabel(event, id) })),
              ]}
              onChange={(map) => set(index, { map })}
            />
          )}
          <div className="tournament-games-winner" role="group" aria-label={t("tournaments.games.winner")}>
            {winners.map((option) => (
              <Button
                key={option.value}
                variant={row.winner === option.value ? "primary" : undefined}
                aria-pressed={row.winner === option.value}
                onClick={() => onChange(withWinner(entry, start, rows, index, option.value))}
              >
                {option.label}
              </Button>
            ))}
          </div>
          <input
            type="text"
            className="tournament-games-replay"
            inputMode="numeric"
            autoComplete="off"
            maxLength={24}
            aria-label={t("tournaments.games.replayId")}
            placeholder={t(lenient || row.winner === "draw" ? "tournaments.games.replayOptional" : "tournaments.games.replayId")}
            value={row.replay}
            onChange={(changed) => set(index, { replay: changed.target.value.replace(/\D/g, "").slice(0, 24) })}
          />
        </div>
      ))}
      <div className="tournament-detail-actions">
        <Button disabled={counted.over} onClick={() => onChange([...rows, nextRow(event, entry, start, rows)])}>
          {t("tournaments.games.add")}
        </Button>
        {rows.length > minimum && (
          <Button onClick={() => onChange(rows.slice(0, -1))}>{t("tournaments.games.removeLast")}</Button>
        )}
      </div>
      <p className="tournament-games-score">
        {t("tournaments.games.score", { team1: name1, team2: name2, score: `${counted.score1}–${counted.score2}` })}
        {counted.over && <span className="muted"> {t("tournaments.games.decided")}</span>}
      </p>
      {problem !== null && (
        <p className="muted" role="status">
          {t(
            problem.kind === "winner"
              ? "tournaments.games.problemWinner"
              : problem.kind === "map"
                ? "tournaments.games.problemMap"
                : "tournaments.games.problemReplay",
            { game: problem.game },
          )}
        </p>
      )}
    </div>
  );
}

interface GamesTableProps {
  event: Tourney;
  games: TourneyGame[];
  /** Play a game's replay in the client. */
  onWatch?: (uid: number) => void;
}

/** A series' games as reported: number, map, winner or a draw, replay. */
export function GamesTable({ event, games, onWatch }: GamesTableProps) {
  const { t } = useTranslation();
  if (games.length === 0) return null;
  const tbd = t("tournaments.bracket.tbd");
  const hasMap = games.some((game) => game.map !== null);
  return (
    <table className="tournament-games-table">
      <thead>
        <tr>
          <th>{t("tournaments.games.game")}</th>
          {hasMap && <th>{t("tournaments.games.map")}</th>}
          <th>{t("tournaments.games.winner")}</th>
          <th>{t("tournaments.games.replay")}</th>
        </tr>
      </thead>
      <tbody>
        {games.map((game, index) => {
          const uid = Number(game.replay);
          return (
            <tr key={index} className={game.winner === null ? "is-draw" : undefined}>
              <td className="mono">{game.number}</td>
              {hasMap && <td>{game.map === null ? "" : mapLabel(event, game.map)}</td>}
              <td>
                {game.winner === null ? (
                  <span className="muted">{t("tournaments.games.draw")}</span>
                ) : (
                  teamLabel(event, game.winner, tbd)
                )}
              </td>
              <td className="mono">
                {onWatch !== undefined && Number.isSafeInteger(uid) && uid > 0 ? (
                  <button
                    type="button"
                    className="tournament-link-button mono"
                    title={t("tournaments.matches.watchReplay")}
                    onClick={() => onWatch(uid)}
                  >
                    {uid}
                  </button>
                ) : (
                  game.replay
                )}
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}
