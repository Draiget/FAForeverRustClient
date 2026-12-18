// How far the server's clock runs ahead of this machine's (issue 836).
//
// A lobby's age is the server's `hosted_at` read against the local clock. A
// PC clock that runs behind puts every lobby younger than that lag in the
// future, and a negative age prints "Now": players saw ten-minute-old lobbies
// marked as just opened, apparently at random, because which ones were hit
// depended on when each was hosted.
//
// Every server timestamp the client sees is in the server's past, so
// `timestamp - localNow` can never be larger than the lag. The largest such
// difference seen so far is therefore a safe lower bound on it: on a correct
// clock it stays at zero and changes nothing, on a slow one the newest lobby
// pulls it up to (almost) the whole lag.

/** Larger leads are a broken timestamp, not a clock: ignore them. */
const MAX_LEAD_MS = 24 * 60 * 60 * 1000;

let leadMs = 0;

/** Learn from server timestamps (ISO strings, as `hosted_at` arrives). */
export function noteServerTimestamps(timestamps: Iterable<string | null | undefined>, localNow = Date.now()): void {
  for (const timestamp of timestamps) {
    if (!timestamp) continue;
    const at = Date.parse(timestamp);
    if (!Number.isFinite(at)) continue;
    const lead = at - localNow;
    if (lead > leadMs && lead <= MAX_LEAD_MS) leadMs = lead;
  }
}

/** The current time on the server's clock, as well as it is known. */
export function serverNow(localNow = Date.now()): number {
  return localNow + leadMs;
}

/** Forget what was learned; for tests. */
export function resetServerClock(): void {
  leadMs = 0;
}
