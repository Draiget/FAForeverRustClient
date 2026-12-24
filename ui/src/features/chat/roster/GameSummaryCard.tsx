// What is known about the game a player is in, as one card.
//
// Shared deliberately. The same facts are shown in two places: floating out of
// a roster badge on hover, and standing open beside a private conversation.
// Two copies would have drifted the moment either grew a field, and the second
// place exists precisely because the first one is not always enough.

import { useState, type ReactNode } from "react";
import { useForegroundInterval } from "../../../shared/hooks/useForegroundInterval";

import type { MapSummary, SocialState } from "../../../ipc/bindings";
import { Icon } from "../../../design-system/Icon";
import { MapThumbnail } from "../../../shared/components/MapThumbnail";
import { MapPreviewDialog } from "../../../shared/components/MapPreviewZoom";
import { openPlayerCard } from "../../../shared/playerCardActions";
import { observerTeam, playingCount } from "../../../shared/gameRules";
import { GLOBAL_LEADERBOARD, gameLeaderboard, leaderboardLabel } from "../../../shared/playerRatings";
import { useNamedMapGeneration } from "../../../shared/hooks/useNamedMapGeneration";
import { displayName } from "../messages/chatFormat";
import { usePlayerRatingCard } from "./PlayerRatingCard";
import { flagSrc } from "../../../shared/countryFlags";
import { useCountryLabel } from "../../../shared/hooks/useCountryLabel";
import { formatGameTime } from "../../../shared/format/durations";
import { mapPresentation, mapSize } from "../../../shared/mapPresentation";
import { splitGoAdapterTitle } from "../../../shared/goAdapterTitle";
import { useAppStore } from "../../../store/store";
import {
  gameStartedSeconds,
  gameTeamSummaries,
  type GamePresence,
  type GameSummaryPlayer,
  type GameSummaryTeam,
} from "./gameSummary";
import type { MessageKey } from "../../../i18n";
import { useTranslation } from "../../../i18n/useTranslation";
import { RecoverableImage } from "../../../shared/components/RecoverableImage";
import { regional } from "../../../shared/region";

export const STATUS_LABEL = {
  hosting: "chat.presence.hosting",
  lobbying: "chat.presence.lobbying",
  playing: "chat.presence.playing",
  playingDelayed: "chat.presence.playingDelayed",
} as const satisfies Record<GamePresence["status"], MessageKey>;

interface Props {
  presence: GamePresence;
  social: SocialState;
  vault: MapSummary[];
  /** Keep the one-second clock ticking while a game or replay runs. */
  tickDuringGames?: boolean;
  /** Skipped by a closed popover: this is the expensive half of the card. */
  showTeams?: boolean;
  /** Drawn beside the title where the card is not already next to a badge. */
  showMap?: boolean;
  /**
   * Makes the names in the lineup clickable: profile card on a click, private
   * conversation on a double click, player menu on a right click.
   *
   * Optional, and absent where the lineup has nowhere to host a menu. The
   * rating card on hover is offered either way, since it is not a control.
   */
  onOpenConversation?: (nickname: string) => void;
  onPlayerContextMenu?: (nickname: string, event: React.MouseEvent) => void;
  /**
   * The one thing to do with this game, drawn under the status in the header,
   * beside the map. The hover card puts "Watch live" or "Join game" here: at
   * the foot of the card it sat a lineup's height away from the map people
   * point at, and on a full 6v6 below the fold (issue 351).
   */
  action?: ReactNode;
  /**
   * Opens the enlarged map for a caller that has to hold it itself. The hover
   * card does: it closes as soon as the dialog covers it, and a preview kept in
   * the card's own state went with it, a blink after it opened (issue 359).
   * Without this the card keeps the preview, which is right where the card
   * stays on screen.
   */
  onOpenMapPreview?: () => void;
}

/**
 * The game's clock, to the second, while the card is on screen.
 *
 * Its own component with its own one-second timer, so each tick redraws this
 * span and nothing else: the card sits in the conversation sidebar too, whose
 * own presence check ticks twice a minute. The elapsed time is read from the
 * wall clock on every render rather than carried in from mount time, so a
 * badge that mounted before the game launched never opens on `0m 00s` even
 * when background timers are paused.
 */
function GameTime({ started, duringGames = false }: { started: number; duringGames?: boolean }) {
  const [, setTick] = useState(0);
  useForegroundInterval(() => setTick((tick) => tick + 1), 1000, true, duringGames);
  return <>{formatGameTime(Math.max(0, Math.floor(Date.now() / 1000) - started))}</>;
}

/**
 * One name in a lineup, with the same hover card the channel roster shows.
 *
 * Its own component because the card is a hook, and a hook cannot be called
 * from inside the `map` over a team. Worth the component: this used to be a
 * native `title`, which is the one surface the theme cannot reach, so the
 * rating summary was a white operating-system slab in Aeolus' roster and a
 * white operating-system slab here, and only the roster got fixed.
 *
 * The card is `pointer-events: none`, so opening one over the panel this name
 * sits in cannot take the pointer away from it.
 */
