import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { cardPlayerTitle, mergeReplayTeamsWithLocal, parseOutcome, outcomeLabel, ReplayCardRoster, ReplayDetailRoster, replayWinner } from "./ReplayRoster";
import type { LocalReplayTeam, ReplayTeam } from "../../ipc/bindings";

describe("ReplayRoster outcomes", () => {
  it("parses victory, defeat, draw, and mutual draw correctly", () => {
    expect(parseOutcome("VICTORY")).toBe("victory");
    expect(parseOutcome("victory")).toBe("victory");
    expect(parseOutcome("DEFEAT")).toBe("defeat");
    expect(parseOutcome("defeat")).toBe("defeat");
    expect(parseOutcome("DRAW")).toBe("draw");
    expect(parseOutcome("draw")).toBe("draw");
    expect(parseOutcome("MUTUAL_DRAW")).toBe("draw");
    expect(parseOutcome("mutual_draw")).toBe("draw");
    expect(parseOutcome("UNKNOWN")).toBe("");
    expect(parseOutcome("")).toBe("");
  });

  it("translates outcome kinds to localized labels", () => {
    expect(outcomeLabel("victory")).toBe("Victory");
    expect(outcomeLabel("defeat")).toBe("Defeat");
    expect(outcomeLabel("draw")).toBe("Draw");
    expect(outcomeLabel("MUTUAL_DRAW")).toBe("Draw");
    expect(outcomeLabel("")).toBe("");
  });

  it("renders draw outcome on team headers when revealed", () => {
    const teams: ReplayTeam[] = [
      {
        team: 2,
        players: [
          {
            name: "Player1",
            faction: 1,
            rating: 1500,
            outcome: "DRAW",
            score: 0,
          },
        ],
      },
      {
        team: 3,
        players: [
          {
            name: "Player2",
            faction: 2,
            rating: 1500,
            outcome: "MUTUAL_DRAW",
            score: 0,
          },
        ],
      },
    ];

    const markup = renderToStaticMarkup(
      <ReplayDetailRoster teams={teams} showResults={true} />,
    );

    expect(markup).toContain('class="replay-team-outcome draw"');
    expect(markup).toContain("Draw");
  });

  it("renders a player's avatar before the faction marker", () => {
    const teams: ReplayTeam[] = [
      {
        team: 2,
        players: [
          {
            name: "Player1",
            avatarUrl: "https://example.test/player1.png",
            faction: 1,
            rating: 1500,
            outcome: "",
            score: null,
          },
        ],
      },
    ];

    const markup = renderToStaticMarkup(<ReplayDetailRoster teams={teams} />);

    expect(markup).toContain('class="replay-player-avatar"');
    expect(markup).toContain('src="https://example.test/player1.png"');
    expect(markup.indexOf("replay-player-avatar")).toBeLessThan(markup.indexOf("replay-player-faction"));
  });

  it("fills missing player ratings from matching local replay metadata", () => {
    const teams: ReplayTeam[] = [{
      team: 2,
      players: [
        { name: "Player1", faction: 1, rating: null, outcome: "", score: null },
        { name: "Player2", faction: 1, rating: 1500, outcome: "", score: null },
      ],
    }];
    const localTeams: LocalReplayTeam[] = [{
      // Local replay headers and the vault API can number the same team
      // differently. The player-name fallback should still merge the rating.
      team: "1",
      players: [
        { name: "player1", faction: 1, rating: 1200 },
        { name: "Player2", faction: 1, rating: 1400 },
      ],
    }];

    const merged = mergeReplayTeamsWithLocal(teams, localTeams);

    expect(merged[0].players[0].rating).toBe(1200);
    expect(merged[0].players[1].rating).toBe(1500);
  });

  // The vault's roster is one row per account, so it cannot name an AI. The
  // replay's own army table can, the grid card reads it and showed them, and
  // the panel took the server's list instead: the same game had two different
  // lineups depending on where it was looked at.
  it("adds players the replay file has and the vault listing cannot", () => {
    const teams: ReplayTeam[] = [{
      team: 2,
      players: [{ name: "Player1", faction: 1, rating: 1500, outcome: "", score: null }],
    }];
    const localTeams: LocalReplayTeam[] = [
      // Numbered as the engine numbers them, which is not how the vault does.
      { team: "3", players: [{ name: "Player1", faction: 1, rating: null }] },
      { team: "4", players: [
        { name: "Thel-Ilthow (AI: Adaptive)", faction: 4, rating: null, ai: true },
        { name: "June (AI: Adaptive)", faction: 2, rating: null, ai: true },
      ] },
    ];

    const merged = mergeReplayTeamsWithLocal(teams, localTeams);

    expect(merged).toHaveLength(2);
    expect(merged[0].players.map((player) => player.name)).toEqual(["Player1"]);
    expect(merged[1].team).toBe(4);
    expect(merged[1].players.map((player) => player.name))
      .toEqual(["Thel-Ilthow (AI: Adaptive)", "June (AI: Adaptive)"]);
    expect(merged[1].players[0].faction).toBe(4);
  });

  // The team numbers disagree between the two sources often enough that the
  // key cannot be trusted, so where a local team landed is read off the
  // players that are in both.
  it("puts an AI on the listed team its human team mates ended up in", () => {
    const teams: ReplayTeam[] = [{
      team: 2,
      players: [{ name: "Player1", faction: 1, rating: 1500, outcome: "", score: null }],
    }];
    const localTeams: LocalReplayTeam[] = [{
      team: "7",
      players: [
        { name: "player1", faction: 1, rating: 1400 },
        { name: "Shun-Ushi (AIx: random)", faction: 4, rating: null, ai: true },
      ],
    }];

    const merged = mergeReplayTeamsWithLocal(teams, localTeams);

    expect(merged).toHaveLength(1);
    expect(merged[0].team).toBe(2);
    expect(merged[0].players.map((player) => player.name))
      .toEqual(["Player1", "Shun-Ushi (AIx: random)"]);
  });

  // The reported case: the vault names an account as it is called today, the
  // file as it was called when the game was played. A player renamed since is
  // missing from the listing by name without being missing from the game, and
  // appending them showed the same person twice, once under each name.
  it("does not add a renamed player a second time under the old name", () => {
    const teams: ReplayTeam[] = [{
      team: 2,
      players: [
        { name: "Farms", faction: 1, rating: 1900, outcome: "", score: null },
        { name: "Player2", faction: 2, rating: 1500, outcome: "", score: null },
      ],
    }];
    const localTeams: LocalReplayTeam[] = [{
      team: "2",
      players: [
        { name: "farmsletje", faction: 1, rating: 1900, ai: false },
        { name: "Player2", faction: 2, rating: 1500, ai: false },
      ],
    }];

    const merged = mergeReplayTeamsWithLocal(teams, localTeams);

    expect(merged).toHaveLength(1);
    expect(merged[0].players.map((player) => player.name)).toEqual(["Farms", "Player2"]);
  });

  it("leaves an online-only lineup alone", () => {
    const teams: ReplayTeam[] = [{
      team: 2,
      players: [{ name: "Player1", faction: 1, rating: 1500, outcome: "", score: null }],
    }];

    expect(mergeReplayTeamsWithLocal(teams, undefined)).toEqual(teams);
    expect(mergeReplayTeamsWithLocal(teams, [])).toEqual(teams);
  });

  it("renders a player rating in the detail lineup", () => {
    const teams: ReplayTeam[] = [{
      team: 2,
      players: [{ name: "Player1", faction: 1, rating: 1500, outcome: "", score: null }],
    }];

    const markup = renderToStaticMarkup(<ReplayDetailRoster teams={teams} />);

    expect(markup).toContain('class="replay-player-rating"');
    expect(markup).toContain(">(1500)</span>");
  });

  it("splits single-team rosters with more than 4 players into 2 balanced columns", () => {
    const teams: ReplayTeam[] = [{
      team: 1,
      players: [
        { name: "P1", faction: 1, rating: 1000, outcome: "", score: null },
        { name: "P2", faction: 2, rating: 1100, outcome: "", score: null },
        { name: "P3", faction: 3, rating: 1200, outcome: "", score: null },
        { name: "P4", faction: 4, rating: 1300, outcome: "", score: null },
        { name: "P5", faction: 1, rating: 1400, outcome: "", score: null },
        { name: "P6", faction: 2, rating: 1500, outcome: "", score: null },
        { name: "P7", faction: 3, rating: 1600, outcome: "", score: null },
        { name: "P8", faction: 4, rating: 1700, outcome: "", score: null },
      ],
    }];

    const cardMarkup = renderToStaticMarkup(<ReplayCardRoster teams={teams} />);
    expect(cardMarkup).toContain('data-sole-team="true"');
    expect(cardMarkup).toContain('class="replay-card-team-roster is-split"');
    expect(cardMarkup).toContain('grid-template-rows:repeat(4, auto)');

    const detailMarkup = renderToStaticMarkup(<ReplayDetailRoster teams={teams} />);
    expect(detailMarkup).toContain('data-sole-team="true"');
    expect(detailMarkup).toContain('class="replay-detail-roster is-split"');
    expect(detailMarkup).toContain('grid-template-rows:repeat(4, auto)');
    expect(detailMarkup).not.toContain('class="replay-detail-team-title"');
  });

  it("omits inner team header in single-team replays without results, but shows outcome when revealed", () => {
    const teams: ReplayTeam[] = [{
      team: 2,
      players: [
        { name: "P1", faction: 1, rating: 1000, outcome: "VICTORY", score: 100 },
      ],
    }];

    const hiddenMarkup = renderToStaticMarkup(<ReplayDetailRoster teams={teams} showResults={false} />);
    expect(hiddenMarkup).not.toContain('class="replay-detail-team-title"');
    expect(hiddenMarkup).not.toContain("Team 1");

    const revealedMarkup = renderToStaticMarkup(<ReplayDetailRoster teams={teams} showResults={true} />);
    expect(revealedMarkup).toContain('class="replay-detail-team-title"');
    expect(revealedMarkup).toContain('class="replay-team-outcome victory"');
    expect(revealedMarkup).not.toContain("Team 1");
  });

  it("gives a lone team its heading above the card, without a summed rating", () => {
    const teams: ReplayTeam[] = [{
      team: 1,
      players: [
        { name: "P1", faction: 1, rating: 1000, outcome: "", score: null },
        { name: "P2", faction: 2, rating: 1100, outcome: "", score: null },
      ],
    }];

    const markup = renderToStaticMarkup(<ReplayDetailRoster teams={teams} titlesAbove />);
    expect(markup).toContain('class="replay-detail-team-heading"');
    expect(markup).toContain("Free for all");
    expect(markup).not.toContain("replay-detail-team-heading-rating");
  });

  it("labels the sole player team as Players when observers are present", () => {
    const teams: ReplayTeam[] = [
      {
        team: 2,
        players: [{ name: "Player1", faction: 1, rating: 1500, outcome: "", score: null }],
      },
      {
        team: -1,
        players: [{ name: "Obs1", faction: 0, rating: null, outcome: "", score: null }],
      },
    ];

    const markup = renderToStaticMarkup(<ReplayDetailRoster teams={teams} />);
    expect(markup).toContain("Players");
    expect(markup).toContain("Observers");
    expect(markup).not.toContain("Team 1");
  });

  it("matches renamed players by rating without creating duplicate rows", () => {
    const teams: ReplayTeam[] = [
      {
        team: 2,
        players: [
          { name: "KnownSniper", faction: 1, rating: 2731, outcome: "VICTORY", score: 100 },
          { name: "BrainDeadCommand", faction: 3, rating: 2240, outcome: "VICTORY", score: 90 },
          { name: "UnchangedPlayer", faction: 2, rating: 1800, outcome: "VICTORY", score: 80 },
        ],
      },
    ];

    const localTeams: LocalReplayTeam[] = [
      {
        team: "2",
        players: [
          { name: "TheWeakie", faction: 1, rating: 2731 },
          { name: "Protect", faction: 3, rating: 2240 },
          { name: "UnchangedPlayer", faction: 2, rating: 1800 },
        ],
      },
    ];

    const merged = mergeReplayTeamsWithLocal(teams, localTeams);

    // There should still only be 3 players, not 5
    expect(merged[0].players).toHaveLength(3);

    expect(merged[0].players[0].name).toBe("KnownSniper");
    expect(merged[0].players[0].alias).toBe("TheWeakie");

    expect(merged[0].players[1].name).toBe("BrainDeadCommand");
    expect(merged[0].players[1].alias).toBe("Protect");

    expect(merged[0].players[2].name).toBe("UnchangedPlayer");
    expect(merged[0].players[2].alias).toBeUndefined();
  });

  it("renders renamed player alias in ReplayDetailRoster and tooltip", () => {
    const teams = [
      {
        team: 2,
        players: [
          { name: "KnownSniper", alias: "TheWeakie", faction: 1, rating: 2731, outcome: "", score: null },
        ],
      },
    ];

    const markup = renderToStaticMarkup(<ReplayDetailRoster teams={teams} />);

    expect(markup).toContain('class="replay-player-alias"');
    expect(markup).toContain("(TheWeakie)");
    expect(markup).toContain('title="played as TheWeakie"');
    expect(markup).toContain("KnownSniper");
  });

  it("includes played-as alias in ReplayCardRoster titles", () => {
    const teams = [
      {
        team: 2,
        players: [
          { name: "KnownSniper", alias: "TheWeakie", faction: 1, rating: 2731, outcome: "", score: null },
        ],
      },
    ];

    const interactiveMarkup = renderToStaticMarkup(<ReplayCardRoster teams={teams} interactive={true} />);
    expect(interactiveMarkup).toContain("KnownSniper");
    expect(interactiveMarkup).toContain("played as TheWeakie");

    const nonInteractiveMarkup = renderToStaticMarkup(<ReplayCardRoster teams={teams} interactive={false} />);
    expect(nonInteractiveMarkup).toContain('title="played as TheWeakie"');
  });

  it("promises no actions on a card, where a left click opens the replay (#629)", () => {
    const teams = [
      { team: 2, players: [{ name: "Vmcsnekke", faction: 1, rating: 1504, outcome: "", score: null }] },
    ] as ReplayTeam[];
    const markup = renderToStaticMarkup(<ReplayCardRoster teams={teams} onPlayerMenu={() => {}} />);
    expect(markup).not.toContain("Actions for");
    // Nor the bare name, which only repeats what the row shows.
    expect(markup).not.toContain('title="Vmcsnekke"');
  });

  it("names a player on hover only where the row cut the name short (#629)", () => {
    const fits = { scrollWidth: 80, clientWidth: 80 } as Element;
    const cut = { scrollWidth: 120, clientWidth: 80 } as Element;
    expect(cardPlayerTitle("Vmcsnekke", undefined, fits)).toBe("");
    expect(cardPlayerTitle("Vmcsnekke", undefined, cut)).toBe("Vmcsnekke");
    expect(cardPlayerTitle("KnownSniper", "TheWeakie", fits)).toBe("played as TheWeakie");
  });
});

