// The scrollback for one channel. Remounted per channel (the parent keys it on
// the channel name), so scroll position never leaks between conversations.
//
// Two behaviours come from the reference clients because they're what make a
// busy channel readable:
//
//  * Timestamps print only when the minute changes (Python client), so a fast
//    conversation isn't a column of identical numbers.
//  * The pane sticks to the bottom only while the user is already at the
//    bottom. Reading history is not interrupted by new traffic; a "jump to
//    latest" affordance appears instead.

import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { ChatMessage, ChatPreferences, ChatUser, PlayerProfile, Reaction, SocialState } from "../../../ipc/bindings";
import { MessageReactions } from "./MessageReactions";
import { Icon } from "../../../design-system/Icon";
import { useOverlayLayer } from "../../../design-system/useOverlayLayer";
import { overlayStack } from "../../../design-system/overlayStack";
import { dayKey, dayLabel, formatTime, renderBody, resolvedNickStyle, startsNewDay } from "./chatFormat";
import type { ChatGameLink, PingIndex } from "./chatFormat";
import { useTranslation } from "../../../i18n/useTranslation";
import { formatDateTime } from "../../../shared/format/dates";
import { playersByNickname } from "../../../store/reducer";
import { continuesPrevious } from "./messageFilters";
import { regional } from "../../../shared/region";

/** Distance from the bottom, in px, still counted as "at the bottom". */
const STICK_THRESHOLD = 48;
const INITIAL_VISIBLE_MESSAGES = 80;
const PREPEND_CHUNK_SIZE = 60;

interface Props {
  messages: ChatMessage[];
  self: string;
  emptyLabel: string;
  onNickClick: (nick: string) => void;
  onNickContextMenu: (nick: string, event: React.MouseEvent) => void;
  /** Whose player menu is open: their name in a line stays highlighted. */
  menuTarget?: string | null;
  showTimestamps: boolean;
  use24HourTime: boolean;
  users: ChatUser[];
  social: SocialState;
  preferences: ChatPreferences;
  searchRequest?: number;
  onGameLink?: (link: ChatGameLink) => void;
  /**
   * Reactions per server message id, for the channel being rendered. Optional
   * because not every surface that reuses this list has them: party chat runs
   * over the lobby protocol, which carries no reactions at all.
   */
  reactions?: MessageReactionsMap;
  /**
   * Reacting to a line. Without it a line offers no reaction button: the
   * tournament rooms have no reactions, and a button there did nothing.
   */
  onReact?: (msgid: string, emoji: string) => void;
  onUnreact?: (msgid: string, emoji: string) => void;
  /** Start answering this message. Absent where replying is not offered. */
  onReply?: (message: ChatMessage) => void;
  /** Resolve a `msgid` to the message it names, for the quoted line. */
  findByMsgid?: (msgid: string) => ChatMessage | undefined;
  /** The conversation as a person reads it, for the log's accessible name. */
  conversationLabel?: string;
  /**
   * More buttons for a line's toolbar, after Reply: a tournament organiser's
   * delete and silence. Keep it stable (`useCallback`), as every line is
   * memoised on it.
   */
  lineActions?: (message: ChatMessage) => ReactNode;
  /**
   * Whether a line was addressed to everyone who can read the conversation (a
   * tournament organiser's `@everyone`), which the line is tinted for.
   */
  isAnnouncement?: (message: ChatMessage) => boolean;
  /**
   * Whether Ctrl+F opens this log's find bar. Off for a second log on screen
   * beside another, which would otherwise open its bar at the same time.
   */
  searchable?: boolean;
  /**
   * Ask the server for the history before the oldest line, once the reader
   * reaches the top of what is loaded. Omitted where there is no server
   * history to ask for. Keep it stable (`useCallback`).
   */
  onLoadEarlier?: () => void;
  /** Nothing earlier to load: the server has no more, or the conversation keeps no more. */
  earlierExhausted?: boolean;
}

/** `msgid -> reactions`, so a row looks its own up without scanning a list. */
export type MessageReactionsMap = Readonly<Record<string, readonly Reaction[]>>;

