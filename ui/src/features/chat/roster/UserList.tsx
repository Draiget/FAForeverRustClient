// The channel roster.
//
// Takes the Java client's grouped, filterable user list (`ChatUserListController`
// + `ChatUserCategory`): users are bucketed into ordered categories with a
// count per header, and a search box narrows the list without losing the
// grouping. Takes the Python client's "N users (type to filter)" affordance for
// the search field's label, which says what the box does without a tooltip.
//
// Each row carries the same decorations both clients show: avatar, country
// flag and clan tag: all of which come from the lobby's player record rather
// than from IRC, so an IRC-only nickname simply renders bare.
//
// The filter button beside the search box (#513) narrows the list to a rating
// range on one board and can order the players inside each group by that
// rating, highest first; the groups themselves stay where they are, and the
// rating shows at the end of each row while either is set.
//
// A player you wrote a note about carries a small mark after the name, with
// the note as its tooltip (#519): the note was only ever visible on the
// profile, so nothing in the list said there was one.
//
// Double-click opens a private conversation; right-click opens the user menu.
// From the keyboard, Enter or Space on a row opens the conversation, since a
// keyboard has no double-click (see `opensConversationOnClick`).

import { memo, useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ChatPreferences, ChatUser, Game, PlayerProfile, SocialState, MapSummary } from "../../../ipc/bindings";
import { Icon } from "../../../design-system/Icon";
import { ipc } from "../../../ipc/client";
import { useAppStore } from "../../../store/store";
import { playersByNickname } from "../../../store/reducer";
import { useTranslation } from "../../../i18n/useTranslation";
import { useRememberedFilter, useRememberedFilters } from "../../../shared/filterMemory";
import {
  USER_CATEGORY_LABELS,
  USER_CATEGORY_ORDER,
  categoryOf,
  displayName,
  ownClanTag,
  resolvedNickStyle,
  type UserCategory,
} from "../messages/chatFormat";
import { flagSrc } from "../../../shared/countryFlags";
import { useCountryLabel } from "../../../shared/hooks/useCountryLabel";
import { GameSummaryPopover } from "./GameSummaryPopover";
import { gamePresenceIndex, type GamePresence } from "./gameSummary";
import { usePlayerRatingCard } from "./PlayerRatingCard";
import { PlayerNoteMark } from "../../../shared/components/PlayerNoteMark";
import { DEFAULT_ROSTER_VIEW, readRosterView, shapeRoster, showsRating } from "./rosterSort";
import { RosterViewMenu } from "./RosterViewMenu";
import { displayedRating } from "../../../shared/playerRatings";
import { RecoverableImage } from "../../../shared/components/RecoverableImage";
import { regional } from "../../../shared/region";

/**
 * The away group is collapsed until opened (issue 835). `#aeolus` keeps
 * thousands of disconnected players, and opening the chat should not start
 * with a list ten times longer than the one it had. So that group alone is
 * stored inverted, as a marker that it was opened: a stored preference that
 * predates the group then means "collapsed" without being rewritten.
 */
const AWAY_SHOWN = "awayShown";

export function collapsedCategories(stored: readonly string[]): Set<string> {
  const collapsed = new Set(stored);
  if (collapsed.delete(AWAY_SHOWN)) collapsed.delete("away");
  else collapsed.add("away");
  return collapsed;
}

interface Props {
  users: ChatUser[];
  self: string;
  social: SocialState;
  openGames: Game[];
  liveGames: Game[];
  mapVault: MapSummary[];
  preferences: ChatPreferences;
  onOpenConversation: (nick: string) => void;
  onContextMenu: (nick: string, event: React.MouseEvent) => void;
  /**
   * Whose player menu is open, if anybody's.
   *
   * The menu opens under the pointer, which by then has left the row it was
   * opened from, so the row stops looking hovered at the exact moment the
   * menu needs it to say who it is about. The row keeps the hover styling
   * while its menu is up; the menu no longer repeats the name itself.
   */
  menuTarget: string | null;
}