function GameSummaryPlayerName({
  player,
  onOpenConversation,
  onPlayerContextMenu,
}: {
  player: GameSummaryPlayer;
  onOpenConversation?: (nickname: string) => void;
  onPlayerContextMenu?: (nickname: string, event: React.MouseEvent) => void;
}) {
  const { cardProps, anchorRef, card } = usePlayerRatingCard(
    displayName(player.login, player.profile),
    player.profile,
  );
  if (!onPlayerContextMenu) {
    // Nowhere to put a menu, so the name is not a control. The hover card still
    // is not a control either, so it can be offered anyway.
    return (
      <>
        <span
          className="chat-game-player-static"
          ref={anchorRef}
          {...cardProps}
        >
          {player.login}
        </span>
        {card}
      </>
    );
  }
  return (
    <>
      <button
        ref={anchorRef as React.RefObject<HTMLButtonElement>}
        type="button"
        className="chat-game-player"
        onClick={() => void openPlayerCard(player.profile?.id ?? null, player.login)}
        onDoubleClick={() => onOpenConversation?.(player.login)}
        onContextMenu={(event) => onPlayerContextMenu(player.login, event)}
        {...cardProps}
      >
        {player.login}
      </button>
      {card}
    </>
  );
}

export function GameSummaryCard({
  presence,
  social,
  vault,
  tickDuringGames = false,
  showTeams = true,
  showMap = false,
  onOpenConversation,
  onPlayerContextMenu,
  action,
  onOpenMapPreview,
}: Props) {
  const countryOf = useCountryLabel();
  const { t } = useTranslation();
  const presentation = mapPresentation(vault, presence.game.map);
  const status = t(STATUS_LABEL[presence.status]);
  const teams = showTeams ? gameTeamSummaries(presence.game, social) : [];
  const leaderboard = gameLeaderboard(presence.game.ratingType);
  const mapGen = useNamedMapGeneration(presence.game.map);
  const started = gameStartedSeconds(presence);
  // The picture beside the title is 64px of map (issue 359). The Play tab has
  // had the enlarged, zoomable one for a while, and the reader looking at a
  // conversation is asking the same question about the same game: which map,
  // and where do the spawns sit. Same dialog as the Maps tab's, so the zoom,
  // the pan and the copy button are the ones already learned elsewhere.
  const [previewOpen, setPreviewOpen] = useState(false);
  const openPreview = onOpenMapPreview ?? (() => setPreviewOpen(true));
  // Named for what it answers rather than for the field it came from: how long
  // somebody has been playing, or how long a lobby has been sitting open.
  const elapsedLabel = presence.status === "hosting" || presence.status === "lobbying"
    ? t("chat.game.openFor")
    : t("chat.game.gameTime");
  // A team's total only means something against another team's, and a team of
  // one would repeat its player's rating on the line above it.
  const contested = teams.filter((team) => !observerTeam(team.id)).length > 1;
  const showsTeamRating = (team: GameSummaryTeam) =>
    contested && !observerTeam(team.id) && team.players.length > 1 && team.rating !== null;

  return (
    <>
      <header className="chat-game-popover-head">
        {showMap && (
          <div className="chat-game-card-map-wrap">
            <button
              type="button"
              className="chat-game-card-map-open"
              onClick={openPreview}
              title={t("maps.preview.enlarge", { name: presentation.displayName })}
              aria-label={t("maps.preview.enlarge", { name: presentation.displayName })}
            >
              <MapThumbnail
                mapName={presence.game.map}
                vault={vault}
                className="chat-game-card-map"
                placeholderClassName="chat-game-card-map chat-game-map-placeholder"
                preferCanonicalPreview
              />
            </button>
            {(mapGen.canGenerate || mapGen.isGenerating) && (
              <button
                type="button"
                className="chat-game-card-map-btn"
                disabled={mapGen.isGenerating}
                onClick={(event) => {
                  event.stopPropagation();
                  mapGen.generate();
                }}
                title={mapGen.generateLabel}
                aria-label={mapGen.generateLabel}
              >
                <Icon
                  name={mapGen.isGenerating ? "refresh" : "plus"}
                  size={12}
                  className={mapGen.isGenerating ? "spin" : undefined}
                />
              </button>
            )}
          </div>
        )}
        <div className="chat-game-popover-info">
          {/* The title shares its line with the one thing to do here, so the
              way in stays beside the map (issue 351) without a column of its
              own narrowing every line under it. */}
          <div className="chat-game-title-row">
            <strong>{splitGoAdapterTitle(presence.game.title).title || t("chat.game.untitled")}</strong>
            {action}
          </div>
          {/* Worded as the replay tab's cards word it (#448). */}
          <span className="chat-game-popover-map">{t("replays.card.onMap", { map: presentation.displayName })}</span>
          {/* One line of facts, led by what the game is doing and for how
              long. The status says which clock this is, so the time drops its
              label on screen and keeps it for a screen reader. */}
          <div className="chat-game-meta">
            <div>
              <span className="chat-game-state">
                <span className={`chat-game-status is-${presence.status}`}>{status}</span>
                {started !== null && (
                  <span className="chat-game-elapsed">
                    <span className="chat-game-sr">{elapsedLabel} </span>
                    <GameTime started={started} duringGames={tickDuringGames} />
                  </span>
                )}
              </span>
              {/* Only a mod other than FAF's own. "FAF" stood on nearly every
                  card, and a fact that is always there tells nobody anything. */}
              {presence.game.modName.toLocaleLowerCase() !== "faf" && (
                <span>{presence.game.modName.toUpperCase()}</span>
              )}
              <span>
                {t("chat.game.players", { count: playingCount(presence.game), max: presence.game.maxPlayers })}
              </span>
              {/* Named where it is not the global board, and so is every
                  rating in the lineup below it. */}
              {presence.game.averageRating > 0 && (
                <span>
                  {leaderboard === GLOBAL_LEADERBOARD
                    ? t("chat.game.average", { rating: presence.game.averageRating })
                    : t("chat.game.boardAverage", {
                        rating: presence.game.averageRating,
                        board: leaderboardLabel(leaderboard),
                      })}
                </span>
              )}
            </div>
          </div>
        </div>
      </header>
      {showTeams && (teams.length > 0 ? (
        <div className="chat-game-teams">
          {teams.map((team) => {
            // The avatar box is held open on every row of a team where anyone
            // has an avatar, so its names stay in one column, as in the
            // roster. A team where nobody has one keeps those 40 px for names.
            const avatars = team.players.some((player) => player.profile?.avatarUrl);
            return (
              <section className={`chat-game-team${avatars ? " has-avatars" : ""}`} key={team.id}>
                {/* The replay tab's ruled team line (#448): the team, and its
                    combined rating over the column of ratings it adds up. The
                    head count went: the names under it are the count. */}
                <h4>
                  <span>{team.label}</span>
                  {showsTeamRating(team) && (
                    <span className="chat-game-team-rating" title={t("lobby.browser.combinedRating")}>
                      <span className="chat-game-sr">{t("lobby.browser.combinedRating")} </span>
                      {team.rating}
                    </span>
                  )}
                </h4>
                <ul>
                  {team.players.map((player) => (
                    <li key={player.login}>
                      {/* Avatar, flag, name: the order the channel roster beside
                          this card draws a player in. */}
                      {avatars && (
                        <span className="chat-game-player-avatar" aria-hidden="true">
                          {player.profile?.avatarUrl ? (
                            <img
                              src={regional(player.profile.avatarUrl)}
                              alt=""
                              title={player.profile.avatarTooltip || undefined}
                              width={40}
                              height={20}
                              loading="lazy"
                              decoding="async"
                              draggable={false}
                            />
                          ) : null}
                        </span>
                      )}
                      {player.country ? (
                        <RecoverableImage
                          src={flagSrc(player.country)}
                          alt={countryOf(player.country)}
                          title={countryOf(player.country)}
                          width={16}
                          height={16}
                          decoding="async"
                          draggable={false}
                        />
                      ) : <span className="chat-game-flag-placeholder" />}
                      <GameSummaryPlayerName
                        player={player}
                        onOpenConversation={onOpenConversation}
                        onPlayerContextMenu={onPlayerContextMenu}
                      />
                      {player.rating !== null && <small>{player.rating}</small>}
                    </li>
                  ))}
                </ul>
              </section>
            );
          })}
        </div>
      ) : (
        <p className="chat-game-no-teams muted">{t("chat.game.noLineup")}</p>
      ))}
      {previewOpen && (
        <GameMapPreviewDialog
          presence={presence}
          vault={vault}
          onClose={() => setPreviewOpen(false)}
        />
      )}
    </>
  );
}

