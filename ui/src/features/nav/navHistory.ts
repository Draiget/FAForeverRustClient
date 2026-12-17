// Back and forward through the places the client has shown (issue 840).
//
// A place is a tab, and for the tabs that have sections, the section: going
// from the map vault to the generator and back is a step like going from
// Replays to Chat. Pure, so the rules are tested apart from the inputs that
// drive them (`useNavigationInput`).

import type { NavState, Tab } from "../../ipc/bindings";

export type NavPlace = { tab: Tab; section: string | null };

/** The place the navigation state points at. */
export function placeOf(nav: Pick<NavState, "activeTab" | "mapsSection" | "modsSection" | "replaysSection" | "settingsSection">): NavPlace {
  switch (nav.activeTab) {
    case "maps": return { tab: "maps", section: nav.mapsSection };
    case "mods": return { tab: "mods", section: nav.modsSection };
    case "replays": return { tab: "replays", section: nav.replaysSection };
    case "settings": return { tab: "settings", section: nav.settingsSection };
    default: return { tab: nav.activeTab, section: null };
  }
}

export function samePlace(a: NavPlace, b: NavPlace): boolean {
  return a.tab === b.tab && a.section === b.section;
}

/** How far back the history reaches; older places drop off its start. */
const LIMIT = 50;

export interface NavHistory {
  /** The player went somewhere: a new step, which ends any way forward. */
  visit(place: NavPlace): void;
  /** One step back, or `null` at the start. The current place moves along. */
  back(): NavPlace | null;
  /** One step forward again, or `null` when nothing was gone back from. */
  forward(): NavPlace | null;
  canGoBack(): boolean;
  canGoForward(): boolean;
}

export function createNavHistory(start: NavPlace | null = null): NavHistory {
  const past: NavPlace[] = [];
  const ahead: NavPlace[] = [];
  let current = start;
  return {
    visit(place) {
      if (current && samePlace(current, place)) return;
      if (current) past.push(current);
      if (past.length > LIMIT) past.shift();
      ahead.length = 0;
      current = place;
    },
    back() {
      const previous = past.pop();
      if (!previous) return null;
      if (current) ahead.push(current);
      current = previous;
      return previous;
    },
    forward() {
      const next = ahead.pop();
      if (!next) return null;
      if (current) past.push(current);
      current = next;
      return next;
    },
    canGoBack: () => past.length > 0,
    canGoForward: () => ahead.length > 0,
  };
}

/** The tab `step` places along `order` from `from`, wrapping at both ends. */
export function cycleTab(order: readonly Tab[], from: Tab, step: 1 | -1): Tab | null {
  if (order.length === 0) return null;
  const index = order.indexOf(from);
  if (index < 0) return order[0];
  return order[(index + step + order.length) % order.length];
}

/** Horizontal travel that makes a right-button drag a gesture. */
export const GESTURE_MIN_PX = 80;

/**
 * Which way a right-button drag points, if it is a gesture at all: mostly
 * sideways, and far enough that a context-menu click with a shaky hand is not
 * one.
 */
export function gestureDirection(dx: number, dy: number): "back" | "forward" | null {
  if (Math.abs(dx) < GESTURE_MIN_PX || Math.abs(dy) > Math.abs(dx) / 2) return null;
  return dx < 0 ? "back" : "forward";
}