describe("the vault's game result switch (#454)", () => {
  const teams = [
    { team: 2, players: [{ name: "Alice", faction: 1, rating: 1500, outcome: "VICTORY", score: 0 }] },
    { team: 3, players: [{ name: "Bob", faction: 2, rating: 1500, outcome: "DEFEAT", score: 0 }] },
  ] as ReplayTeam[];

  it("tints a card's sides by their outcome only when asked, as the detail view does", () => {
    const hidden = renderToStaticMarkup(<ReplayCardRoster teams={teams} />);
    expect(hidden).not.toContain("data-outcome");
    expect(hidden).not.toContain("data-results");
    const shown = renderToStaticMarkup(<ReplayCardRoster teams={teams} showResults />);
    expect(shown).toContain('data-results="true"');
    expect(shown).toContain('data-outcome="victory"');
    expect(shown).toContain('data-outcome="defeat"');
    // No badge in the header line, which is what pushed the count onto a
    // second line on a narrow card.
    expect(shown).not.toContain("replay-team-outcome");
  });

  it("keeps a player's rating and its change together at the row's end", () => {
    const rated = [
      { team: 2, players: [{ name: "Alice", faction: 1, rating: 1500, ratingChange: 12, outcome: "VICTORY", score: 0 }] },
      { team: 3, players: [{ name: "Bob", faction: 2, rating: 1500, ratingChange: -12, outcome: "DEFEAT", score: 0 }] },
    ] as ReplayTeam[];
    const shown = renderToStaticMarkup(<ReplayCardRoster teams={rated} showResults />);
    expect(shown).toMatch(/<span class="replay-card-player-stats"><span class="muted">1500<\/span><span class="replay-player-rating-change positive"[^>]*>\+12<\/span><\/span>/);
  });

  it("names the winner for a list row, and nothing when there is no result", () => {
    // Named after the player, not the slot (issue 837).
    expect(replayWinner(teams)).toBe("Won: Alice");
    const twos = [
      { team: 2, players: [
        { name: "Silent_Vector_o7", faction: 1, rating: 1500, outcome: "VICTORY", score: 0 },
        { name: "Skrat", faction: 1, rating: 1500, outcome: "VICTORY", score: 0 },
      ] },
      { team: 3, players: [{ name: "plum-", faction: 2, rating: 1500, outcome: "DEFEAT", score: 0 }] },
    ] as ReplayTeam[];
    expect(replayWinner(twos)).toBe("Won: Team Silent_Vector_o7");
    const ffa = [{ team: 1, players: [
      { name: "Alice", faction: 1, rating: 1500, outcome: "VICTORY", score: 0 },
      { name: "Bob", faction: 2, rating: 1500, outcome: "DEFEAT", score: 0 },
    ] }] as ReplayTeam[];
    expect(replayWinner(ffa)).toBe("Won: Alice");
    const unknown = [{ team: 2, players: [{ name: "Alice", faction: 1, rating: 1500, outcome: "", score: 0 }] }] as ReplayTeam[];
    expect(replayWinner(unknown)).toBeNull();
  });
});
