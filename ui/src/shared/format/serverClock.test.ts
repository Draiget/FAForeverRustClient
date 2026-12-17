import { afterEach, describe, expect, it } from "vitest";
import { noteServerTimestamps, resetServerClock, serverNow } from "./serverClock";

const LOCAL = Date.parse("2026-12-16T18:00:00Z");

describe("serverClock", () => {
  afterEach(resetServerClock);

  it("leaves a correct clock alone", () => {
    noteServerTimestamps(["2026-12-16T17:55:00+00:00", "2026-12-16T17:59:30+00:00"], LOCAL);
    expect(serverNow(LOCAL)).toBe(LOCAL);
  });

  it("catches up with a clock that runs behind (issue 836)", () => {
    // Hosted four minutes "from now": the PC is at least four minutes slow.
    noteServerTimestamps(["2026-12-16T18:04:00.123456+00:00"], LOCAL);
    expect(serverNow(LOCAL)).toBe(LOCAL + 4 * 60_000 + 123);
  });

  it("only ever raises the estimate, and ignores junk", () => {
    noteServerTimestamps(["2026-12-16T18:02:00Z"], LOCAL);
    noteServerTimestamps([null, undefined, "", "not a date", "2026-12-16T18:01:00Z"], LOCAL);
    expect(serverNow(LOCAL)).toBe(LOCAL + 2 * 60_000);
  });

  it("ignores a timestamp days in the future", () => {
    noteServerTimestamps(["2026-12-20T18:00:00Z"], LOCAL);
    expect(serverNow(LOCAL)).toBe(LOCAL);
  });
});