/** Shared empty list, so a message without reactions keeps a stable identity
 *  across renders and does not defeat `Line`'s memoization. */
const EMPTY_REACTIONS: readonly Reaction[] = [];
const EMPTY_REACTION_MAP: MessageReactionsMap = {};
const noReact = () => {};

/**
 * Whether a right-click on a line should start a reply to it.
 *
 * Info and error lines are the client talking to the player rather than
 * somebody in the channel: there is nobody to answer, and they carry no reply
 * button either. A line with no `msgid` cannot be referenced by a reply, so it
 * is not offered as one.
 */
/** How long the log stays quiet after older history is revealed above it. */
const REVEAL_QUIET_MS = 1_000;

/** How long to wait for earlier history before offering to ask again. */
const EARLIER_HISTORY_WAIT_MS = 10_000;

/**
 * Whether the scrollback should announce what is added to it.
 *
 * The list is a live log, so a screen reader hears new lines as they arrive.
 * Two things add rows that are not new, though, and reading them out would
 * bury the conversation under its own history: a search filter swapping the
 * whole list for its matches, and "load older" prepending a page of the past.
 * The log falls silent for those. Opening a channel needs no rule of its own:
 * the list is remounted per channel, and a live region announces changes, not
 * the content it was created with.
 */
export function messageLogLiveness(
  filtered: boolean,
  revealingOlder: boolean,
): "polite" | "off" {
  return filtered || revealingOlder ? "off" : "polite";
}

export function repliesOnRightClick(
  kind: ChatMessage["kind"],
  msgid: string | undefined,
  replyingOffered: boolean,
): boolean {
  return replyingOffered && !!msgid && kind !== "info" && kind !== "error";
}

