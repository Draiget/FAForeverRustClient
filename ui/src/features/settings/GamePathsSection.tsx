// Settings → Paths section. Lets a non-developer point the client at their
// FA installs without exporting FAF_GAME_PATH/FAF_REPLAY_GAME_PATH by hand,
// previously the only way to configure them at all. Two independent paths
// by design (see faf-domain's settings module docs): live games and replay
// playback can run different FA builds/versions.

import { ipc } from "../../ipc/client";
import { native } from "../../ipc/native";
import { Button } from "../../design-system/Button";
import { useAppStore } from "../../store/store";
import { useTranslation } from "../../i18n/useTranslation";
import { gameAppStateKey, useGameAppStatus } from "../../shared/gameApp";
import { runsOnAndroid } from "../../shared/platform";

/** Opens on the executable already set, so a fix is one click away from it. */
function pickExe(current: string, onPicked: (path: string) => void): void {
  ipc.run(native.selectFile({
    filters: [{ name: "ForgedAlliance.exe", extensions: ["exe"] }],
    defaultPath: current || undefined,
  }).then((path) => {
    if (path) onPicked(path);
  }));
}

const setGamePath = (path: string) =>
  ipc.send({ kind: "Settings", command: { type: "setGamePath", payload: { path } } });

const setReplayGamePath = (path: string) =>
  ipc.send({ kind: "Settings", command: { type: "setReplayGamePath", payload: { path } } });

function PathRow({
  label,
  path,
  ready,
  pending,
  onPick,
}: {
  label: string;
  path: string;
  /** Whether the configured executable actually exists (checked by the backend). */
  ready: boolean;
  /**
   * Whether the executable is absent but the client will download it there.
   * See the install slice: this is what a machine that has never run FAF looks
   * like, and it stats identically to a path that is simply wrong.
   */
  pending: boolean;
  onPick: () => void;
}) {
  const { t } = useTranslation();
  // Four distinct states worth telling apart: unset, waiting for its first
  // download, set-but-gone, and fine. The middle two look identical on disk and
  // mean opposite things: one needs nothing from the user at all, the other
  // needs a different path.
  const status = !path ? "unset" : ready ? "ok" : pending ? "pending" : "missing";
  const STATUS_LABEL = {
    unset: t("settings.paths.unset"),
    pending: t("settings.paths.pending"),
    missing: t("settings.paths.missing"),
    ok: t("settings.paths.ok"),
  } as const;

  return (
    <div className="settings-path-row">
      <div className="settings-path-info">
        <span className="settings-path-label">{label}</span>
        <span className="settings-path-value">{path || t("settings.paths.unset")}</span>
        <span className={`settings-path-status is-${status}`}>{STATUS_LABEL[status]}</span>
      </div>
      <Button onClick={onPick}>{t("settings.paths.browse")}</Button>
    </div>
  );
}

/**
 * Android's answer to the two paths above: the game there is FAF's game app,
 * which the player installs and which keeps its own files, so there is no
 * path to choose, only whether the client found it.
 */
function GameAppRow() {
  const { t } = useTranslation();
  const status = useGameAppStatus();
  const state = status?.state;
  const tone = state === "ready" ? "ok" : state === undefined ? "unset" : "missing";
  const label =
    status === undefined
      ? t("gameApp.checking")
      : status === null
        ? t("gameApp.unknown")
        : t(gameAppStateKey(status.state));
  return (
    <div className="settings-path-row">
      <div className="settings-path-info">
        <span className="settings-path-label">{t("gameApp.title")}</span>
        <span className="settings-path-value">
          {status?.versionName
            ? t("gameApp.version", { version: status.versionName })
            : t("gameApp.installHint")}
        </span>
        <span className={`settings-path-status is-${tone}`}>{label}</span>
      </div>
    </div>
  );
}

export function GamePathsSection() {
  if (runsOnAndroid()) return <GameAppRow />;
  return <DesktopGamePaths />;
}

function DesktopGamePaths() {
  const { t } = useTranslation();
  const gamePath = useAppStore((s) => s.state.settings.gamePath);
  const replayGamePath = useAppStore((s) => s.state.settings.replayGamePath);
  const install = useAppStore((s) => s.state.install);

  return (
    <div>
      <PathRow
        label={t("settings.paths.gameInstall")}
        path={gamePath}
        ready={install.gameReady}
        pending={install.gamePending}
        onPick={() => pickExe(gamePath, setGamePath)}
      />
      <PathRow
        label={t("settings.paths.replayInstall")}
        path={replayGamePath}
        ready={install.replayReady}
        pending={install.replayPending}
        onPick={() => pickExe(replayGamePath, setReplayGamePath)}
      />
    </div>
  );
}
