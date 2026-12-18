import { isValidElement } from "react";
import type { ReactNode } from "react";
import { describe, expect, it } from "vitest";
import type { PlayerProfile, SocialState } from "../../../ipc/bindings";
import {
  USER_CATEGORY_ORDER,
  categoryOf,
  dayKey,
  dayLabel,
  ownClanTag,
  parseChatGameLink,
  renderBody,
  renderFormattedText,
  startsNewDay,
  stripHtmlTags,
} from "./chatFormat";

function linksIn(content: string): string[] {
  return renderBody(content, "").flatMap((node) =>
    isValidElement<{ href?: unknown }>(node)
      && node.type === "a"
      && typeof node.props.href === "string"
      ? [node.props.href]
      : []);
}

describe("chat link rendering", () => {
  it("linkifies ordinary HTTPS through the validated external-link path", () => {
    expect(linksIn("see https://example.org/match")).toEqual(["https://example.org/match"]);
  });

  it.each([
    "http://example.org/match",
    "https://user@example.org/match",
    "https://example.org:444/match",
  ])("leaves unsafe IRC URL text inert: %s", (url) => {
    expect(linksIn(`see ${url}`)).toEqual([]);
  });

  it("parses the Python client's open-game and live-replay URL grammar", () => {
    expect(parseChatGameLink(
      "fafgame://127.0.0.1:4567/42?map=dual_gap&mod=faf&mods=one%3Btwo&uid=123",
    )).toEqual({
      kind: "openGame",
      uid: 123,
      map: "dual_gap",
      mod: "faf",
      player: "42",
      mods: ["one", "two"],
    });
    expect(parseChatGameLink(
      "faflive://127.0.0.1/123/Foley.SCFAreplay?map=dual_gap&mod=faf",
    )).toMatchObject({ kind: "liveReplay", uid: 123, player: "Foley" });
    // A name with a space in it, which is percent-encoded on the wire. This
    // client no longer writes these links -- the button that did was of no
    // use to anybody -- but the Python client still shares them in chat, so
    // reading them stays this client's business.
    expect(parseChatGameLink(
      "faflive://127.0.0.1/123/Player%20One.SCFAreplay?map=Seton's%20Clutch&mod=faf",
    )).toMatchObject({
      kind: "liveReplay",
      uid: 123,
      player: "Player One",
      map: "Seton's Clutch",
      mod: "faf",
    });
  });

  it.each([
    "fafgame://example.org/Foley?map=x&mod=faf&uid=1",
    "fafgame://127.0.0.1/Foley?map=x&mod=faf",
    "faflive://127.0.0.1/nope/Foley.SCFAreplay?map=x&mod=faf",
    "faflive://127.0.0.1/1/Foley.zip?map=x&mod=faf",
  ])("rejects malformed or non-local FAF game URLs: %s", (url) => {
    expect(parseChatGameLink(url)).toBeNull();
  });

  it("only makes a valid game URL interactive when an action is available", () => {
    const url = "fafgame://127.0.0.1/Foley?map=x&mod=faf&uid=1";
    const inert = renderBody(url, "");
    const active = renderBody(url, "", "", () => undefined);
    expect(inert.some((node) => isValidElement(node) && node.type === "button")).toBe(false);
    expect(active.some((node) => isValidElement(node) && node.type === "button")).toBe(true);
  });
});

describe("chat search highlighting", () => {
  it("highlights case-insensitive literal text without treating regex characters specially", () => {
    const nodes = renderBody("Find [FAF] and [faf]", "", "[faf]");
    const countMarks = (node: ReactNode): number => {
      if (Array.isArray(node)) return node.reduce<number>((total, child: ReactNode) => total + countMarks(child), 0);
      if (!isValidElement<{ children?: ReactNode }>(node)) return 0;
      return (node.type === "mark" ? 1 : 0) + countMarks(node.props.children);
    };
    expect(countMarks(nodes)).toBe(2);
  });
});

