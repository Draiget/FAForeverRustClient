// The warning about a vault the game cannot read (#848).
//
// Shown once per start of the client while the maps or mods folder sits in a
// sync folder or on a path with characters outside ASCII; see vaultLocation.ts
// for why either breaks the game. Confirm moves both folders to the fallback
// location and points the vault there, which the backend reports back as a
// notification. Cancel leaves everything where it is, and the warning comes
// back on the next start: the game is still broken, and there is no "never
// again" for that.
//
// Windows only: the fallback is ProgramData, and elsewhere the client picks
// the paths the game runs under itself.

import { useState } from "react";
import { ConfirmDialog } from "../../design-system/ConfirmDialog";
import { useTranslation } from "../../i18n/useTranslation";
import { ipc } from "../../ipc/client";
import { runsOnWindows } from "../../shared/platform";
import { useAppStore } from "../../store/store";
import { vaultWarning } from "./vaultLocation";

const moveVault = () => ipc.send({ kind: "Settings", command: { type: "moveVaultToFallback" } });

export function VaultLocationDialog() {
  const { t } = useTranslation();
  const mapsDir = useAppStore((s) => s.state.install.resolved.mapsDir);
  const modsDir = useAppStore((s) => s.state.install.resolved.modsDir);
  // What's new goes first: two dialogs on top of each other answer neither.
  const whatsNewUp = useAppStore((s) => s.state.clientUpdate.whatsNew !== null);
  const [answered, setAnswered] = useState(false);

  const warning = vaultWarning(mapsDir, modsDir);
  if (!warning || answered || whatsNewUp || !runsOnWindows()) return null;

  return (
    <ConfirmDialog
      title={t("vaultLocation.title")}
      body={t(warning.problem === "syncFolder" ? "vaultLocation.syncFolder" : "vaultLocation.nonAscii", {
        path: warning.path,
      })}
      warning={t("vaultLocation.move")}
      confirmLabel={t("vaultLocation.confirm")}
      onConfirm={() => {
        setAnswered(true);
        moveVault();
      }}
      onCancel={() => setAnswered(true)}
    />
  );
}
