import { describe, expect, it } from "vitest";
import { createNavHistory, cycleTab, gestureDirection, placeOf, type NavPlace } from "./navHistory";

const news: NavPlace = { tab: "news", section: null };
const chat: NavPlace = { tab: "chat", section: null };
const vault: NavPlace = { tab: "maps", section: "vault" };
const installed: NavPlace = { tab: "maps", section: "installed" };

describe("back and forward (issue 840)", () => {
  it("steps back through the places visited, and forward again", () => {
    const history = createNavHistory(news);
    history.visit(chat);
    history.visit(vault);
    history.visit(installed);
    expect(history.back()).toEqual(vault);
    expect(history.back()).toEqual(chat);
    expect(history.forward()).toEqual(vault);
    expect(history.forward()).toEqual(installed);
    expect(history.forward()).toBeNull();
  });

  it("forgets the way forward once somewhere new is visited", () => {
    const history = createNavHistory(news);
    history.visit(chat);
    history.back();
    history.visit(vault);
    expect(history.canGoForward()).toBe(false);
    expect(history.back()).toEqual(news);
    expect(history.back()).toBeNull();
  });

  it("does not count staying in the same place as a step", () => {
    const history = createNavHistory(news);
    history.visit(news);
    expect(history.canGoBack()).toBe(false);
  });

  it("knows a section from a tab", () => {
    const nav = { activeTab: "maps", mapsSection: "installed", modsSection: "vault", replaysSection: "online", settingsSection: "general" } as const;
    expect(placeOf(nav)).toEqual(installed);
    expect(placeOf({ ...nav, activeTab: "chat" })).toEqual(chat);
  });
});

describe("Ctrl+Tab", () => {
  it("wraps around both ends", () => {
    const order = ["news", "chat", "play"] as const;
    expect(cycleTab(order, "play", 1)).toBe("news");
    expect(cycleTab(order, "news", -1)).toBe("play");
    expect(cycleTab(order, "replays", 1)).toBe("news");
  });
});

describe("right-button drag", () => {
  it("is a gesture only when long and mostly sideways", () => {
    expect(gestureDirection(-120, 10)).toBe("back");
    expect(gestureDirection(150, -20)).toBe("forward");
    expect(gestureDirection(40, 0)).toBeNull();
    expect(gestureDirection(-120, 90)).toBeNull();
  });
});
