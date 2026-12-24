import { useOverlayLayer } from "../../design-system/useOverlayLayer";
import { useEffect, useMemo, useRef, useState } from "react";
import { Button } from "../../design-system/Button";
import { Modal } from "../../design-system/Modal";
import { Icon } from "../../design-system/Icon";
import { SectionTabs, sectionPanelProps } from "../../design-system/SectionTabs";
import { StatusNotice } from "../../design-system/StatusNotice";
import { ipc } from "../../ipc/client";
import type { Game, PlayerCardProfile, PlayerNameRecord, PlayerProfile, PlayerRatingSummary, RatingHistoryPeriod } from "../../ipc/bindings";
import { useAppStore } from "../../store/store";
import { flagSrc } from "../../shared/countryFlags";
import { useCountryLabel } from "../../shared/hooks/useCountryLabel";
import { noteForPlayer } from "../../shared/rules/playerNotes";
import { EMPTY_REPLAY_QUERY } from "../../shared/replayQuery";
import { leaderboardLabel } from "../../shared/playerRatings";
import { requestReplaySearch } from "../../shared/replaySearchIntent";
import { PlayerAchievements } from "./PlayerAchievements";
import { PlayerClanView } from "./PlayerClanView";
import { PlayerOverview } from "./PlayerOverview";
import { PlayerResults } from "./PlayerResults";
import { PlayerMapStatistics } from "./PlayerMapStatistics";
import { PlayerStatistics } from "./PlayerStatistics";
import { RatingHistoryChart, type HistoryAxis } from "./RatingHistoryChart";
import { closePlayerCard, openPlayerCard } from "../../shared/playerCardActions";
import { takePlayerCardTab } from "../../shared/playerCardTabIntent";
import { PlayerName } from "../../shared/components/nameColors";
import { plainError } from "../../shared/plainError";
import "./player-card.css";
import { formatNumber, type MessageKey } from "../../i18n";
import { useTranslation } from "../../i18n/useTranslation";
import { formatDate, formatDateTime } from "../../shared/format/dates";
import { usePlayerMenu } from "../../shared/hooks/usePlayerMenu";
import { ProfileSkeleton } from "./ProfileSkeleton";
import { regional } from "../../shared/region";

type PlayerCardTab = "overview" | "ratings" | "statistics" | "maps" | "results" | "achievements" | "names" | "clan";

// Message *keys*, not text: these registries are module-level constants, so a
// literal would be captured once at import time and would not follow a language
// change. Callers resolve them with `t()` at render.
//
// Games before the things about the person: what they play and how it went,
// then achievements, former names and the clan. The overview shows the latest
// few names and sends "show all" here.
const TABS: Array<{ id: PlayerCardTab; label: MessageKey }> = [
  { id: "overview", label: "playerCard.tab.overview" },
  { id: "ratings", label: "playerCard.tab.ratings" },
  { id: "results", label: "playerCard.tab.results" },
  { id: "maps", label: "playerCard.tab.maps" },
  { id: "statistics", label: "playerCard.tab.statistics" },
  { id: "achievements", label: "playerCard.tab.achievements" },
  { id: "names", label: "playerCard.tab.names" },
  { id: "clan", label: "playerCard.tab.clan" },
];

const PERIODS: Array<{ value: RatingHistoryPeriod; label: MessageKey }> = [
  { value: "day", label: "playerCard.period.day" },
  { value: "week", label: "playerCard.period.week" },
  { value: "month", label: "playerCard.period.month" },
  { value: "year", label: "playerCard.period.year" },
  { value: "all", label: "playerCard.period.all" },
];

/** How many of the latest games the chart shows by game (#645); 0 is all. */
const GAME_COUNTS = [100, 500, 1_000, 0];

/** One entry in the profile search's list: an online player or an API match. */
interface LookupSuggestion {
  id: number;
  login: string;
  country: string;
  clan: string;
  /** The former name that matched, when it was not the current login. */
  formerName: string | null;
}

