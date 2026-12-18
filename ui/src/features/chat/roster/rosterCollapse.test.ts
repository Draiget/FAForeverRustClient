import { describe, expect, it } from "vitest";
import { collapsedCategories } from "./UserList";

describe("collapsed roster groups (issue 835)", () => {
  it("starts with the away group collapsed, including for a preference saved before it existed", () => {
    expect([...collapsedCategories([])]).toEqual(["away"]);
    expect(collapsedCategories(["players"])).toEqual(new Set(["players", "away"]));
  });

  it("opens the away group once it was opened", () => {
    expect(collapsedCategories(["awayShown", "ircOnly"])).toEqual(new Set(["ircOnly"]));
  });
});