describe("who a coloured ping is shown to", () => {
  const roster = { names: new Set(["nuggets", "vindex"]), color: "#ff8c00" };

  /** Every `mark` in the tree, as `[className, colour, text]`. */
  const marks = (node: ReactNode): [string, string, string][] => {
    if (Array.isArray(node)) return node.flatMap((child: ReactNode) => marks(child));
    if (!isValidElement<{ children?: ReactNode; className?: string; style?: { color?: string } }>(node)) {
      return [];
    }
    const { children, className, style } = node.props;
    const inner = marks(children);
    // A mark wraps the matched token and nothing else, so its child is the
    // string; anything else is not a case this helper needs to describe.
    const text = typeof children === "string" ? children : "";
    return node.type === "mark"
      ? [[className ?? "", style?.color ?? "", text], ...inner]
      : inner;
  };

  it("colours every recognised name on a line we sent, so the sender sees it landed", () => {
    const nodes = renderBody("Nuggets and Vindex, look", "sheppy", "", undefined, roster, true);
    expect(marks(nodes).map(([, colour, text]) => [text, colour]))
      .toEqual([["Nuggets", "#ff8c00"], ["Vindex", "#ff8c00"]]);
  });

  it("colours only our own name on somebody else's line", () => {
    // The reported bug: a ping between two other people was painted on our
    // screen as though it concerned us.
    const nodes = renderBody("Nuggets and Vindex, look", "vindex", "", undefined, roster, false);
    expect(marks(nodes).map(([, , text]) => text)).toEqual(["Vindex"]);
  });

  it("colours nothing on somebody else's line that never names us", () => {
    const nodes = renderBody("Nuggets and Vindex, look", "sheppy", "", undefined, roster, false);
    expect(marks(nodes)).toEqual([]);
  });

  it("gives our own name the ping colour and no box", () => {
    const [[className, colour]] = marks(renderBody("hi Vindex", "vindex", "", undefined, roster, false));
    expect(className).toBe("chat-mention");
    expect(colour).toBe("#ff8c00");
  });
});

describe("server notice HTML tag parsing and stripping", () => {
  it("strips HTML anchor tags for native desktop notification popups", () => {
    const raw = 'Please download the client from <a href="https://www.faforever.com">https://www.faforever.com</a>';
    expect(stripHtmlTags(raw)).toBe("Please download the client from https://www.faforever.com");

    const custom = 'Visit the <a href="https://forum.faforever.com">FAF Forum</a>';
    expect(stripHtmlTags(custom)).toBe("Visit the FAF Forum (https://forum.faforever.com)");
  });

  it("parses server notice HTML anchor tags into clickable link elements", () => {
    const raw = 'Unofficial client notice: download from <a href="https://www.faforever.com">https://www.faforever.com</a>';
    const nodes = renderFormattedText(raw);
    const links = nodes.flatMap((node) =>
      isValidElement<{ href?: unknown }>(node) && node.type === "a" && typeof node.props.href === "string"
        ? [node.props.href]
        : [],
    );
    expect(links).toEqual(["https://www.faforever.com/"]);
  });
});