export const MessageList = memo(function MessageList({
  messages,
  self,
  emptyLabel,
  onNickClick,
  onNickContextMenu,
  menuTarget = null,
  showTimestamps,
  use24HourTime,
  users,
  social,
  preferences,
  searchRequest = 0,
  onGameLink,
  reactions = EMPTY_REACTION_MAP,
  onReact,
  onUnreact = noReact,
  onReply,
  findByMsgid,
  conversationLabel,
  lineActions,
  isAnnouncement,
  searchable = true,
  onLoadEarlier,
  earlierExhausted = false,
}: Props) {
  const { t } = useTranslation();
  const reactable = onReact !== undefined;
  const scrollRef = useRef<HTMLDivElement>(null);
  // A ref, not state: the scroll effect must read the *current* value without
  // taking a dependency on it (re-running on pin changes would fight the user).
  const pinnedRef = useRef(true);
  const [missed, setMissed] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [activeMatch, setActiveMatch] = useState(0);
  const [visibleLimit, setVisibleLimit] = useState(INITIAL_VISIBLE_MESSAGES);
  const prevScrollHeightRef = useRef<number | null>(null);
  const prevScrollTopRef = useRef<number | null>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const rowRefs = useRef(new Map<string, HTMLDivElement>());

  // Stable, so `Line`'s `memo` actually holds. This used to be an inline
  // `rowRef={(node) => …}`, a fresh function on every render, which gave all
  // ~500 rows a changed prop for every incoming message: the whole scrollback
  // re-rendered (and re-parsed its bodies) per message, which is what made
  // joining a busy channel stall.
  const registerRow = useCallback((id: string, node: HTMLDivElement | null) => {
    if (node) rowRefs.current.set(id, node);
    else rowRefs.current.delete(id);
  }, []);
  const usersByName = useMemo(
    () => new Map(users.map((user) => [user.name.toLowerCase(), user])),
    [users],
  );
  // Who a line in this conversation can ping, and in what colour. Built once
  // per roster change rather than per line: a busy channel is a few hundred
  // names against a few hundred rendered messages.
  const pings = useMemo<PingIndex>(
    () => ({
      names: new Set(usersByName.keys()),
      color: preferences.nameColors.pings,
    }),
    [usersByName, preferences.nameColors.pings],
  );
  // Shared with the roster rather than a second copy of the same few thousand
  // entries, and rebuilt only when the directory itself changes.
  const profilesByName = playersByNickname(social.players);
  const relations = useMemo(() => ({ friends: social.friends, foes: social.foes }),
    [social.friends, social.foes]);

  const isFiltered = searchOpen && search.trim().length > 0;

  // Where the log stood after the last commit or scroll, for keeping the lines
  // on screen in place when earlier history arrives in front of them.
  const lastScrollRef = useRef({ height: 0, top: 0, shown: 0 });
  const [awaitingEarlier, setAwaitingEarlier] = useState(false);
  const loadingEarlier = awaitingEarlier && !earlierExhausted;
  useEffect(() => {
    if (!loadingEarlier) return;
    const timeout = window.setTimeout(() => setAwaitingEarlier(false), EARLIER_HISTORY_WAIT_MS);
    return () => window.clearTimeout(timeout);
  }, [loadingEarlier]);

  const displayedMessages = useMemo(() => isFiltered
    ? messages
    : messages.slice(Math.max(0, messages.length - visibleLimit)), [isFiltered, messages, visibleLimit]);
  const timeLabels = useMemo(() => displayedMessages.map((message) =>
    showTimestamps ? formatTime(message.timestamp, use24HourTime) : ""),
    [displayedMessages, showTimestamps, use24HourTime]);
  // Which lines open a new day and get a divider above them (#708).
  const today = useToday();
  const dayStarts = useMemo(() => displayedMessages.map((message, i) =>
    startsNewDay(message.timestamp, displayedMessages[i - 1]?.timestamp, today)),
    [displayedMessages, today]);
  const hasOlder = !isFiltered && displayedMessages.length < messages.length;
  const canLoadEarlier =
    onLoadEarlier !== undefined && !earlierExhausted && !isFiltered && messages.length > 0;
  const requestEarlier = useCallback(() => {
    if (!canLoadEarlier || loadingEarlier) return;
    setAwaitingEarlier(true);
    onLoadEarlier?.();
  }, [canLoadEarlier, loadingEarlier, onLoadEarlier]);

  // Set in the same update that prepends the older rows, so the log is already
  // silent when they reach the DOM, and lifted again once a screen reader has
  // had time to see the change go by unannounced. Counted rather than a flag,
  // so a second page loaded inside the quiet window restarts it.
  const [reveals, setReveals] = useState(0);
  const [settledReveals, setSettledReveals] = useState(0);
  const revealingOlder = reveals !== settledReveals;
  useEffect(() => {
    if (reveals === settledReveals) return;
    const timeout = window.setTimeout(() => setSettledReveals(reveals), REVEAL_QUIET_MS);
    return () => window.clearTimeout(timeout);
  }, [reveals, settledReveals]);

  const oldestMessageId = messages[0]?.id;
  const newestMessageId = messages[messages.length - 1]?.id;

  const loadOlder = useCallback(() => {
    if (scrollRef.current) {
      prevScrollHeightRef.current = scrollRef.current.scrollHeight;
      prevScrollTopRef.current = scrollRef.current.scrollTop;
      setReveals((count) => count + 1);
      setVisibleLimit((current) => Math.min(messages.length, current + PREPEND_CHUNK_SIZE));
    }
  }, [messages.length]);

  useLayoutEffect(() => {
    if (
      prevScrollHeightRef.current !== null &&
      prevScrollTopRef.current !== null &&
      scrollRef.current
    ) {
      const heightDiff = scrollRef.current.scrollHeight - prevScrollHeightRef.current;
      scrollRef.current.scrollTop = prevScrollTopRef.current + heightDiff;
      prevScrollHeightRef.current = null;
      prevScrollTopRef.current = null;
    }
  }, [displayedMessages.length]);

  // Earlier history lands in front of the lines on screen: the oldest line
  // changes and the newest does not. Before paint, the lines that were on
  // screen go back where they were, and one page of the new ones is revealed
  // above them, as "load older" does.
  const previousEndsRef = useRef({ oldest: oldestMessageId, newest: newestMessageId });
  useLayoutEffect(() => {
    const previous = previousEndsRef.current;
    previousEndsRef.current = { oldest: oldestMessageId, newest: newestMessageId };
    const el = scrollRef.current;
    if (
      !el ||
      isFiltered ||
      previous.newest !== newestMessageId ||
      previous.oldest === undefined ||
      previous.oldest === oldestMessageId
    ) {
      return;
    }
    const prepended = messages.findIndex((message) => message.id === previous.oldest);
    if (prepended <= 0) return;
    const last = lastScrollRef.current;
    el.scrollTop = last.top + (el.scrollHeight - last.height);
    setAwaitingEarlier(false);
    const limit = Math.min(
      messages.length,
      Math.max(displayedMessages.length, last.shown + Math.min(prepended, PREPEND_CHUNK_SIZE)),
    );
    if (limit > displayedMessages.length) {
      prevScrollHeightRef.current = el.scrollHeight;
      prevScrollTopRef.current = el.scrollTop;
      setReveals((count) => count + 1);
      setVisibleLimit(limit);
    }
  }, [oldestMessageId, newestMessageId, messages, isFiltered, displayedMessages.length]);

  const matchingIds = useMemo(() => {
    const query = search.trim().toLocaleLowerCase();
    if (!query) return [];
    return messages
      .filter((message) => `${message.sender}\n${message.content}`.toLocaleLowerCase().includes(query))
      .map((message) => message.id);
  }, [messages, search]);
  const highlightedIds = useMemo(() => {
    const query = search.trim();
    if (!searchOpen || !query) return new Set<string>();
    const literal = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const pattern = new RegExp(literal, "i");
    return new Set(messages.filter(message => pattern.test(message.content)).map(message => message.id));
  }, [messages, search, searchOpen]);
  const normalizedMatch = matchingIds.length === 0 ? -1 : Math.min(activeMatch, matchingIds.length - 1);
  const activeMessageId = normalizedMatch >= 0 ? matchingIds[normalizedMatch] : null;

  useEffect(() => {
    if (!searchable) return;
    const onFind = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.key.toLocaleLowerCase() !== "f") return;
      const dialog = overlayStack.topFocusTrap()?.element?.();
      if (dialog && !dialog.contains(scrollRef.current)) return;
      event.preventDefault();
      setSearchOpen(true);
      requestAnimationFrame(() => searchInputRef.current?.focus());
    };
    window.addEventListener("keydown", onFind);
    return () => window.removeEventListener("keydown", onFind);
  }, [searchable]);

  // Only a request made while this conversation is shown opens its search.
  // The list is mounted afresh for every conversation, and the count it was
  // mounted with is an earlier conversation's click, not this one's.
  const searchRequestAtMount = useRef(searchRequest);
  useEffect(() => {
    if (searchRequest === searchRequestAtMount.current) return;
    setSearchOpen(true);
    requestAnimationFrame(() => searchInputRef.current?.focus());
  }, [searchRequest]);

  useLayoutEffect(() => {
    if (activeMessageId) rowRefs.current.get(activeMessageId)?.scrollIntoView({ block: "center" });
  }, [activeMessageId]);

  // Layout effect so the jump happens before paint: no visible flick. Keyed
  // on the newest message alone: a full channel drops its oldest line for
  // every new one, so the count stops changing, and earlier history added in
  // front changes the count without anything new having arrived.
  //
  // It also records where the log now stands, for the earlier-history effect,
  // while the layout it just forced is still fresh: a separate read after
  // every render forced a second layout for each incoming line.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (prevScrollHeightRef.current !== null) return;
    const height = el.scrollHeight;
    if (pinnedRef.current) {
      el.scrollTop = height;
      // Only on a change: setting state from a layout effect renders again
      // before paint, even to the value it already has.
      if (missed) setMissed(false);
    } else if (!missed) {
      setMissed(true);
    }
    lastScrollRef.current = { height, top: el.scrollTop, shown: displayedMessages.length };
    // Keyed on the newest message alone, as explained above.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [newestMessageId]);

  // A tournament's visible chat height changes with its header and window.
  // Keep the latest line visible on resize, while leaving history readers alone.
  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (element === null || searchOpen) return;
    const observer = new ResizeObserver(() => {
      if (pinnedRef.current && prevScrollHeightRef.current === null) element.scrollTop = element.scrollHeight;
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [searchOpen]);

  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    pinnedRef.current = el.scrollHeight - el.scrollTop - el.clientHeight <= STICK_THRESHOLD;
    lastScrollRef.current = { ...lastScrollRef.current, height: el.scrollHeight, top: el.scrollTop };
    if (pinnedRef.current) setMissed(false);
    if (el.scrollTop < 100) {
      if (hasOlder) loadOlder();
      else requestEarlier();
    }
  };

  const jumpToLatest = () => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
    pinnedRef.current = true;
    setMissed(false);
  };

  const closeSearch = () => {
    setSearchOpen(false);
    setSearch("");
    setActiveMatch(0);
    scrollRef.current?.focus();
  };
  useOverlayLayer(searchOpen, closeSearch);

  // Last of the layout effects, so it records where every other one left the
  // log. Not after every render: a new line is recorded by the effect that
  // pins the log, and scrolling by `onScroll`. This covers what changes the
  // log's height otherwise: lines revealed or prepended, reactions, and the
  // timestamp and name preferences.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el) {
      lastScrollRef.current = {
        height: el.scrollHeight,
        top: el.scrollTop,
        shown: displayedMessages.length,
      };
    }
  }, [displayedMessages.length, reactions, showTimestamps, use24HourTime, preferences]);

  const navigateSearch = (direction: -1 | 1) => {
    if (matchingIds.length === 0) return;
    setActiveMatch((current) => (current + direction + matchingIds.length) % matchingIds.length);
  };

  return (
    <div className="chat-scroll-wrap">
      {searchOpen && (
        // A browser's find bar: a small box over the log's top right corner,
        // not a strip across it. The field is drawn as the player list's
        // search is, with the match count inside it.
        <div className="chat-find surface-raised" role="search">
          <label className="chat-find-field">
            <Icon name="search" size={14} />
            <input
              ref={searchInputRef}
              value={search}
              placeholder={t("chat.search.placeholder")}
              aria-label={t("chat.search.placeholder")}
              onChange={(event) => { setSearch(event.target.value); setActiveMatch(0); }}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing) return;
                if (event.key === "Enter") { event.preventDefault(); navigateSearch(event.shiftKey ? -1 : 1); }
              }}
            />
            <span className="chat-find-count" aria-live="polite">
              {search.trim() ? (matchingIds.length > 0 ? t("chat.search.counter", { current: normalizedMatch + 1, total: matchingIds.length }) : t("chat.search.noMatches")) : ""}
            </span>
          </label>
          {/* Up for the older match, down for the newer one, as the log runs. */}
          <button type="button" aria-label={t("chat.search.previous")} title={t("chat.search.previous")} disabled={matchingIds.length === 0} onClick={() => navigateSearch(-1)}>
            <Icon name="chevronUp" size={16} />
          </button>
          <button type="button" aria-label={t("chat.search.next")} title={t("chat.search.next")} disabled={matchingIds.length === 0} onClick={() => navigateSearch(1)}>
            <Icon name="chevronDown" size={16} />
          </button>
          <span className="chat-find-divider" aria-hidden="true" />
          <button type="button" aria-label={t("chat.search.close")} title={t("chat.search.close")} onClick={closeSearch}>
            <Icon name="close" size={14} />
          </button>
        </div>
      )}
      {/* A log: new lines are read out politely as they arrive. Additions
          only, so a reaction count ticking up or the "load older" label
          changing is not announced as if it were a message. */}
      <div
        className={`chat-messages surface-panel${searchOpen ? " is-finding" : ""}`}
        ref={scrollRef}
        onScroll={onScroll}
        role="log"
        tabIndex={-1}
        aria-live={messageLogLiveness(isFiltered, revealingOlder)}
        aria-relevant="additions"
        aria-label={
          conversationLabel
            ? t("chat.messages.logNamed", { channel: conversationLabel })
            : t("chat.messages.log")
        }
      >
        {hasOlder ? (
          <div className="chat-older-messages">
            <button type="button" className="chat-older-btn" onClick={loadOlder}>
              {t("chat.loadOlder", { count: messages.length - displayedMessages.length })}
            </button>
          </div>
        ) : loadingEarlier ? (
          <div className="chat-older-messages">
            <span className="chat-older-status">{t("chat.loadingEarlier")}</span>
          </div>
        ) : canLoadEarlier ? (
          // Scrolling to the top asks by itself; the button is for the
          // keyboard, and for a conversation too short to scroll.
          <div className="chat-older-messages">
            <button type="button" className="chat-older-btn" onClick={requestEarlier}>
              {t("chat.loadEarlier")}
            </button>
          </div>
        ) : null}
        {displayedMessages.length === 0 ? (
          <p className="muted chat-empty">{emptyLabel}</p>
        ) : (
          displayedMessages.map((message, i) => (
            <Fragment key={message.id}>
              {dayStarts[i] && (
                <div className="chat-day-divider" role="separator">
                  <span>{dayLabel(message.timestamp, today)}</span>
                </div>
              )}
              {/* A new day stamps its first line and names its sender again:
                  21:05 yesterday and 21:05 today are not the same minute. */}
              <Line
                message={message}
                self={self}
                withTime={showTimestamps && (i === 0 || dayStarts[i] || (timeLabels[i] !== "" && timeLabels[i] !== timeLabels[i - 1]))}
                use24HourTime={use24HourTime}
                continued={!dayStarts[i] && continuesPrevious(message, displayedMessages[i - 1])}
                user={usersByName.get(message.sender.toLowerCase())}
                profile={profilesByName.get(message.sender.toLowerCase())}
                social={relations}
                preferences={preferences}
                search={highlightedIds.has(message.id) ? search : ""}
                activeSearchMatch={message.id === activeMessageId}
                registerRow={registerRow}
                onNickClick={onNickClick}
                onNickContextMenu={onNickContextMenu}
                menuOpen={menuTarget === message.sender}
                pings={pings}
                onGameLink={onGameLink}
                reactions={reactions[message.msgid ?? ""] ?? EMPTY_REACTIONS}
                reactable={reactable}
                onReact={onReact ?? noReact}
                onUnreact={onUnreact}
                onReply={onReply}
                quoted={message.replyTo ? findByMsgid?.(message.replyTo) : undefined}
                lineActions={lineActions}
                announcement={isAnnouncement?.(message) ?? false}
              />
            </Fragment>
          ))
        )}
      </div>

      {missed && (
        <button type="button" className="chat-jump" onClick={jumpToLatest}>
          {t("chat.jumpToLatest")}
        </button>
      )}
    </div>
  );
});