/**
 * Row height, if the stylesheet cannot be read for some reason. Only a fallback:
 * the real value is `--roster-row-height` on `.chat-roster-list`, which is also
 * what makes the rows that tall. Hard-coding it here instead is what broke this
 * list before, because a row is 24 px and a row for someone in a game was 28 px,
 * against an assumed 26 px.
 */
const FALLBACK_ITEM_HEIGHT = 26;
const OVERSCAN = 10; // extra rows to render above and below visible viewport

/** The single row height every roster row is laid out at, from the stylesheet. */
function measureItemHeight(list: HTMLElement): number {
  const declared = getComputedStyle(list).getPropertyValue("--roster-row-height");
  const parsed = Number.parseFloat(declared);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : FALLBACK_ITEM_HEIGHT;
}

/**
 * Whether a click on a roster row opens the conversation.
 *
 * A pointer opens it on double-click, and a single click stays free for the
 * rating card that hovering or focusing a row shows. Enter and Space activate a
 * button with a click whose `detail` (the click count) is 0, and that is the
 * only activation a keyboard has, so it opens the conversation directly: the
 * row was a button that did nothing at all when pressed.
 */
export function opensConversationOnClick(clickCount: number): boolean {
  return clickCount === 0;
}

type RosterFlatItem =
  | { type: "header"; category: UserCategory; count: number; collapsed: boolean; key: string }
  | { type: "user"; user: ChatUser; category: UserCategory; key: string };

