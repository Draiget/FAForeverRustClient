// FAF's game app, the Android port of the game, as the Android client finds
// it. The player installs it themselves; the client only looks for it, by its
// package name and signing certificate, and starts replays and offline games
// in it. See docs/notes/android-game-launch.md.

import { useEffect, useState } from "react";
import { native, type GameAppState, type GameAppStatus } from "../ipc/native";
import { runsOnAndroid } from "./platform";

/**
 * The game app as the client last found it: `undefined` while it asks,
 * `null` where there is nothing to ask about (the desktop) or the question
 * failed.
 *
 * Asked again whenever the client comes back to the front, which is where
 * the player lands after installing the game app or after a game in it.
 */
export function useGameAppStatus(): GameAppStatus | null | undefined {
  const android = runsOnAndroid();
  const [status, setStatus] = useState<GameAppStatus | null | undefined>(
    android ? undefined : null,
  );
  useEffect(() => {
    if (!android) return;
    let alive = true;
    const refresh = () => {
      if (document.visibilityState !== "visible") return;
      native.gameAppStatus().then(
        (found) => {
          if (alive) setStatus(found);
        },
        () => {
          if (alive) setStatus(null);
        },
      );
    };
    refresh();
    document.addEventListener("visibilitychange", refresh);
    return () => {
      alive = false;
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [android]);
  return status;
}

/** The catalogue key that says what `state` means for the player. */
export function gameAppStateKey(state: GameAppState) {
  switch (state) {
    case "missing":
      return "gameApp.state.missing" as const;
    case "unknownSigner":
      return "gameApp.state.unknownSigner" as const;
    case "noContract":
      return "gameApp.state.noContract" as const;
    case "refusesClient":
      return "gameApp.state.refusesClient" as const;
    case "ready":
      return "gameApp.state.ready" as const;
  }
}
