import type { AppState, ClientNotification } from "../../ipc/bindings";
import { mapPresentation } from "../../shared/mapPresentation";
import { regional } from "../../shared/region";
import { RecoverableImage } from "../../shared/components/RecoverableImage";
import { isOfficialMapPreviewUrl } from "../../ipc/native";

/** Use the same already-announced avatar/map artwork as the regular lists. */
export function notificationArtwork(item: ClientNotification, state: AppState): string | null {
  const action = item.action;
  let image: string | undefined;
  if (action?.type === "openChat") {
    image = state.social.players.find((p) => p.login.toLowerCase() === action.payload.channel.toLowerCase())?.avatarUrl;
  } else {
    const map = action?.type === "openGame" ? state.lobby.games.find((g) => g.id === action.payload.gameId)?.map
      : action?.type === "watchLive" || action?.type === "watchLiveWhenReady" ? action.payload.target.map : undefined;
    // Past the shell's own picture of a base-game map (`official-map`), which
    // leads a tile's candidates but is not a picture this passes on: the
    // preview service's art for the same map follows it.
    if (map) image = mapPresentation(state.maps.vault, map, state.coop.missions).thumbnailUrls.find((url) => !isOfficialMapPreviewUrl(url));
  }
  if (!image) return null;
  if (image.startsWith("/assets/") && !image.includes("\\")) return image;
  try {
    // Here and not at the picture: the desktop card is drawn by a window without this one's state.
    const url = new URL(regional(image));
    return url.protocol === "https:" && !url.username && !url.password ? url.href : null;
  } catch { return null; }
}

export function NotificationArtwork({ url }: { url: string | null }) {
  return url ? <RecoverableImage className="notification-artwork" src={url} alt="" decoding="async" draggable={false}
    whenBroken="remove" /> : null;
}