export const UserList = memo(function UserList({
  users,
  self,
  social,
  openGames,
  liveGames,
  mapVault,
  preferences,
  onOpenConversation,
  onContextMenu,
  menuTarget,
}: Props) {
  const { t } = useTranslation();
  // Remembered as the filter setting says (#447).
  const [filter, setFilter] = useRememberedFilter("chat.users", "", (value) => typeof value === "string");
  const { filters: rememberedView, setFilters: setView } = useRememberedFilters("chat.usersView", DEFAULT_ROSTER_VIEW);
  const view = useMemo(() => readRosterView(rememberedView), [rememberedView]);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(600);
  const [itemHeight, setItemHeight] = useState(FALLBACK_ITEM_HEIGHT);
  const listRef = useRef<HTMLDivElement>(null);

  const presences = useMemo(
    () => gamePresenceIndex(openGames, liveGames),
    [liveGames, openGames],
  );

  // Collapsed categories are a persisted preference, not component state: this
  // list is remounted on every tab switch, so local state would forget the
  // choice constantly. The Java client persists it too.
  const hidden = useMemo(
    () => collapsedCategories(preferences.hiddenRosterCategories),
    [preferences.hiddenRosterCategories],
  );

  // One category and a direction, applied by the backend to the list it
  // holds: a list rebuilt here, even from the newest snapshot, lost a fold
  // when two headers were clicked inside one round trip.
  const toggleCategory = useCallback(
    (category: UserCategory) => {
      const stored = useAppStore.getState().state.settings.chat.hiddenRosterCategories;
      const hiddenNow = collapsedCategories(stored).has(category);
      // The away group is stored inverted: see `collapsedCategories`.
      const value = category === "away" ? AWAY_SHOWN : category;
      ipc.send({
        kind: "Settings",
        command: {
          type: "setListMember",
          payload: { list: "hiddenRosterCategories", value, member: category === "away" ? hiddenNow : !hiddenNow },
        },
      });
    },
    [],
  );

  // Shared with the message list, which needs exactly the same index.
  const profilesByLogin = playersByNickname(social.players);
  // Notes are kept by account id, so a renamed player keeps theirs.
  const playerNotes = useAppStore((s) => s.state.settings.social.playerNotes);
  const notesById = useMemo(
    () => new Map(playerNotes.map((entry) => [entry.playerId, entry.note])),
    [playerNotes],
  );

  const groups = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    const matching = needle
      ? users.filter((u) => u.name.toLowerCase().includes(needle))
      : users;
    // Without the lobby we can't tell an account from an IRC-only nickname;
    // see `categoryOf`, which is where the whole of this decision lives. It
    // used to be repeated here, and the copy is how the roster and everything
    // else that asks the same question drift apart.
    const socialKnown = social.players.length > 0;
    const ownClan = ownClanTag(social, self);
    const buckets = new Map<UserCategory, ChatUser[]>(
      USER_CATEGORY_ORDER.map((c) => [c, [] as ChatUser[]]),
    );
    for (const user of matching) {
      buckets.get(categoryOf(user, self, social, socialKnown, ownClan))?.push(user);
    }
    const profileOf = (nickname: string) => profilesByLogin.get(nickname.toLowerCase());
    // Yourself stays whatever the range says: the "You" group is where the
    // list starts, and an empty one reads as the list being broken.
    const isSelf = (user: ChatUser) => user.name.toLowerCase() === self.toLowerCase();
    for (const [category, bucket] of buckets) buckets.set(category, shapeRoster(bucket, view, profileOf, isSelf));
    return buckets;
  }, [users, self, social, filter, view, profilesByLogin]);

  // Flatten ordered categories and users into a unified virtualization list.
  const flatItems = useMemo<RosterFlatItem[]>(() => {
    const list: RosterFlatItem[] = [];
    for (const category of USER_CATEGORY_ORDER) {
      const bucket = groups.get(category) ?? [];
      if (bucket.length === 0) continue;
      const collapsed = hidden.has(category) && filter.trim() === "";
      list.push({
        type: "header",
        category,
        count: bucket.length,
        collapsed,
        key: `hdr-${category}`,
      });
      if (!collapsed) {
        for (const user of bucket) {
          list.push({
            type: "user",
            user,
            category,
            key: `usr-${user.name}`,
          });
        }
      }
    }
    return list;
  }, [groups, hidden, filter]);

  useLayoutEffect(() => {
    const el = listRef.current;
    if (!el) return;
    setViewportHeight(el.clientHeight || 600);
    setItemHeight(measureItemHeight(el));
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        if (entry.contentRect.height > 0) {
          setViewportHeight(entry.contentRect.height);
        }
      }
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const totalHeight = flatItems.length * itemHeight;
  const startIndex = Math.max(0, Math.floor(scrollTop / itemHeight) - OVERSCAN);
  const endIndex = Math.min(flatItems.length, Math.ceil((scrollTop + viewportHeight) / itemHeight) + OVERSCAN);
  const topPadding = startIndex * itemHeight;
  const visibleItems = flatItems.slice(startIndex, endIndex);

  return (
    <div className="chat-roster surface-panel" id="chat-roster">
      <div className="chat-roster-search">
        <label className="chat-roster-search-field">
          <Icon name="search" size={14} />
          <input
            type="search"
            value={filter}
            placeholder={t("chat.roster.filterPlaceholder", { count: users.length })}
            aria-label={t("chat.roster.filterAria", { count: users.length })}
            onChange={(e) => {
              setFilter(e.target.value);
              setScrollTop(0);
              if (listRef.current) listRef.current.scrollTop = 0;
            }}
          />
        </label>
        <RosterViewMenu
          view={view}
          onChange={(next) => {
            setView(next);
            setScrollTop(0);
            if (listRef.current) listRef.current.scrollTop = 0;
          }}
        />
      </div>

      <div
        className="chat-roster-list"
        ref={listRef}
        onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
      >
        {flatItems.length === 0 ? (
          users.length > 0 && (
            <p className="muted chat-empty">{t("chat.roster.noMatch", { filter: filter.trim() })}</p>
          )
        ) : (
          <div className="chat-roster-virtual-track" style={{ height: totalHeight }}>
            <ul
              className="chat-roster-virtual-window"
              style={{ transform: `translateY(${topPadding}px)` }}
            >
              {visibleItems.map((item) => {
                if (item.type === "header") {
                  return (
                    <li key={item.key} className="chat-roster-group-header">
                      <h3>
                        <button
                          type="button"
                          className="chat-roster-heading"
                          aria-expanded={!item.collapsed}
                          title={t(
                            item.collapsed ? "chat.roster.showCategory" : "chat.roster.hideCategory",
                            { category: t(USER_CATEGORY_LABELS[item.category]) },
                          )}
                          onClick={() => toggleCategory(item.category)}
                        >
                          <Icon
                            name="chevronRight"
                            size={15}
                            className={
                              item.collapsed
                                ? "chat-roster-chevron"
                                : "chat-roster-chevron is-open"
                            }
                          />
                          <span className="chat-roster-heading-label">
                            {t(USER_CATEGORY_LABELS[item.category])}
                          </span>
                          {/* Every group but this one answers "how many?".
                              "You" is always one person, so the 1 beside it
                              was a number nobody could ever read anything
                              from. */}
                          {item.category !== "self" && (
                            <span className="chat-roster-count">{item.count}</span>
                          )}
                        </button>
                      </h3>
                    </li>
                  );
                }
                const profile = profilesByLogin.get(item.user.name.toLowerCase());
                return (
                  <RosterRow
                    key={item.key}
                    user={item.user}
                    profile={profile}
                    note={profile ? notesById.get(profile.id) : undefined}
                    sortedRating={showsRating(view) ? displayedRating(profile, view.board) : undefined}
                    social={social}
                    presence={presences.get(item.user.name.toLocaleLowerCase()) ?? null}
                    mapVault={mapVault}
                    preferences={preferences}
                    self={self}
                    onOpenConversation={onOpenConversation}
                    onContextMenu={onContextMenu}
                    menuOpen={menuTarget === item.user.name}
                  />
                );
              })}
            </ul>
          </div>
        )}
      </div>
    </div>
  );
});

