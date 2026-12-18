// Chat tab: the multi-channel IRC client.
//
// Layout follows the reference clients' information architecture in this
// client's quieter shell: channels as a tab strip along the top (the Java
// client's tab pane), the conversation below it with its topic in the header,
// and the roster in a right sidebar grouped the way both clients group it,
// you first, then moderators, friends, other players, and IRC-only nicknames
// last.
//
// All of it is driven by `state.chat` plus `state.social`; this view holds no
// conversation state of its own. The app shell starts the live session after
// account login, and the small fallback below covers a tab mounted before that
// event arrived.

import { useForegroundInterval } from "../../shared/hooks/useForegroundInterval";
import { openContacts } from "../../shared/contactsActions";
import { sectionPanelProps } from "../../design-system/SectionTabs";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties } from "react";
import { ipc } from "../../ipc/client";
import { useAppStore } from "../../store/store";
import { Button } from "../../design-system/Button";
import { Icon } from "../../design-system/Icon";
import type { ChatChannel, ChatMessage, ChatStatus, Game, Reaction } from "../../ipc/bindings";
import { isPrivateChannel } from "../../store/reducer";
import { typistsAt } from "../../store/reducers/chat";
import { CHAT_TABS_ID, ChannelTabs } from "./ChannelTabs";
import type { ChatGameLink } from "./messages/chatFormat";
import { Composer } from "./messages/Composer";
import { ConversationAside } from "./ConversationAside";
import { MessageList, type MessageReactionsMap } from "./messages/MessageList";
import { visibleChatMessages } from "./messages/messageFilters";
import { useDisplayedChatPreferences } from "./displayedPreferences";
import { RosterResizeHandle, clampRosterWidth, rosterTier } from "./roster/RosterResizeHandle";
import { UserList } from "./roster/UserList";
import { usePlayerMenu } from "../../shared/hooks/usePlayerMenu";
import "./chat.css";
import { t, type MessageKey } from "../../i18n";
import { useTranslation } from "../../i18n/useTranslation";
import { joinGame as joinLobbyGame } from "../../shared/joinGame";
import { partyChannelLabel, partyChatChannel } from "../../shared/partyChat";

/** Mirrors `faf_domain::state::chat::DEFAULT_CHANNEL`. */
const DEFAULT_CHANNEL = "#aeolus";

const STATUS_LABEL = {
  disconnected: "chat.status.disconnected",
  connecting: "chat.status.connecting",
  connected: "chat.status.connected",
} as const satisfies Record<ChatStatus, MessageKey>;

/**
 * What the header line says about the open conversation.
 *
 * The topic when the channel has one, since that is the thing the tab strip
 * cannot show. Without a topic it falls back to who is here, which the roster
 * also reports: a duplicate is better than a blank row, and IRC channels
 * without a topic are the minority.
 */
/**
 * Whether a channel's topic is just the channel's own name.
 *
 * `#aeolus` arrives with exactly that as its topic, so the row under the tab
 * strip printed the name the tab above it had already printed, in smaller and
 * greyer type. A topic that says nothing is the same as no topic.
 */
