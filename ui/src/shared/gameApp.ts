// The engine app, an Android port of the game that the player downloads and
// installs themselves and then chooses in Settings, at their own risk. The
// client only lists the installed apps, remembers the choice with the app's
// signing certificate, and starts replays and offline games in it. See
// docs/notes/android-game-launch.md.

import { useEffect, useState } from "react";
import { native, type GameAppState, type GameAppStatus } from "../ipc/native";
import { runsOnAndroid } from "./platform";

/** Fired with the new status when the player chooses or forgets an app. */
const CHANGED = "faf:engine-app-changed";

/** Tell every `useGameAppStatus` that the choice changed. */
export function announceGameAppStatus(status: GameAppStatus | null) {
  window.dispatchEvent(new CustomEvent<GameAppStatus | null>(CHANGED, { detail: status }));
}

/**
 * The engine app as the client last found it: `undefined` while it asks,
 * `null` where there is nothing to ask about (the desktop) or the question
 * failed.
 *
 * Asked again whenever the client comes back to the front, which is where
 * the player lands after installing or updating the app or after a game in
 * it, and answered at once when the choice changes in Settings.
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
    const changed = (event: Event) => {
      setStatus((event as CustomEvent<GameAppStatus | null>).detail);
    };
    refresh();
    document.addEventListener("visibilitychange", refresh);
    window.addEventListener(CHANGED, changed);
    return () => {
      alive = false;
      document.removeEventListener("visibilitychange", refresh);
      window.removeEventListener(CHANGED, changed);
    };
  }, [android]);
  return status;
}

/**
 * Whether the player has something to do before the client can start
 * anything: an app with the start screen alone still plays offline games.
 */
export function gameAppNeedsSetup(state: GameAppState): boolean {
  return state === "notChosen" || state === "missing" || state === "signerChanged";
}

/** The catalogue key that says what `state` means for the player. */
export function gameAppStateKey(state: GameAppState) {
  switch (state) {
    case "notChosen":
      return "gameApp.state.notChosen" as const;
    case "missing":
      return "gameApp.state.missing" as const;
    case "signerChanged":
      return "gameApp.state.signerChanged" as const;
    case "noContract":
      return "gameApp.state.noContract" as const;
    case "refusesClient":
      return "gameApp.state.refusesClient" as const;
    case "ready":
      return "gameApp.state.ready" as const;
  }
}
