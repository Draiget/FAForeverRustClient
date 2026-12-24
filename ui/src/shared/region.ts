// The region's address for one of FAF's own, for what the webview fetches or
// opens itself: a picture, a link in the browser. The twin of
// `faf_domain::protocol::region`, which the backend applies to its own
// requests; `store/region.conformance.test.ts` holds the two together.
//
// Applied where an address is used and not where it is stored: the lobby knows
// an avatar by its usual address, and a link a player copies has to work for
// everybody.

import type { Region } from "../ipc/bindings";
import { useAppStore } from "../store/store";

const SERVED = new Set([
  "hydra", "user", "api", "ice", "ws", "content", "replay", "replay-ws", "chat", "www",
  "downloads", "direct", "forum", "forums", "wiki", "tournaments", "clans", "voting",
  "daily", "status", "league", "unitdb", "patchnotes",
]);

const FAF_ADDRESS = /^(https:\/\/)([a-z0-9-]+)(\.faforever\.(?:com|xyz))(?=[/?#:]|$)/i;

export function localize(address: string, region: Region): string {
  if (region !== "russia") return address;
  return address.replace(FAF_ADDRESS, (whole, scheme: string, name: string, domain: string) =>
    SERVED.has(name.toLowerCase()) ? `${scheme}${name}.ru${domain}` : whole);
}

/** `address` as this run of the client reaches it. The region is fixed at startup. */
export function regional(address: string): string {
  return localize(address, useAppStore.getState().state.session.region);
}