const RosterRow = memo(function RosterRow({
  user,
  profile,
  note,
  sortedRating,
  social,
  presence,
  mapVault,
  preferences,
  self,
  onOpenConversation,
  onContextMenu,
  menuOpen,
}: {
  user: ChatUser;
  profile: PlayerProfile | undefined;
  /** The player's note, when one was written about them. */
  note: string | undefined;
  /**
   * The rating on the board the list is filtered or ordered by, shown at the
   * end of the row: `null` for nobody rated on that board, `undefined` while
   * the list is neither.
   */
  sortedRating: number | null | undefined;
  social: SocialState;
  presence: GamePresence | null;
  mapVault: MapSummary[];
  preferences: ChatPreferences;
  self: string;
  onOpenConversation: (nick: string) => void;
  onContextMenu: (nick: string, event: React.MouseEvent) => void;
  menuOpen: boolean;
}) {
  const countryOf = useCountryLabel();
  const nameStyle = resolvedNickStyle(user.name, user, social, preferences, self);
  const { cardProps, anchorRef, card } = usePlayerRatingCard(
    displayName(user.name, profile),
    profile,
  );
  return (
    <li className="chat-roster-item">
      <div
        className={menuOpen ? "chat-roster-user is-menu-open" : "chat-roster-user"}
        onContextMenu={(e) => onContextMenu(user.name, e)}
      >
        <button
          ref={anchorRef as React.RefObject<HTMLButtonElement>}
          type="button"
          className="chat-roster-identity"
          onClick={(e) => {
            if (opensConversationOnClick(e.detail)) onOpenConversation(user.name);
          }}
          onDoubleClick={() => onOpenConversation(user.name)}
          {...cardProps}
        >
          <span className="chat-avatar">
            {profile?.avatarUrl ? (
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
            ) : null}
          </span>
          {profile?.country ? (
            <RecoverableImage
              className="chat-flag"
              src={flagSrc(profile.country)}
              alt={countryOf(profile.country)}
              title={countryOf(profile.country)}
              width={16}
              height={16}
              decoding="async"
              draggable={false}
            />
          ) : null}
          <span
            className={`chat-nick${nameStyle ? "" : " is-monochrome"}`}
            style={nameStyle}
          >
            {profile?.clan && <span className="chat-clan">[{profile.clan}]</span>}
            {user.name}
          </span>
          <PlayerNoteMark note={note} />
        </button>
        {sortedRating !== undefined && (
          <span className="chat-roster-rating">{sortedRating ?? "\u2013"}</span>
        )}
        {presence && <GameSummaryPopover presence={presence} social={social} vault={mapVault} />}
      </div>
      {card}
    </li>
  );
});
