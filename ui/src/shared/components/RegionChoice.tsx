// Which set of FAF's addresses the client uses, for networks that cannot reach
// the usual ones (`faf_domain::protocol::region`).
//
// On the sign-in screen as well as in Settings, because a player who needs it
// cannot get past signing in. The backend reads its addresses once, at
// startup, so a changed choice offers the restart that applies it.

import { useState } from "react";
import type { Region } from "../../ipc/bindings";
import { ipc } from "../../ipc/client";
import { native } from "../../ipc/native";
import { useAppStore } from "../../store/store";
import { Button } from "../../design-system/Button";
import { useTranslation } from "../../i18n/useTranslation";
import type { MessageKey } from "../../i18n";
import { recordEntries } from "../records";

const REGIONS: Record<Region, MessageKey> = {
  default: "region.default",
  russia: "region.russia",
};

export function RegionChoice({ className = "settings-select" }: { className?: string }) {
  const { t } = useTranslation();
  const chosen = useAppStore((s) => s.state.settings.general.region ?? "default");
  const active = useAppStore((s) => s.state.session.region);
  const [refused, setRefused] = useState(false);
  const save = (region: Region) =>
    ipc.settle({ kind: "Settings", command: { type: "patchGeneral", payload: { patch: { region } } } });
  // Saved once more and waited for: the new process reads the file at once.
  // The shell refuses during a game, a search or a replay upload.
  // The choice stays saved.
  const restart = () => ipc.run(
    save(chosen).then(() => native.restartApp()).then((restarting) => setRefused(!restarting)),
  );
  return (
    <>
      <select
        className={className}
        value={chosen}
        onChange={(event) => {
          setRefused(false);
          ipc.run(save(event.target.value as Region));
        }}
        aria-label={t("region.label")}
      >
        {recordEntries(REGIONS).map(([value, label]) => (
          <option key={value} value={value}>{t(label)}</option>
        ))}
      </select>
      {chosen !== active && <Button onClick={restart}>{t("region.restart")}</Button>}
      {chosen !== active && refused && <small className="muted" role="status">{t("region.restartBusy")}</small>}
    </>
  );
}
