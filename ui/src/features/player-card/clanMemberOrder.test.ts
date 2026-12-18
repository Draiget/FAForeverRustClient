import { describe, expect, it } from "vitest";
import type { ClanMember } from "../../ipc/bindings";
import { sortClanMembers } from "./PlayerClanView";

function member(login: string, joinedAt: string, accountCreatedAt = "2015-01-01T00:00:00Z"): ClanMember {
  return { membershipId: login, playerId: login.length, login, joinedAt, accountCreatedAt };
}

const roster = [
  member("zed", "2024-05-01T00:00:00Z", "2014-01-01T00:00:00Z"),
  member("Ada", "2026-11-01T00:00:00Z", "2020-01-01T00:00:00Z"),
  member("bob", "not a date", "2018-01-01T00:00:00Z"),
  member("cid", "2020-02-01T00:00:00Z", "2016-01-01T00:00:00Z"),
];
const logins = (members: ClanMember[]) => members.map((entry) => entry.login);

describe("ordering the clan roster (issue 839)", () => {
  it("sorts by name either way, case aside", () => {
    expect(logins(sortClanMembers(roster, "name"))).toEqual(["Ada", "bob", "cid", "zed"]);
    expect(logins(sortClanMembers(roster, "name", true))).toEqual(["zed", "cid", "bob", "Ada"]);
  });

  it("sorts by join date either way, an unreadable date last both times", () => {
    expect(logins(sortClanMembers(roster, "joined"))).toEqual(["cid", "zed", "Ada", "bob"]);
    expect(logins(sortClanMembers(roster, "joined", true))).toEqual(["Ada", "zed", "cid", "bob"]);
  });

  it("sorts by account creation either way", () => {
    expect(logins(sortClanMembers(roster, "registered"))).toEqual(["zed", "cid", "bob", "Ada"]);
    expect(logins(sortClanMembers(roster, "registered", true))).toEqual(["Ada", "bob", "cid", "zed"]);
  });
});