function topicRepeatsTheName(name: string, topic: string): boolean {
  const bare = (value: string) => value.trim().replace(/^#+/, "").toLocaleLowerCase();
  return bare(topic) === bare(name);
}

/**
 * What the row above a conversation says: the topic, who a private chat is
 * with, or, for a channel with nothing better, how many are in it (a number,
 * so the header can draw it the way the leaderboard draws its player count).
 */
function channelContext(channel: ChatChannel | undefined, status: ChatStatus): string | number {
  if (!channel) return t(STATUS_LABEL[status]);
  if (channel.topic && !topicRepeatsTheName(channel.name, channel.topic)) return channel.topic;
  if (isPrivateChannel(channel.name)) return t("chat.header.privateWith", { name: channel.name });
  // Who is here: the disconnected the server keeps seated are not (issue 835).
  return channel.users.filter((user) => !user.away).length;
}

const sendMessage = (channel: string, content: string, replyTo = "") =>
  ipc.send({
    kind: "Chat",
    command: { type: "sendMessage", payload: { channel, content, replyTo } },
  });
const setTyping = (channel: string, composing: boolean) =>
  ipc.send({ kind: "Chat", command: { type: "setTyping", payload: { channel, composing } } });
const react = (channel: string, msgid: string, emoji: string) =>
  ipc.send({ kind: "Chat", command: { type: "react", payload: { channel, msgid, emoji } } });
const unreact = (channel: string, msgid: string, emoji: string) =>
  ipc.send({ kind: "Chat", command: { type: "unreact", payload: { channel, msgid, emoji } } });
const selectChannel = (channel: string) =>
  ipc.send({ kind: "Chat", command: { type: "selectChannel", payload: { channel } } });
const joinChannel = (channel: string) =>
  ipc.send({ kind: "Chat", command: { type: "joinChannel", payload: { channel } } });
const leaveChannel = (channel: string) =>
  ipc.send({ kind: "Chat", command: { type: "leaveChannel", payload: { channel } } });
// Game links in a message. Friend/foe, party and profile actions belong to the
// player menu, which owns its own commands (see `usePlayerMenu`).
const joinGame = (game: Game) =>
  void joinLobbyGame(game.id);
const watchGame = (game: Game) =>
  ipc.send({
    kind: "Replays",
    command: { type: "watchLive", payload: { uid: game.id, modName: game.modName, map: game.map } },
  });

export function ChatView() {
  const { t } = useTranslation();
  const channels = useAppStore((s) => s.state.chat.channels);
  const activeChannelName = useAppStore((s) => s.state.chat.activeChannel);
  const chatStatus = useAppStore((s) => s.state.chat.status);
  const username = useAppStore((s) => s.state.chat.username);
  const social = useAppStore((s) => s.state.social);
  const player = useAppStore((s) => s.state.auth.player);
  const games = useAppStore((s) => s.state.lobby.games);
  const liveGames = useAppStore((s) => s.state.lobby.liveGames);
  const lobbyStatus = useAppStore((s) => s.state.lobby.status);
  const mapVault = useAppStore((s) => s.state.maps.vault);
  const chatPreferences = useDisplayedChatPreferences();
  // The party's room, so the strip can refuse to close it: it belongs to the
  // party's lifecycle, not to this tab. The backend owns joining and parting;
  // this name is only used to present and protect the automatic room.
  const party = useAppStore((s) => s.state.lobby.party);
  const partyChannel = partyChatChannel(party, social, player);
  const { openPlayerMenu, playerMenu, playerMenuTarget } = usePlayerMenu();
  const [searchRequest, setSearchRequest] = useState(0);
  const [gameLinkNotice, setGameLinkNotice] = useState("");
  const [rosterWidth, setRosterWidth] = useState(() => clampRosterWidth(chatPreferences.rosterWidth));

  // The roster's game badges resolve their map art through `maps.vault`, but
  // nothing here was asking for it: the vault is loaded by the Play, Maps and
  // Replay tabs only. Opening the client straight into chat therefore left
  // every badge falling back to a guessed CDN path, which 404s for any map
  // whose folder name carries a version suffix, so "some maps" silently became
  // placeholders. The service ignores this once the vault is loaded or being
  // loaded, so asking on every mount costs nothing.
  useEffect(() => {
    ipc.send({ kind: "Maps", command: { type: "loadVault" } });
  }, []);

  useEffect(() => {
    setRosterWidth(clampRosterWidth(chatPreferences.rosterWidth));
  }, [chatPreferences.rosterWidth]);

  useEffect(() => {
    if (!gameLinkNotice) return;
    const timeout = window.setTimeout(() => setGameLinkNotice(""), 5_000);
    return () => window.clearTimeout(timeout);
  }, [gameLinkNotice]);

  const active = useMemo(
    () => channels.find((c) => c.name === activeChannelName) ?? channels[0],
    [channels, activeChannelName],
  );

  // Reading the open channel. It counts unread like any other now (active is
  // not read: see the chat reducer), so it is marked read here, where it is on
  // screen, and only while the window has focus. Messages that arrive behind a
  // running game stay counted until the player is actually back.
  const activeName = active?.name ?? "";
  const activeUnread = active?.unread ?? 0;
  useEffect(() => {
    if (!activeName) return;
    if (activeUnread === 0) return;
    const markRead = () => {
      if (document.hasFocus()) void selectChannel(activeName);
    };
    markRead();
    window.addEventListener("focus", markRead);
    return () => window.removeEventListener("focus", markRead);
  }, [activeName, activeUnread]);

  const isLive = chatStatus === "connected" || chatStatus === "connecting";
  const self = username || player?.name || "";

  const foes = useAppStore((s) => s.state.social.foes);

  // Channel commentary (joins, parts, quits, topic changes) is filtered here
  // rather than dropped on arrival, so flipping the preference reveals history
  // that already exists: the Python client's `joinsparts` behaviour without
  // its "you had to have it on at the time" cost.
  // Keyed on the messages, not the channel: marking a channel read changes
  // its unread count, and the list should not be filtered again for that.
  const activeMessages = active?.messages;
  const messages = useMemo(() => {
    if (!activeMessages) return [];
    return visibleChatMessages(activeMessages, chatPreferences, { foes });
  }, [activeMessages, chatPreferences, foes]);

  const nicknames = useMemo(() => active?.users.filter((u) => !u.away).map((u) => u.name) ?? [], [active]);

  // Cleared on every channel switch: an anchor points at a message in one
  // conversation and means nothing in the next.
  const [replyTo, setReplyTo] = useState<{ msgid: string; sender: string } | null>(null);
  useEffect(() => setReplyTo(null), [active?.name]);

  const findByMsgid = useCallback(
    (msgid: string) => active?.messages.find((message) => message.msgid === msgid),
    [active],
  );

  // Keyed on the reactions alone: the channel object changes with every new
  // line, and a fresh map each time made the message list re-measure itself.
  const activeReactions = active?.reactions;
  const reactionsByMessage = useMemo<MessageReactionsMap>(() => {
    const map: Record<string, readonly Reaction[]> = {};
    for (const entry of activeReactions ?? []) map[entry.msgid] = entry.entries;
    return map;
  }, [activeReactions]);

  // A typing notice expires on the reader's clock, so the view needs its own
  // tick: nothing arrives from the backend to say "that is no longer true".
  // One second is the coarsest interval that still retires a notice promptly.
  // The tick only redraws; the notices are checked against the time as the
  // view is drawn. The tick sleeps through a game, and a notice checked against
  // its last reading stayed up until the game ended.
  const [, setTypingTick] = useState(() => Math.floor(Date.now() / 1000));
  const typists = active ? typistsAt(active, Math.floor(Date.now() / 1000), self) : [];
  const anyTyping = (active?.typing?.length ?? 0) > 0;
  useForegroundInterval(() => setTypingTick(Math.floor(Date.now() / 1000)), 1000, anyTyping);

  // The game presence in a private conversation's panel crosses the live-replay
  // delay boundary on the reader's clock, so the view supplies a redraw tick.
  // The time itself is read as the view is drawn, like `typists` above, so a
  // paused tick never hands the panel a stale timestamp from mount time.
  const [, setAsideTick] = useState(0);
  const inPrivateConversation = !!active && isPrivateChannel(active.name);
  useForegroundInterval(() => setAsideTick((tick) => tick + 1), 30_000, inPrivateConversation);
  const minuteNow = Math.floor(Date.now() / 1000);

  // Stable across renders, as the list's other handlers are: `MessageList`
  // and every line in it are memoised, and a fresh function each render
  // re-rendered all of them on every lobby, social or typing update.
  const reactInActive = useCallback(
    (msgid: string, emoji: string) => void react(activeName, msgid, emoji),
    [activeName],
  );
  const unreactInActive = useCallback(
    (msgid: string, emoji: string) => void unreact(activeName, msgid, emoji),
    [activeName],
  );
  const loadEarlierInActive = useCallback(
    () =>
      ipc.send({
        kind: "Chat",
        command: { type: "loadEarlierHistory", payload: { channel: activeName } },
      }),
    [activeName],
  );
  const replyToMessage = useCallback(
    (message: ChatMessage) => setReplyTo({ msgid: message.msgid ?? "", sender: message.sender }),
    [],
  );

  const openConversation = useCallback((nick: string) => {
    if (!nick || nick === self) return;
    void joinChannel(nick);
    void selectChannel(nick);
  }, [self]);

  const commitRosterWidth = useCallback((width: number) => {
    const preferences = useAppStore.getState().state.settings.chat;
    if (preferences.rosterWidth === width) return;
    ipc.send({
      kind: "Settings",
      command: { type: "patchChat", payload: { patch: { rosterWidth: width } } },
    });
  }, []);

  const activateGameLink = useCallback((link: ChatGameLink) => {
    const lobby = useAppStore.getState().state.lobby;
    const game = (link.kind === "openGame" ? lobby.games : lobby.liveGames)
      .find((candidate) => candidate.id === link.uid);
    if (!game) {
      setGameLinkNotice(t("chat.gameLink.unavailable"));
      return;
    }
    setGameLinkNotice("");
    if (link.kind === "openGame") void joinGame(game);
    else void watchGame(game);
    // `t` is part of the identity: switching language must rebuild this so a
    // later click reports the failure in the language now selected.
  }, [t]);

  // Where the conversation's own card starts, below the channel tabs and the
  // row of controls, so a private conversation's side panel can start level
  // with it rather than level with the tabs (#448). Measured rather than
  // summed from the stylesheet: the tabs and the row wrap at narrow widths.
  // The conversation area rather than the card itself, so the panel does not
  // jump down when the search bar opens over the card: the bar is part of
  // the conversation, and without it the two start at the same pixel.
  const chatRef = useRef<HTMLDivElement>(null);
  const [cardTop, setCardTop] = useState(0);
  const privateConversation = Boolean(active && isPrivateChannel(active.name));
  useLayoutEffect(() => {
    const root = chatRef.current;
    const card = root?.querySelector<HTMLElement>(".chat-main .chat-scroll-wrap");
    if (!privateConversation || !root || !card) return;
    const measure = () => setCardTop(Math.max(0, Math.round(
      card.getBoundingClientRect().top - root.getBoundingClientRect().top,
    )));
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(root);
    observer.observe(card);
    return () => observer.disconnect();
  }, [privateConversation, active?.name]);

  const chatStyle = {
    "--chat-card-top": `${cardTop}px`,
    "--chat-roster-width": `${rosterWidth}px`,
    "--chat-font-size": `${chatPreferences.fontSize || 13}px`,
    "--chat-sender-width": `${chatPreferences.senderWidth || 116}px`,
  } as CSSProperties;

  return (
    <div className="chat" style={chatStyle} ref={chatRef}>
      <section className="chat-main">
        <ChannelTabs
          channels={channels}
          active={active?.name ?? ""}
          defaultChannel={DEFAULT_CHANNEL}
          partyChannel={partyChannel}
          onSelect={(c) => void selectChannel(c)}
          onJoin={(c) => void joinChannel(c)}
          onLeave={(c) => void leaveChannel(c)}
        />

        <div className="chat-channel-panel" {...(active ? sectionPanelProps(CHAT_TABS_ID, active.name) : {})}>
        {/* The strip above already names the channel, so this row carries only
            what it does not: the topic, and the controls that act on the
            conversation. */}
        <header className="chat-head">
          {(() => {
            const context = channelContext(active, chatStatus);
            // The head count, at the size of the controls beside it: a status
            // line for the room, not a heading.
            return typeof context === "number" ? (
              <span className="chat-online-count">
                <Icon name="users" size={14} />
                <span>{t("chat.header.online", { count: context })}</span>
              </span>
            ) : (
              <p className="chat-topic" title={active?.topic || undefined}>
                {context}
              </p>
            );
          })()}
          <span className="spacer" />
          <div className="chat-head-controls">
            <Button className="chat-head-button" onClick={openContacts}>
              <Icon name="users" size={14} /> {t("contacts.title")}
            </Button>
            {gameLinkNotice && <span className="chat-link-notice" role="status">{gameLinkNotice}</span>}
            {/* A button that looks like one, as "More filters" does elsewhere:
                as bare text with an icon it read as a label. */}
            <Button
              className="chat-head-button"
              title={t("chat.search.shortcut")}
              onClick={() => setSearchRequest((request) => request + 1)}
            >
              <Icon name="search" size={14} /> {t("chat.search.open")}
            </Button>
            <label className="chat-toggle">
              <input
                type="checkbox"
                checked={chatPreferences.showJoinsParts}
                onChange={(event) => ipc.send({
                  kind: "Settings",
                  command: {
                    type: "patchChat",
                    payload: {
                      patch: { showJoinsParts: event.target.checked },
                    },
                  },
                })}
              />
              {t("chat.joinsAndParts")}
            </label>
          </div>
        </header>

        {active ? (
          <MessageList
            key={active.name}
            messages={messages}
            self={self}
            emptyLabel={
              isLive
                ? t("chat.empty.live")
                : t("chat.empty.offline")
            }
            onNickClick={openConversation}
            onNickContextMenu={openPlayerMenu}
            menuTarget={playerMenuTarget}
            showTimestamps={chatPreferences.showTimestamps}
            use24HourTime={chatPreferences.use24HourTime}
            users={active.users}
            social={social}
            preferences={chatPreferences}
            reactions={reactionsByMessage}
            onReact={reactInActive}
            onUnreact={unreactInActive}
            onReply={replyToMessage}
            findByMsgid={findByMsgid}
            conversationLabel={partyChannelLabel(active.name)}
            searchRequest={searchRequest}
            onGameLink={activateGameLink}
            onLoadEarlier={loadEarlierInActive}
            earlierExhausted={active.historyExhausted}
          />
        ) : (
          <div className="chat-scroll-wrap">
            <p className="muted chat-empty">
              <Icon name="chat" size={18} /> {t(STATUS_LABEL[chatStatus])}
            </p>
          </div>
        )}

        <p className="chat-typing" aria-live="polite">
          {typists.length === 0
            ? ""
            : typists.length === 1
              ? t("chat.typing.one", { name: typists[0] })
              : typists.length === 2
                ? t("chat.typing.two", { first: typists[0], second: typists[1] })
                : t("chat.typing.many", { count: typists.length })}
        </p>

        <Composer
          channel={active?.name ?? DEFAULT_CHANNEL}
          nicknames={nicknames}
          disabled={!isLive || !active}
          onSend={(content) => {
            void sendMessage(active?.name ?? DEFAULT_CHANNEL, content, replyTo?.msgid ?? "");
            setReplyTo(null);
          }}
          onTyping={(composing, channel) => void setTyping(channel, composing)}
          replyTo={replyTo}
          onCancelReply={() => setReplyTo(null)}
        />
        </div>
      </section>

      {active && !isPrivateChannel(active.name) && (
        <div className="chat-roster-shell">
          <RosterResizeHandle
            width={rosterWidth}
            onResize={setRosterWidth}
            onCommit={commitRosterWidth}
          />
          <UserList
            users={active.users}
            self={self}
            social={social}
            openGames={games}
            liveGames={liveGames}
            mapVault={mapVault}
            preferences={chatPreferences}
            onOpenConversation={openConversation}
            onContextMenu={openPlayerMenu}
            menuTarget={playerMenuTarget}
          />
        </div>
      )}

      {/* A private conversation has no roster, and the column was reserved and
          left blank. What belongs there is the context of the conversation:
          what the other person is doing, and how long they have been at it. */}
      {active && isPrivateChannel(active.name) && (
        <div className="chat-roster-shell">
          <RosterResizeHandle
            width={rosterWidth}
            onResize={setRosterWidth}
            onCommit={commitRosterWidth}
          />
          <ConversationAside
            peer={active.name}
            self={player?.name ?? ""}
            social={social}
            lobbyStatus={lobbyStatus}
            channels={channels}
            openGames={games}
            liveGames={liveGames}
            mapVault={mapVault}
            now={minuteNow}
            onOpenConversation={openConversation}
            onPlayerContextMenu={openPlayerMenu}
            tier={rosterTier(rosterWidth)}
          />
        </div>
      )}

      {playerMenu}
    </div>
  );
}