/**
 * Today's calendar day, moved on at local midnight: a client left open over
 * night would otherwise keep calling yesterday "Today". Read again whenever
 * the window comes back as well, because a machine woken from sleep need not
 * count the time it slept towards a timer.
 */
function useToday(): string {
  const [today, setToday] = useState(() => dayKey(new Date()));
  useEffect(() => {
    const refresh = () => setToday(dayKey(new Date()));
    const now = new Date();
    const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
    const timer = window.setTimeout(refresh, midnight.getTime() - now.getTime() + 1_000);
    document.addEventListener("visibilitychange", refresh);
    window.addEventListener("focus", refresh);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", refresh);
      window.removeEventListener("focus", refresh);
    };
  }, [today]);
  return today;
}

const Line = memo(function Line({
  message,
  self,
  withTime,
  onNickClick,
  onNickContextMenu,
  menuOpen,
  use24HourTime,
  continued,
  user,
  profile,
  social,
  preferences,
  search,
  activeSearchMatch,
  registerRow,
  pings,
  onGameLink,
  reactions,
  reactable,
  onReact,
  onUnreact,
  onReply,
  quoted,
  lineActions,
  announcement,
}: {
  message: ChatMessage;
  self: string;
  withTime: boolean;
  reactions: readonly Reaction[];
  /** Whether this conversation has reactions at all. */
  reactable: boolean;
  onReact: (msgid: string, emoji: string) => void;
  onUnreact: (msgid: string, emoji: string) => void;
  onReply?: (message: ChatMessage) => void;
  /** The message this one answers, when it is still in the scrollback. */
  quoted?: ChatMessage;
  onNickClick: (nick: string) => void;
  onNickContextMenu: (nick: string, event: React.MouseEvent) => void;
  menuOpen: boolean;
  use24HourTime: boolean;
  /** This line continues the one above it, so it carries no name of its own. */
  continued: boolean;
  user: ChatUser | undefined;
  profile: PlayerProfile | undefined;
  social: Pick<SocialState, "friends" | "foes">;
  preferences: ChatPreferences;
  search: string;
  activeSearchMatch: boolean;
  registerRow: (id: string, node: HTMLDivElement | null) => void;
  pings: PingIndex;
  onGameLink: ((link: ChatGameLink) => void) | undefined;
  lineActions?: (message: ChatMessage) => ReactNode;
  /** Addressed to everyone in the conversation: tinted. */
  announcement: boolean;
}) {
  const [pickerOpen, setPickerOpen] = useState(false);
  const rowRef = useCallback(
    (node: HTMLDivElement | null) => registerRow(message.id, node),
    [registerRow, message.id],
  );
  const { t } = useTranslation();
  const time = withTime ? formatTime(message.timestamp, use24HourTime) : "";
  const fromSelf = !!self && message.sender === self;
  const body = useMemo(() => renderBody(message.content, self, search, onGameLink, pings, fromSelf, t),
    // The translation function changes with the locale, as do link tooltips.
    [message.content, self, search, onGameLink, pings, fromSelf, t]);
  const nameStyle = resolvedNickStyle(message.sender, user, social, preferences, self);
  const extraActions = lineActions?.(message);

  // Right-clicking the line answers it. The button in the corner is a hover
  // target the width of the pane away from the message it acts on, which is a
  // long way to go for the most common thing anybody does with a message. It
  // stays, because a pointer gesture is no use to the keyboard.
  //
  // Nothing is taken away by claiming the gesture: the desktop context menu
  // policy already suppresses the native menu everywhere outside a text field,
  // so a right-click on a message did nothing at all.
  const replyOnRightClick = useCallback(
    (event: React.MouseEvent) => {
      if (!repliesOnRightClick(message.kind, message.msgid, !!onReply)) return;
      event.preventDefault();
      onReply?.(message);
    },
    [onReply, message],
  );

  const nick = (
    <button
      type="button"
      className={`${nameStyle ? "chat-nick" : "chat-nick is-monochrome"}${menuOpen ? " is-menu-open" : ""}`}
      style={nameStyle}
      title={t("chat.message.openConversation", { name: message.sender })}
      onClick={() => onNickClick(message.sender)}
      onContextMenu={(e) => {
        // The player menu wins over the row's reply gesture: this is the one
        // place in a message where a right-click already meant something.
        e.stopPropagation();
        onNickContextMenu(message.sender, e);
      }}
    >
      {message.sender}
    </button>
  );

  return (
    <div
      ref={rowRef}
      className={
        `chat-message is-${message.kind}${fromSelf ? " is-self" : ""}`
        + `${activeSearchMatch ? " is-search-active" : ""}${continued ? " is-continued" : ""}`
        + `${announcement ? " is-announcement" : ""}`
      }
      onContextMenu={replyOnRightClick}
    >
      {/* The answered line, quoted from the scrollback rather than copied into
          the reply: an answer to something scrolled out of the retained window
          shows nothing, which is honest, where a stored copy would keep
          claiming text the channel no longer has. */}
      {quoted ? (
        <p className="chat-quote">
          <span className="chat-quote-sender">{quoted.sender}</span>
          <span className="chat-quote-body">{quoted.content}</span>
        </p>
      ) : null}
      {/* Info and error lines are client commentary, not somebody talking, so
          they get no nickname column: the way the Python client renders its
          INFO type. Actions fold the nick into the sentence. */}
      {message.kind === "info" || message.kind === "error" ? (
        <>
          <span className="chat-message-avatar" aria-hidden="true" />
          <span className="chat-info-prefix" aria-hidden="true" />
          <span className="chat-message-body">
            {message.sender && <span className="chat-message-actor">{message.sender} </span>}
            {body}
          </span>
        </>
      ) : message.kind === "action" ? (
        <>
          <span className="chat-message-avatar">
            {profile?.avatarUrl && (
              <img
                src={regional(profile.avatarUrl)}
                alt=""
                title={profile.avatarTooltip || undefined}
                width={40}
                height={20}
                loading="lazy"
                decoding="async"
                draggable={false}
              />
            )}
          </span>
          <span className="chat-action-star" aria-hidden="true">*</span>
          <span className="chat-message-body" style={nameStyle}>
            {nick} {body}
          </span>
        </>
      ) : (
        <>
          {/* A run of lines from one person keeps the avatar and the name on
              its first line only. Both columns stay, empty, so every body in
              the run still starts at the same place: the alignment is what
              makes the run read as one block rather than as ragged text. */}
          <span className="chat-message-avatar">
            {!continued && profile?.avatarUrl && (
              <img
                src={regional(profile.avatarUrl)}
                alt=""
                title={profile.avatarTooltip || undefined}
                width={40}
                height={20}
                loading="lazy"
                decoding="async"
                draggable={false}
              />
            )}
          </span>
          {continued ? <span className="chat-message-nick is-continued" aria-hidden="true" /> : nick}
          <span className="chat-message-body" style={nameStyle}>{body}</span>
        </>
      )}
      {/* The day on hover: a log kept across days, as a tournament room's is,
          prints only the clock. */}
      <span className="chat-message-time" title={time ? formatDateTime(message.timestamp, "") : undefined}>
        {time}
      </span>
      {message.kind !== "info" && message.kind !== "error" ? (
        <>
          {/* Always in the tab order, right after the sender's name: the
              keyboard reaches a line's actions by tabbing into the line, and
              the toolbar shows while focus is anywhere inside it (chat.css).
              Left out where the line offers nothing, rather than drawn as an
              empty box on hover. */}
          {((reactable || onReply) && message.msgid) || extraActions ? (
            <div
              className="chat-message-actions"
              role="group"
              aria-label={t("chat.message.actions", { name: message.sender })}
            >
              {reactable && message.msgid && (
                <button
                  type="button"
                  className="chat-action-btn"
                  // Marks this as a toggle for the same picker, so the picker's
                  // close-on-outside-click leaves it alone and its own click can
                  // still close what it opened.
                  data-reaction-toggle=""
                  aria-label={t("chat.reaction.add")}
                  title={t("chat.reaction.add")}
                  onClick={() => setPickerOpen((open) => !open)}
                >
                  <Icon name="smile" size={13} />
                </button>
              )}
              {onReply && message.msgid && (
                <button
                  type="button"
                  className="chat-action-btn"
                  aria-label={t("chat.reply.start")}
                  title={t("chat.reply.hint")}
                  onClick={() => onReply(message)}
                >
                  <Icon name="reply" size={13} />
                </button>
              )}
              {extraActions}
            </div>
          ) : null}
          <MessageReactions
            msgid={message.msgid ?? ""}
            reactions={reactions}
            self={self}
            pickerOpen={pickerOpen}
            onTogglePicker={() => setPickerOpen((open) => !open)}
            onClosePicker={() => setPickerOpen(false)}
            onReact={(emoji) => {
              setPickerOpen(false);
              onReact(message.msgid ?? "", emoji);
            }}
            onUnreact={(emoji) => onUnreact(message.msgid ?? "", emoji)}
          />
        </>
      ) : null}
    </div>
  );
});

