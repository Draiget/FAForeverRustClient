// The two sides of a matchmaker game, named the way the server titled it
// (issue 837).
//
// A replay's teams are slot numbers: FAF team 2 reads "Team 1", team 3 "Team
// 2". In a custom game that is what the host set up and is kept. In a
// matchmaker game nobody chose either number, and the server already named the
// sides when it made the game: `server/ladder_service/game_name.py` titles it
// "<side> Vs <side>", each side the lone player's login, or "Team <clan tag or
// first player>" for a larger one. Those names are what the result should say.
//
// Only a matchmaker game: a custom game may be titled "Team A Vs Team B" by its
// host, and naming its sides after the title would invent a matchup. The vault
// tells them apart by leaderboard (see `VaultReplay::leaderboard`); a local
// file carries no leaderboard and keeps its slot numbers.

// The server's words, parsed out of a title and never shown as they are.
const SIDE_SEPARATOR = " Vs ";
const TEAM_PREFIX = /^Team /;

/** Whether a game rated on this leaderboard came from the matchmaker. */
export function isMatchmakerLeaderboard(leaderboard: string | undefined): boolean {
  return leaderboard !== undefined && leaderboard !== "" && leaderboard !== "global";
}

interface SideTeam {
  team: number;
  players: readonly { name: string }[];
}

/**
 * Each playing team's name from the title, keyed by its team number, or
 * `null` when the game is not a matchmaker game or its title does not name
 * exactly its two sides.
 *
 * A side is matched to the team holding the player it is named after. A side
 * named after a clan tag has no such player, and takes the team the server put
 * it on: the first side is team 2, the second team 3.
 */
export function matchmakerSideNames(
  replay: { title: string; leaderboard?: string },
  teams: readonly SideTeam[],
): ReadonlyMap<number, string> | null {
  if (!isMatchmakerLeaderboard(replay.leaderboard)) return null;
  const sides = replay.title.split(SIDE_SEPARATOR).map((side) => side.trim());
  if (sides.length !== 2 || sides.some((side) => side === "")) return null;
  const playing = teams.filter((team) => team.team >= 0).sort((a, b) => a.team - b.team);
  if (playing.length !== 2) return null;

  const named = new Map<number, string>();
  for (const side of sides) {
    const lead = side.replace(TEAM_PREFIX, "").toLocaleLowerCase();
    const team = playing.find((candidate) =>
      !named.has(candidate.team)
      && candidate.players.some((player) => player.name.toLocaleLowerCase() === lead));
    if (team) named.set(team.team, side);
  }
  if (named.size === 1) {
    const other = playing.find((team) => !named.has(team.team));
    const unused = sides.find((side) => ![...named.values()].includes(side));
    if (other && unused !== undefined) named.set(other.team, unused);
  }
  if (named.size === 2) return named;
  return new Map(playing.map((team, index) => [team.team, sides[index]]));
}