function PlayerLookupSearch({
  players,
  onSelect,
}: {
  players: readonly PlayerProfile[];
  onSelect: (playerId: number | null, login: string) => void;
}) {
  const countryOf = useCountryLabel();
  const { t } = useTranslation();
  const [query, setQuery] = useState("");
  const [isOpen, setIsOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const wrapRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  // Players online now answer at once from the lobby's list. Everybody else,
  // and every former name, comes from the API a moment after typing stops
  // (#315): the list of who is online was the only source, so an offline
  // account could not be suggested and of several accounts that once shared a
  // name only the one Enter resolved to could be reached.
  const lookup = useAppStore((state) => state.state.playerCard.accountLookup);
  const trimmedQuery = query.trim();
  useEffect(() => {
    if (trimmedQuery.length < 3) return;
    const timer = window.setTimeout(() => {
      ipc.send({ kind: "PlayerCard", command: { type: "lookUpAccounts", payload: { query: trimmedQuery } } });
    }, 250);
    return () => window.clearTimeout(timer);
  }, [trimmedQuery]);

  const suggestions = useMemo((): LookupSuggestion[] => {
    const needle = trimmedQuery.toLowerCase();
    if (!needle) return [];
    const matches = players.filter((p) => p.login.toLowerCase().includes(needle));
    matches.sort((a, b) => {
      const aStarts = a.login.toLowerCase().startsWith(needle);
      const bStarts = b.login.toLowerCase().startsWith(needle);
      if (aStarts && !bStarts) return -1;
      if (!aStarts && bStarts) return 1;
      return a.login.localeCompare(b.login);
    });
    const online: LookupSuggestion[] = matches.slice(0, 8).map((player) => ({
      id: player.id,
      login: player.login,
      country: player.country,
      clan: player.clan,
      formerName: null,
    }));
    // The API's answer only while it still answers what is typed.
    const known = new Set(online.map((entry) => entry.id));
    const fromApi = lookup.query === trimmedQuery
      ? lookup.matches
        .filter((match) => !known.has(match.playerId))
        .map((match): LookupSuggestion => {
          const directory = players.find((player) => player.id === match.playerId);
          return {
            id: match.playerId,
            login: match.login,
            country: directory?.country ?? "",
            clan: directory?.clan ?? "",
            formerName: match.formerName,
          };
        })
      : [];
    // As many as the API suggests (50) after the online ones; the list
    // scrolls, and the arrow keys keep the active one in view.
    return [...online, ...fromApi].slice(0, 58);
  }, [lookup, trimmedQuery, players]);

  useOverlayLayer(isOpen && suggestions.length > 0, () => setIsOpen(false));

  useEffect(() => {
    const onDocClick = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setIsOpen(false);
      }
    };
    document.addEventListener("mousedown", onDocClick);
    return () => document.removeEventListener("mousedown", onDocClick);
  }, []);

  const handleSelect = (playerId: number | null, login: string) => {
    setIsOpen(false);
    setQuery("");
    onSelect(playerId, login);
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (suggestions.length > 0) {
        setIsOpen(true);
        setActiveIndex((prev) => (prev + 1) % suggestions.length);
      }
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (suggestions.length > 0) {
        setIsOpen(true);
        setActiveIndex((prev) => (prev - 1 + suggestions.length) % suggestions.length);
      }
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (isOpen && suggestions[activeIndex]) {
        handleSelect(suggestions[activeIndex].id, suggestions[activeIndex].login);
      } else if (query.trim()) {
        handleSelect(null, query.trim());
      }
    }
  };

  return (
    <div className="player-card-lookup-wrap" ref={wrapRef}>
      <div className="player-card-lookup-field">
        <Icon name="search" size={14} className="player-card-lookup-icon" />
        <input
          ref={inputRef}
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setIsOpen(true);
            setActiveIndex(0);
          }}
          onFocus={() => {
            if (query.trim()) setIsOpen(true);
          }}
          onKeyDown={handleKeyDown}
          placeholder={t("playerCard.lookup.placeholder")}
          aria-label={t("playerCard.lookup.label")}
        />
        {query && (
          <button
            type="button"
            className="player-card-lookup-clear"
            aria-label={t("playerCard.clearSearch")}
            onClick={() => {
              setQuery("");
              setIsOpen(false);
              inputRef.current?.focus();
            }}
          >
            <Icon name="close" size={12} />
          </button>
        )}
      </div>

      {isOpen && suggestions.length > 0 && (
        <ul className="player-card-suggestions surface-raised" role="listbox">
          {suggestions.map((player, index) => (
            <li
              key={player.id}
              role="option"
              aria-selected={index === activeIndex}
              className={`player-card-suggestion-item ${index === activeIndex ? "is-selected" : ""}`}
              // Kept in view as the arrow keys walk a list longer than the box.
              ref={index === activeIndex ? (element) => element?.scrollIntoView({ block: "nearest" }) : undefined}
              onMouseDown={(e) => {
                e.preventDefault();
                handleSelect(player.id, player.login);
              }}
              onMouseEnter={() => setActiveIndex(index)}
            >
              {player.country ? (
                <img
                  className="player-card-suggestion-flag"
                  src={flagSrc(player.country)}
                  alt={countryOf(player.country)}
                  title={countryOf(player.country)}
                  width={16}
                  height={16}
                  decoding="async"
                  draggable={false}
                />
              ) : (
                <span className="player-card-suggestion-flag-placeholder" />
              )}
              <span className="player-card-suggestion-name">
                {player.clan && <span className="chat-clan">[{player.clan}]</span>}
                {player.login}
                {player.formerName && (
                  <small className="player-card-suggestion-former muted">
                    {t("playerCard.lookup.formerly", { name: player.formerName })}
                  </small>
                )}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function PlayerRatingHistory({ rating, onRatingChange, ratings }: {
  rating: PlayerRatingSummary;
  onRatingChange: (rating: PlayerRatingSummary) => void;
  ratings: PlayerRatingSummary[];
}) {
  const state = useAppStore((store) => store.state.playerCard);
  const { t } = useTranslation();
  // The last month first, and the rest on request (issue 631): a player with
  // years on FAF made the chart load every game they ever played, visibly,
  // each time the tab opened.
  const [period, setPeriod] = useState<RatingHistoryPeriod>("month");
  const [showMaximum, setShowMaximum] = useState(true);
  // By date or by game (#645). By game the period dropdown becomes a count of
  // the latest games. The API pages the history newest first, so "Last 100"
  // loads the first page and stops (#709): it used to load the whole history
  // and cut 100 off its end.
  const [axis, setAxis] = useState<HistoryAxis>("date");
  const [gameCount, setGameCount] = useState(100);
  const loadedPeriod: RatingHistoryPeriod = axis === "games" ? "all" : period;
  const latestGames = axis === "games" && gameCount > 0 ? gameCount : null;
  const playerId = state.profile?.playerId ?? 0;
  const query = (page: number) => ({
    playerId,
    leaderboardId: rating.leaderboardId,
    leaderboard: rating.technicalName,
    period: loadedPeriod,
    page,
    pageSize: 10_000,
    latestGames,
  });
  // One command, and it loads every page of the chosen period. The dropdown is
  // the only control over how much history is on screen.
  const load = () => ipc.send({
    kind: "PlayerCard",
    command: { type: "loadHistory", payload: { query: query(1) } },
  });

  useEffect(() => {
    ipc.send({
      kind: "PlayerCard",
      command: {
        type: "loadHistory",
        payload: {
          query: {
            playerId,
            leaderboardId: rating.leaderboardId,
            leaderboard: rating.technicalName,
            period: loadedPeriod,
            page: 1,
            pageSize: 10_000,
            latestGames,
          },
        },
      },
    });
  }, [loadedPeriod, latestGames, playerId, rating.leaderboardId, rating.technicalName]);

  // By game, the latest `gameCount`, numbered from the player's first game in
  // this queue. Only those are loaded now, so the count to number back from is
  // the queue's game count, the one the summary below shows, rather than the
  // length of a history that is no longer all there.
  const shown = useMemo(
    () => (latestGames !== null ? state.history.slice(-latestGames) : state.history),
    [latestGames, state.history],
  );
  const firstGame = latestGames !== null
    ? Math.max(1, rating.gamesPlayed - shown.length + 1)
    : 1;

  const loadedMaximum = useMemo(() => state.history.reduce<number | null>((best, point) => {
    const value = Number(point.rating);
    return Number.isFinite(value) && (best === null || value > best) ? value : best;
  }, null), [state.history]);

  // "All-time" is only true when the server told us the peak. Falling back to
  // the maximum of one loaded page and still calling it all-time is how the old
  // tile claimed a number it had no way to know.
  const peak = state.historyMaximum?.rating ?? loadedMaximum ?? null;
  const peakIsAuthoritative = state.historyMaximum?.rating != null;
  const busy = state.historyStatus === "loading";

  return (
    <div className="player-history-view">
      <div className="player-history-toolbar">
        <label><span>{t("playerCard.history.queue")}</span><select value={rating.leaderboardId} onChange={(event) => {
          const next = ratings.find((candidate) => candidate.leaderboardId === Number(event.target.value));
          if (next) onRatingChange(next);
        }}>{ratings.map((candidate) => <option key={candidate.leaderboardId} value={candidate.leaderboardId}>{leaderboardLabel(candidate.technicalName)}</option>)}</select></label>
        {axis === "date"
          ? <label><span>{t("playerCard.history.period")}</span><select value={period} onChange={(event) => setPeriod(event.target.value as RatingHistoryPeriod)}>{PERIODS.map((item) => <option key={item.value} value={item.value}>{t(item.label)}</option>)}</select></label>
          : <label><span>{t("playerCard.history.gameCount")}</span><select value={gameCount} onChange={(event) => setGameCount(Number(event.target.value))}>{GAME_COUNTS.map((count) => <option key={count} value={count}>{count > 0 ? t("playerCard.history.gameCount.last", { count: formatNumber(count) }) : t("playerCard.history.gameCount.all")}</option>)}</select></label>}
        {/* At the right edge (#645): it changes what the chart and the
            dropdown beside it mean, so it is set apart from them. */}
        <label className="player-history-axis"><span>{t("playerCard.history.axis")}</span><select value={axis} onChange={(event) => setAxis(event.target.value as HistoryAxis)}>
          <option value="date">{t("playerCard.history.axis.date")}</option>
          <option value="games">{t("playerCard.history.axis.games")}</option>
        </select></label>
      </div>

      {/* Four facts about the player. The old strip spent one of its four
          tiles on "History entries", which describes the query rather than
          the player; that count now sits with the paging controls it belongs
          to. */}
      <div className="player-history-summary surface-panel">
        <div>
          <span>{t("playerCard.history.current")}</span>
          <strong>{rating.rating}</strong>
          <small>{leaderboardLabel(rating.technicalName)}</small>
        </div>
        <div>
          <span>{t(peakIsAuthoritative ? "playerCard.history.peakAllTime" : "playerCard.history.peakLoaded")}</span>
          <strong>{peak?.toFixed(0) ?? t("common.notAvailable")}</strong>
          {peak != null && <small>{peak - rating.rating >= 0
            ? t("playerCard.history.aboveCurrent", { amount: (peak - rating.rating).toFixed(0) })
            : t("playerCard.history.isRecord")}</small>}
        </div>
        <div>
          <span>{t("playerCard.history.games")}</span>
          <strong>{formatNumber(rating.gamesPlayed)}</strong>
          <small>{t("playerCard.history.inThisQueue")}</small>
        </div>
        <div>
          <span>{t("playerCard.history.deviation")}</span>
          <strong>±{rating.deviation?.toFixed(0) ?? t("common.notAvailable")}</strong>
          <small>{t("playerCard.history.skillEstimate", { mean: rating.mean?.toFixed(0) ?? t("common.notAvailable") })}</small>
        </div>
      </div>

      {state.historyStatus === "failed" && (
        // Retry lives here rather than as a permanent toolbar button: a rating
        // history is a near-static record, so a refresh control only has a job
        // when the load actually failed. The reason is said plainly, with the
        // HTTP client's own words on hover for a bug report.
        <StatusNotice
          tone="error"
          action={{ label: t("common.retry"), onClick: load }}
          detail={state.historyError || undefined}
        >
          {plainError(state.historyError)}
        </StatusNotice>
      )}

      <div className="player-history-chart">
        <div className="player-history-chart-head">
          <span className="muted">{t("playerCard.history.dragHint")}</span>
          <label className="player-card-toggle">
            <input type="checkbox" checked={showMaximum} onChange={(event) => setShowMaximum(event.target.checked)} />
            {t("playerCard.history.peakLine")}
          </label>
        </div>
        {/* The placeholder is the chart's own frame at the chart's height,
            so the card does not open short and grow when the points arrive. */}
        {busy && state.history.length === 0
          ? <div className="player-rating-chart-wrap surface-panel player-history-chart-loading muted" role="status">{t("playerCard.history.loading")}</div>
          : <RatingHistoryChart points={shown} maximum={state.historyMaximum} showMaximum={showMaximum} axis={axis} firstGame={firstGame} />}
      </div>

      {/* What was loaded, and nothing to press. The two paging buttons that
          were here contradicted the period above them: "load complete history"
          next to a dropdown already reading "All time" is two answers to one
          question, and the dropdown is the one the reader chose. */}
      <div className="player-history-paging">
        <span className="muted">
          {busy && `${t("playerCard.history.loadingShort")} `}
          {t("playerCard.history.entriesLoaded", { count: formatNumber(state.history.length) })}
        </span>
        {/* The same as choosing "All time" above, one click away under the
            chart it extends. */}
        {loadedPeriod !== "all" && (
          <Button variant="primary" disabled={busy} onClick={() => setPeriod("all")}>
            {t("playerCard.history.loadAll")}
          </Button>
        )}
      </div>
    </div>
  );
}

/** Every name the account has given up, newest first. */
function PlayerNames({ names }: { names: PlayerNameRecord[] }) {
  const { t } = useTranslation();
  if (names.length === 0) return <div className="player-card-empty muted">{t("playerCard.names.empty")}</div>;
  const newestFirst = [...names].sort((left, right) => right.changeTime.localeCompare(left.changeTime));
  return (
    <div className="player-names-view">
      <table className="surface-panel">
        <thead><tr><th>{t("playerCard.names.name")}</th><th>{t("playerCard.names.usedUntil")}</th></tr></thead>
        <tbody>
          {newestFirst.map((record) => (
            <tr key={`${record.name}-${record.changeTime}`}><td>{record.name}</td><td>{formatDateTime(record.changeTime)}</td></tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** What the player is doing right now, from the lobby's own game lists. */
function usePresence(login: string | undefined): { kind: "playing" | "lobby"; title: string } | null {
  const games = useAppStore((store) => store.state.lobby.games);
  const liveGames = useAppStore((store) => store.state.lobby.liveGames);
  if (!login) return null;
  const key = login.toLocaleLowerCase();
  const seats = (game: Game) => Object.values(game.teams).some((team) => team.some((name) => name.toLocaleLowerCase() === key));
  const live = liveGames.find(seats);
  if (live) return { kind: "playing", title: live.title };
  const lobby = games.find((game) => game.host.toLocaleLowerCase() === key || seats(game));
  if (lobby) return { kind: "lobby", title: lobby.title };
  return null;
}

/**
 * The shell mounts the card for good, so this part reads one flag and nothing
 * else. Closing keeps the last profile in the state, and the card used to keep
 * every subscription its content needs: a closed card searched both game lists
 * and the whole player directory again on each lobby and social update. The
 * content mounts when the card opens, which loads a profile afresh anyway.
 */
export function PlayerCardModal() {
  const open = useAppStore((store) => store.state.playerCard.open);
  return open ? <PlayerCardContent /> : null;
}

function PlayerCardContent() {
  const countryOf = useCountryLabel();
  const state = useAppStore((store) => store.state.playerCard);
  const { t } = useTranslation();
  const me = useAppStore((store) => store.state.auth.player);
  const social = useAppStore((store) => store.state.social);
  const playerNotes = useAppStore((store) => store.state.settings.social.playerNotes);
  const { openPlayerMenu, playerMenu } = usePlayerMenu({ fromProfile: true });
  const [tab, setTab] = useState<PlayerCardTab>("overview");
  const [ratingId, setRatingId] = useState<number | null>(null);
  const [copied, setCopied] = useState(false);
  const profile = state.profile;
  // The profile `tab` was chosen for. The effect below chooses it a render
  // after a new profile lands, and until then `tab` is still the previous
  // player's: drawing it mounted that tab for the new player, so a card left
  // on Maps started the new player's whole-history scan the moment another
  // name was opened, and then switched to Overview anyway. Overview, which
  // asks for nothing, stands in for that one render.
  const [tabFor, setTabFor] = useState<PlayerCardProfile | null>(null);
  const shownTab: PlayerCardTab = tabFor === profile ? tab : "overview";
  const knownPlayer = profile
    ? social.players.find((candidate) => candidate.id === profile.playerId)
      ?? social.players.find((candidate) => candidate.login.localeCompare(profile.login, undefined, { sensitivity: "base" }) === 0)
    : undefined;
  const country = profile?.country || knownPlayer?.country || "";
  const presence = usePresence(profile?.login);

  useEffect(() => {
    if (!profile) return;
    // Overview unless the click that opened the card asked for a tab (#361).
    setTab(takePlayerCardTab() ?? "overview");
    setRatingId(profile.ratings[0]?.leaderboardId ?? null);
    setTabFor(profile);
    setCopied(false);
  }, [profile]);

  const rating =profile?.ratings.find((candidate) => candidate.leaderboardId === ratingId) ?? profile?.ratings[0] ?? null;
  const isMe = profile && me?.id === profile.playerId;
  const isFriend = profile ? social.friends.some((name) => name.localeCompare(profile.login, undefined, { sensitivity: "base" }) === 0) : false;
  const playerNote = profile ? noteForPlayer(playerNotes, profile.playerId) : "";
  const setRelation = (relation: "friend" | "foe", member: boolean) => profile && ipc.send({ kind: "Social", command: { type: "setRelation", payload: { playerId: profile.playerId, login: profile.login, relation, member } } });
  const openHistory = (next: PlayerRatingSummary) => { setRatingId(next.leaderboardId); setTab("ratings"); };
  // Join, select, then switch tab: the order `usePlayerMenu` uses. Joining
  // alone only made the conversation active when no channel was, so the
  // player landed on whatever chat had been open before.
  const messagePlayer = async (login: string) => {
    await ipc.settle({ kind: "Chat", command: { type: "joinChannel", payload: { channel: login } } });
    await ipc.settle({ kind: "Chat", command: { type: "selectChannel", payload: { channel: login } } });
    await ipc.settle({ kind: "Nav", command: { type: "select", payload: { tab: "chat" } } });
    closePlayerCard();
  };
  const browseReplays = () => {
    if (!profile) return;
    requestReplaySearch({ ...EMPTY_REPLAY_QUERY, player: profile.login, exactPlayer: true });
    ipc.send({ kind: "Nav", command: { type: "select", payload: { tab: "replays" } } });
    closePlayerCard();
  };
  const copyName = async () => {
    if (!profile) return;
    await navigator.clipboard.writeText(profile.login);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1_500);
  };
  // The avatar the player wears: the profile's when it lists one as worn, the
  // lobby's otherwise, which also knows it for somebody whose avatars the
  // profile could not load.
  const wornAvatar = profile?.avatars.find((avatar) => avatar.selected && avatar.url);
  const avatarUrl = wornAvatar?.url || knownPlayer?.avatarUrl || "";
  const avatarName = wornAvatar?.tooltip || knownPlayer?.avatarTooltip || "";
  const displayName = profile?.login || state.requestedLogin || t("playerCard.fallbackName");

  return (
    <Modal
      className="player-card-modal"
      // The player's name, as the heading shows it: "Dialog" named nothing.
      ariaLabel={t("playerCard.dialogAria", { name: displayName })}
      onClose={() => void closePlayerCard()}
    >
      {/* Who, then what you can do with them. The identity reads left to right
          as everywhere else in the client (avatar, clan tag, name), with the
          facts about the person in one quiet line under it; the actions sit
          at the end, the main one last. Copying the name is a small thing
          done to the name, so it sits beside it as an icon. */}
      <header className="player-card-hero">
        <div className="player-card-identity">
          <div className="player-card-name-row">
            {avatarUrl && (
              <img
                className="player-card-avatar"
                src={regional(avatarUrl)}
                alt=""
                title={avatarName || undefined}
                width={40}
                height={20}
                decoding="async"
                draggable={false}
              />
            )}
            {profile?.clan && (
              <button
                type="button"
                className="player-card-clan-tag"
                title={t("playerCard.hero.openClan", { name: profile.clan.name })}
                onClick={() => setTab("clan")}
              >
                [{profile.clan.tag}]
              </button>
            )}
            <h2><PlayerName name={displayName} /></h2>
            {profile && (
              <button
                type="button"
                className="player-card-copy"
                aria-label={t(copied ? "leaderboard.player.copied" : "playerCard.action.copyName")}
                title={t(copied ? "leaderboard.player.copied" : "playerCard.action.copyName")}
                onClick={() => void copyName()}
              >
                <Icon name={copied ? "check" : "copy"} size={14} />
              </button>
            )}
          </div>
          {profile && (
            <ul className="player-card-meta">
              {country && (
                <li>
                  <img
                    src={flagSrc(country)}
                    alt=""
                    width={16}
                    height={16}
                    decoding="async"
                    draggable={false}
                  />
                  {countryOf(country)}
                </li>
              )}
              {profile.registeredAt && (
                <li title={formatDateTime(profile.registeredAt)}>
                  {t("playerCard.hero.memberSince", { date: formatDate(profile.registeredAt, "", { year: "numeric", month: "long" }) })}
                </li>
              )}
              {presence && (
                <li className={`player-card-presence is-${presence.kind}`} title={presence.title || undefined}>
                  <span className="player-card-presence-dot" aria-hidden />
                  {presence.kind === "playing" ? t("playerCard.presence.playing") : t("playerCard.presence.lobby")}
                </li>
              )}
              {isMe && <li className="player-card-you">{t("playerCard.hero.you")}</li>}
            </ul>
          )}
        </div>
        {profile && (
          <div className="player-card-actions">
            <Button onClick={browseReplays}>
              <Icon name="replays" size={15} />
              {t("playerCard.action.replays")}
            </Button>
            {!isMe && (
              <Button onClick={() => setRelation("friend", !isFriend)} aria-pressed={isFriend}>
                <Icon name={isFriend ? "check" : "plus"} size={15} />
                {t(isFriend ? "playerCard.action.friend" : "playerCard.action.addFriend")}
              </Button>
            )}
            {/* Everything else the player menu offers anywhere in the client
                (foe, mute, name colour, party invite, join or watch their
                game, report), behind one button rather than a row of them. */}
            {!isMe && (
              <Button aria-haspopup="menu" onClick={(event) => openPlayerMenu(profile.login, event)}>
                {t("playerCard.action.more")}
                <Icon name="chevronDown" size={14} />
              </Button>
            )}
            {!isMe && (
              <Button variant="primary" onClick={() => void messagePlayer(profile.login)}>
                <Icon name="chat" size={15} />
                {t("playerCard.action.message")}
              </Button>
            )}
          </div>
        )}
      </header>

      {/* A profile on screen being refreshed says so in a line; a first load
          shows the overview's shape below instead, so the card opens at about
          the height it keeps. */}
      {state.profileStatus === "loading" && profile && <div className="player-card-loading muted">{t("playerCard.profileLoading")}</div>}
      {state.profileStatus === "failed" && (
        // A plain sentence rather than the reason as it was sent ("error
        // sending request for url (...)"), which stays on hover. Retry asks
        // for the same name again, as opening it did.
        <StatusNotice
          tone="error"
          className="player-card-failure"
          action={{ label: t("common.retry"), onClick: () => void openPlayerCard(null, state.requestedLogin) }}
          detail={state.profileError || undefined}
        >
          {plainError(state.profileError)}
        </StatusNotice>
      )}
      {/* Same underline strip as the Play and Chat tabs, rather than a row of
          pill buttons: these switch a view, they do not perform an action.
          Looking up somebody else is the quiet thing at its end. */}
      <div className="player-card-nav">
        {profile ? (
          <SectionTabs
            active={shownTab}
            ariaLabel={t("playerCard.sections.aria")}
            className="player-card-tabs"
            items={TABS.map((item) => ({ id: item.id, label: t(item.label) }))}
            onChange={setTab}
            idPrefix="player-card"
          />
        ) : <span className="player-card-tabs" />}
        <PlayerLookupSearch
          players={social.players}
          onSelect={(playerId, login) => void openPlayerCard(playerId, login)}
        />
      </div>
      {state.profileStatus === "loading" && !profile && (
        <div className="player-card-content">
          <ProfileSkeleton />
        </div>
      )}
      {profile && (
        <div className="player-card-content" {...sectionPanelProps("player-card", shownTab)}>
          {shownTab === "overview" && (
            <PlayerOverview
              profile={profile}
              note={playerNote}
              isMe={Boolean(isMe)}
              onOpenHistory={openHistory}
              onOpenTab={setTab}
            />
          )}
          {shownTab === "ratings" && rating && <PlayerRatingHistory rating={rating} ratings={profile.ratings} onRatingChange={(next) => setRatingId(next.leaderboardId)} />}
          {shownTab === "ratings" && !rating && <div className="player-card-empty muted">{t("playerCard.noRatingHistory")}</div>}
          {shownTab === "statistics" && <PlayerStatistics profile={profile} />}
          {shownTab === "maps" && <PlayerMapStatistics playerId={profile.playerId} />}
          {shownTab === "results" && <PlayerResults playerId={profile.playerId} />}
          {shownTab === "achievements" && <PlayerAchievements achievements={profile.achievements} />}
          {shownTab === "names" && <PlayerNames names={profile.names} />}
          {shownTab === "clan" && (
            <PlayerClanView
              clan={profile.clan}
              selfLogin={me?.name ?? ""}
              onMessageLeader={messagePlayer}
              /* Management only on your own card. Every control it draws is
                 about the clan *you* are in, and the server would refuse
                 every one of them aimed at somebody else's. */
              manageable={me !== null && me.id === profile.playerId}
            />
          )}
        </div>
      )}
      {playerMenu}
    </Modal>
  );
}