/**
 * The enlarged map of the game a card describes (issue 359). Its own component
 * so a caller can keep it open after the card itself has gone: see
 * `onOpenMapPreview`.
 */
export function GameMapPreviewDialog({
  presence,
  vault,
  onClose,
}: {
  presence: GamePresence;
  vault: MapSummary[];
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const presentation = mapPresentation(vault, presence.game.map);
  // A generated map carries its size in its name, and the generator slice has
  // it decoded wherever anything has asked. Nothing here asks, so this is the
  // answer if one is already there and nothing if not.
  const decodedSize = useAppStore(
    (state) => state.state.mapGenerator.decoded?.[presence.game.map]?.mapSize,
  );
  const size = mapSize(vault, presence.game.map, decodedSize);
  return (
    <MapPreviewDialog
      map={{ folderName: presence.game.map, displayName: presentation.displayName }}
      onClose={onClose}
      meta={[
        size?.full,
        t("chat.game.players", {
          count: playingCount(presence.game),
          max: presence.game.maxPlayers,
        }),
      ].filter(Boolean).join(" · ")}
    >
      {/* The same art the thumbnail resolved, asked for large: a game's map
          can be one the generator just made, which the vault has never heard
          of. */}
      <MapThumbnail
        mapName={presence.game.map}
        vault={vault}
        className="chat-game-preview-zoom-img"
        placeholderClassName="chat-game-preview-placeholder"
        preferCanonicalPreview
        large
      />
    </MapPreviewDialog>
  );
}
