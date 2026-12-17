// The inputs that move the client back and forward (issue 840): the mouse's
// side buttons, a right-button drag, Alt+Left/Right, a back key, and
// Ctrl+Tab through the tabs. Each but Alt+Left/Right can be switched off in
// Settings > General, because each is also something else somewhere.

import { useEffect, useMemo, useRef } from "react";
import type { MapsSection, ModsSection, NavCommand, NavigationPreferences, ReplaysSection, SettingsSection } from "../../ipc/bindings";
import { ipc } from "../../ipc/client";
import { useAppStore } from "../../store/store";
import { overlayStack } from "../../design-system/overlayStack";
import { tabsForMode } from "./tabs";
import { createNavHistory, cycleTab, gestureDirection, placeOf, samePlace, type NavPlace } from "./navHistory";

export const DEFAULT_NAVIGATION: Required<NavigationPreferences> = {
  mouseButtons: true,
  mouseGestures: true,
  cycleTabs: true,
  backKey: "escape",
};

/** Every switch answered, the defaults where the stored group is silent. */
export function resolveNavigation(stored: NavigationPreferences | undefined): Required<NavigationPreferences> {
  return {
    mouseButtons: stored?.mouseButtons ?? DEFAULT_NAVIGATION.mouseButtons,
    mouseGestures: stored?.mouseGestures ?? DEFAULT_NAVIGATION.mouseGestures,
    cycleTabs: stored?.cycleTabs ?? DEFAULT_NAVIGATION.cycleTabs,
    backKey: stored?.backKey ?? DEFAULT_NAVIGATION.backKey,
  };
}

/** How long a step of our own may take to arrive before it is given up on. */
const PENDING_MS = 1_000;

/** `MouseEvent.button` of the side buttons. */
const MOUSE_BACK = 3;
const MOUSE_FORWARD = 4;

function sectionCommand(place: NavPlace): NavCommand | null {
  if (place.section === null) return null;
  switch (place.tab) {
    case "maps": return { type: "selectMapsSection", payload: { section: place.section as MapsSection } };
    case "mods": return { type: "selectModsSection", payload: { section: place.section as ModsSection } };
    case "replays": return { type: "selectReplaysSection", payload: { section: place.section as ReplaysSection } };
    case "settings": return { type: "selectSettingsSection", payload: { section: place.section as SettingsSection } };
    default: return null;
  }
}

/** A field where a key already means something: typing, or picking. */
function isEditable(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

export function useNavigationInput() {
  const nav = useAppStore((s) => s.state.nav);
  const place = useMemo(() => placeOf(nav), [nav]);
  const mode = useAppStore((s) => s.state.auth.mode);
  const preferences = resolveNavigation(useAppStore((s) => s.state.settings.general.navigation));
  const history = useRef(createNavHistory(place));
  // A step taken here, on its way through the backend: the places it passes
  // through on the way (the tab first, then its section) are not visits.
  const pending = useRef<{ place: NavPlace; at: number } | null>(null);

  useEffect(() => {
    const waiting = pending.current;
    if (waiting && Date.now() - waiting.at < PENDING_MS) {
      if (samePlace(waiting.place, place)) pending.current = null;
      return;
    }
    pending.current = null;
    history.current.visit(place);
  }, [place]);

  // Read by the listeners below, which are installed once.
  const latest = useRef({ preferences, mode, place });
  latest.current = { preferences, mode, place };

  useEffect(() => {
    const go = (target: NavPlace | null) => {
      if (!target) return;
      pending.current = { place: target, at: Date.now() };
      ipc.send({ kind: "Nav", command: { type: "select", payload: { tab: target.tab } } });
      const section = sectionCommand(target);
      if (section) ipc.send({ kind: "Nav", command: section });
    };
    const back = () => go(history.current.back());
    const forward = () => go(history.current.forward());

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return;
      const { preferences: prefs, mode: authMode, place: here } = latest.current;
      if (event.altKey && !event.ctrlKey && !event.metaKey && (event.key === "ArrowLeft" || event.key === "ArrowRight")) {
        if (isEditable(event.target)) return;
        event.preventDefault();
        if (event.key === "ArrowLeft") back();
        else forward();
        return;
      }
      if (prefs.cycleTabs && event.ctrlKey && !event.altKey && event.key === "Tab") {
        const next = cycleTab(tabsForMode(authMode), here.tab, event.shiftKey ? -1 : 1);
        event.preventDefault();
        if (next) ipc.send({ kind: "Nav", command: { type: "select", payload: { tab: next } } });
        return;
      }
      const backKey = prefs.backKey === "escape" ? "Escape" : prefs.backKey === "backspace" ? "Backspace" : null;
      if (backKey && event.key === backKey && !event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey) {
        // Whatever is open takes the key first: the overlay stack has had
        // it by now and marked it taken, but a list may also be open that
        // closes without being a layer.
        if (overlayStack.size() > 0 || isEditable(event.target)) return;
        event.preventDefault();
        back();
      }
    };

    // The side buttons. The press is swallowed as well as the release, or
    // the web view runs its own history on it.
    const onMouseDown = (event: MouseEvent) => {
      if (!latest.current.preferences.mouseButtons) return;
      if (event.button === MOUSE_BACK || event.button === MOUSE_FORWARD) event.preventDefault();
    };
    const onMouseUp = (event: MouseEvent) => {
      if (!latest.current.preferences.mouseButtons) return;
      if (event.button === MOUSE_BACK) { event.preventDefault(); back(); }
      if (event.button === MOUSE_FORWARD) { event.preventDefault(); forward(); }
    };

    // A right-button drag. Windows opens a context menu on the release,
    // which is where a drag that was a gesture takes the menu's place.
    let gestureStart: { x: number; y: number } | null = null;
    const onPointerDown = (event: PointerEvent) => {
      gestureStart = event.button === 2 && latest.current.preferences.mouseGestures
        ? { x: event.clientX, y: event.clientY }
        : null;
    };
    const onContextMenu = (event: MouseEvent) => {
      const start = gestureStart;
      gestureStart = null;
      if (!start || !latest.current.preferences.mouseGestures) return;
      const direction = gestureDirection(event.clientX - start.x, event.clientY - start.y);
      if (!direction) return;
      event.preventDefault();
      event.stopPropagation();
      if (direction === "back") back();
      else forward();
    };

    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("mousedown", onMouseDown, true);
    window.addEventListener("mouseup", onMouseUp, true);
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("contextmenu", onContextMenu, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("mousedown", onMouseDown, true);
      window.removeEventListener("mouseup", onMouseUp, true);
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("contextmenu", onContextMenu, true);
    };
  }, []);
}