describe("which roster group a nickname lands in", () => {
  const profile = (login: string, clan = ""): PlayerProfile => ({
    id: login.length,
    login,
    globalRating: 0,
    ratings: [],
    country: "",
    clan,
    avatarUrl: "",
    avatarTooltip: "",
  });

  // Dog is us, in [SNF]. Rhiza shares the clan, Nexus is a friend in another
  // one, ableeuw is neither, and faf-bot is a nickname with no FAF account.
  const social: SocialState = {
    friends: ["Nexus-"],
    foes: ["Grump"],
    loginLookups: [], staff: [],
    players: [
      profile("Dog", "SNF"),
      profile("Rhiza", "SNF"),
      profile("Nexus-", "SA"),
      profile("ableeuw"),
      profile("Grump", "SNF"),
    ],
  };

  const groupOf = (name: string, elevation = "") =>
    categoryOf({ name, elevation }, "Dog", social, true, ownClanTag(social, "Dog"));

  it("lists the disconnected as away, friends and clanmates included (issue 835)", () => {
    expect(categoryOf({ name: "Rhiza", elevation: "", away: true }, "Dog", social, true, ownClanTag(social, "Dog")))
      .toBe("away");
    expect(USER_CATEGORY_ORDER.indexOf("away")).toBeGreaterThan(USER_CATEGORY_ORDER.indexOf("ircOnly"));
  });

  it("puts a clanmate between the friends and everyone else", () => {
    expect(groupOf("Rhiza")).toBe("clan");
    expect(USER_CATEGORY_ORDER.indexOf("clan"))
      .toBeGreaterThan(USER_CATEGORY_ORDER.indexOf("friends"));
    expect(USER_CATEGORY_ORDER.indexOf("clan"))
      .toBeLessThan(USER_CATEGORY_ORDER.indexOf("players"));
  });

  it("leaves a friend under Friends even when they are also a clanmate", () => {
    // Nobody wants one name in two groups, and the friend list is the more
    // specific of the two statements.
    expect(groupOf("Nexus-")).toBe("friends");
  });

  it("counts FAF's moderators as moderators without a channel mode (#607)", () => {
    const withStaff: SocialState = { ...social, staff: ["ableeuw"] };
    expect(categoryOf({ name: "ABLEEUW", elevation: "" }, "Dog", withStaff, true, ownClanTag(withStaff, "Dog")))
      .toBe("moderators");
    expect(groupOf("ableeuw")).toBe("players");
  });

  it("keeps a foe at the bottom whatever else they are", () => {
    expect(groupOf("Grump", "@")).toBe("foes");
  });

  it("groups by our own clan, not by having one at all", () => {
    expect(groupOf("ableeuw")).toBe("players");
    const clanless: SocialState = { ...social, players: [profile("Dog"), profile("Rhiza", "SNF")] };
    expect(categoryOf({ name: "Rhiza", elevation: "" }, "Dog", clanless, true, ownClanTag(clanless, "Dog")))
      .toBe("players");
  });

  it("still sinks a nickname with no FAF account to the IRC group", () => {
    expect(groupOf("faf-bot")).toBe("ircOnly");
  });
});

describe("chat day dividers (#708)", () => {
  // Local wall-clock moments, so the test means the same in every time zone.
  const at = (day: number, hour: number) => new Date(2026, 10, day, hour, 30).toISOString();
  const today = dayKey(new Date(2026, 10, 3, 12));

  it("divides the log where the day changes, not where the hour does", () => {
    expect(startsNewDay(at(3, 9), at(3, 8), today)).toBe(false);
    expect(startsNewDay(at(3, 0), at(2, 23), today)).toBe(true);
  });

  it("puts a divider over the first line only when it is not from today", () => {
    expect(startsNewDay(at(3, 9), undefined, today)).toBe(false);
    expect(startsNewDay(at(1, 9), undefined, today)).toBe(true);
  });

  it("never divides at a timestamp it cannot read", () => {
    expect(startsNewDay("", at(2, 9), today)).toBe(false);
    expect(startsNewDay(at(3, 9), "", today)).toBe(false);
  });

  it("names today and yesterday, and dates the days before", () => {
    expect(dayLabel(at(3, 9), today)).toBe("Today");
    expect(dayLabel(at(2, 9), today)).toBe("Yesterday");
    expect(dayLabel(at(1, 9), today)).toContain("2026");
  });

  it("counts yesterday back across a month boundary", () => {
    const first = dayKey(new Date(2026, 11, 1, 12));
    expect(dayLabel(new Date(2026, 10, 30, 20).toISOString(), first)).toBe("Yesterday");
  });
});
