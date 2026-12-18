import { describe, expect, it } from "vitest";
import type { ReplayTeam } from "../../ipc/bindings";
import { isMatchmakerLeaderboard, matchmakerSideNames } from "./matchmakerSides";
import { replayWinner } from "./ReplayRoster";

const player = (name: string, outcome = "") => ({ name, faction: 1, rating: 1500, outcome, score: 0 });

const twos = [
  { team: 2, players: [player("Skrat", "VICTORY"), player("Silent_Vector_o7", "VICTORY")] },
  { team: 3, players: [player("plum-", "DEFEAT"), player("Bob", "DEFEAT")] },
] as ReplayTeam[];

describe("matchmaker side names (issue 837)", () => {
  it("is only for a game rated on a matchmaker leaderboard", () => {
    expect(isMatchmakerLeaderboard("tmm_2v2")).toBe(true);
    expect(isMatchmakerLeaderboard("ladder_1v1")).toBe(true);
    expect(isMatchmakerLeaderboard("global")).toBe(false);
    expect(isMatchmakerLeaderboard("")).toBe(false);
    expect(isMatchmakerLeaderboard(undefined)).toBe(false);
  });

  it("leaves a custom game with a matchmaker-like title alone", () => {
    const title = "Team Silent_Vector_o7 Vs Team plum-";
    expect(matchmakerSideNames({ title, leaderboard: "global" }, twos)).toBeNull();
    expect(matchmakerSideNames({ title }, twos)).toBeNull();
    expect(replayWinner(twos, matchmakerSideNames({ title, leaderboard: "global" }, twos))).toBe("Won: Team 1");
  });

  it("names each side after the title, matched by the player it is named after", () => {
    // The title's order does not have to follow the team numbers.
    const sides = matchmakerSideNames({ title: "Team plum- Vs Team Silent_Vector_o7", leaderboard: "tmm_2v2" }, twos);
    expect(sides?.get(2)).toBe("Team Silent_Vector_o7");
    expect(sides?.get(3)).toBe("Team plum-");
    expect(replayWinner(twos, sides)).toBe("Won: Team Silent_Vector_o7");
  });

  it("names a 1v1 side after its player alone, as the server titles it", () => {
    const ones = [
      { team: 2, players: [player("DillyDally", "DEFEAT")] },
      { team: 3, players: [player("Skrat", "VICTORY")] },
    ] as ReplayTeam[];
    const sides = matchmakerSideNames({ title: "DillyDally Vs Skrat", leaderboard: "ladder_1v1" }, ones);
    expect(replayWinner(ones, sides)).toBe("Won: Skrat");
  });

  it("puts a side named after a clan tag on the team the server gave it", () => {
    const sides = matchmakerSideNames({ title: "Team AEO Vs Team plum-", leaderboard: "tmm_2v2" }, twos);
    expect(sides?.get(2)).toBe("Team AEO");
    expect(sides?.get(3)).toBe("Team plum-");
    const both = matchmakerSideNames({ title: "Team AEO Vs Team XYZ", leaderboard: "tmm_2v2" }, twos);
    expect(both?.get(2)).toBe("Team AEO");
    expect(both?.get(3)).toBe("Team XYZ");
  });

  it("gives up on a title that does not name exactly two sides", () => {
    expect(matchmakerSideNames({ title: "Matchmaker Game", leaderboard: "tmm_2v2" }, twos)).toBeNull();
    expect(matchmakerSideNames({ title: "A Vs B Vs C", leaderboard: "tmm_2v2" }, twos)).toBeNull();
  });
});
