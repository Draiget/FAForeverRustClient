// An installed map in 3D, drawn the way the game draws it (`MapRenderer`).
// Loaded only when somebody opens it: the shaders are most of its size.

import { useEffect, useRef, useState } from "react";
import { Button } from "../../../design-system/Button";
import { Icon } from "../../../design-system/Icon";
import { Modal } from "../../../design-system/Modal";
import { StatusNotice } from "../../../design-system/StatusNotice";
import type { MessageKey } from "../../../i18n";
import { useTranslation } from "../../../i18n/useTranslation";
import { native } from "../../../ipc/native";
import { plainError } from "../../../shared/plainError";
import { steer } from "./controls";
import { EVERYTHING, MapRenderer, NoWebGl, PictureLost, type Shown } from "./MapRenderer";
import "./map-3d.css";

const LAYERS: [keyof Shown, MessageKey][] = [
  ["water", "maps.view3d.water"],
  ["decals", "maps.view3d.decals"],
  ["props", "maps.view3d.props"],
  ["shadows", "maps.view3d.shadows"],
  ["fog", "maps.view3d.fog"],
  ["sky", "maps.view3d.sky"],
  ["glow", "maps.view3d.glow"],
];

type Status = { type: "loading" } | { type: "details" } | { type: "ready" } | { type: "failed"; error: unknown };

export function Map3dDialog({ folderName, title, onClose }: { folderName: string; title: string; onClose: () => void }) {
  const { t } = useTranslation();
  const stage = useRef<HTMLDivElement>(null);
  const renderer = useRef<MapRenderer | null>(null);
  const [status, setStatus] = useState<Status>({ type: "loading" });
  const [substitute, setSubstitute] = useState(false);
  const [shown, setShown] = useState<Shown>(EVERYTHING);

  useEffect(() => {
    const host = stage.current;
    if (!host) return;
    // A canvas of its own for each run: one whose context was given back
    // never gets another.
    const canvas = document.createElement("canvas");
    host.append(canvas);
    let map: MapRenderer | null = null;
    let current = true;
    const failed = (error: unknown) => {
      if (!current) return;
      map?.stop();
      setStatus({ type: "failed", error });
    };
    setStatus({ type: "loading" });
    setSubstitute(false);
    try {
      map = new MapRenderer(canvas, {
        scene: () => native.readMapScene(folderName),
        data: () => native.readMapSceneData(folderName),
        assets: (paths) => native.readMapSceneAssets(paths),
      });
    } catch (error) {
      failed(error);
    }
    const letGo = map ? steer(host, map) : undefined;
    const lost = () => failed(new PictureLost("webglcontextlost"));
    canvas.addEventListener("webglcontextlost", lost);
    renderer.current = map;
    map
      ?.start((loading) => {
        if (!current) return;
        setSubstitute(map?.substitute ?? false);
        setStatus({ type: loading ? "details" : "ready" });
      })
      .catch(failed);
    return () => {
      current = false;
      canvas.removeEventListener("webglcontextlost", lost);
      letGo?.();
      map?.stop();
      renderer.current = null;
      canvas.remove();
    };
  }, [folderName]);

  useEffect(() => {
    if (renderer.current) renderer.current.shown = shown;
  }, [shown, folderName]);

  const busy = status.type === "loading" || status.type === "details";
  const explain = (error: unknown) => {
    if (error instanceof NoWebGl) return t("maps.view3d.noWebGl");
    if (error instanceof PictureLost) return t("maps.view3d.pictureLost");
    return plainError(String(error));
  };
  const reason = status.type === "failed" ? String(status.error) : "";
  return (
    <Modal onClose={onClose} className="map-3d-modal" ariaLabel={title}>
      <header className="map-preview-dialog-header">
        <h2 title={title}>{title}</h2>
        <p>{t("maps.view3d.controls")}</p>
      </header>

      {/* The keys are taken here, so the picture itself has to hold the focus. */}
      <div
        ref={stage}
        className="map-3d-stage"
        role="application"
        aria-label={t("maps.view3d.stageAria", { name: title })}
        tabIndex={0}
        hidden={status.type === "failed"}
      >
        {busy && (
          <p className="map-3d-loading">
            <Icon name="refresh" size={15} className="spin" />
            <span>{t(status.type === "loading" ? "maps.view3d.loading" : "maps.view3d.loadingDetails")}</span>
          </p>
        )}
      </div>
      {status.type === "failed" && (
        <StatusNotice tone="error" detail={reason}>
          {explain(status.error)}
        </StatusNotice>
      )}

      {status.type !== "failed" && (
        <footer className="map-3d-footer">
          <div className="map-3d-layers" role="group" aria-label={t("maps.view3d.layersAria")}>
            {LAYERS.map(([layer, label]) => (
              <label key={layer}>
                <input
                  type="checkbox"
                  checked={shown[layer]}
                  onChange={(event) => setShown({ ...shown, [layer]: event.target.checked })}
                />
                {t(label)}
              </label>
            ))}
          </div>
          <Button variant="ghost" onClick={() => renderer.current?.camera?.reset()}>
            <Icon name="refresh" size={15} />
            {t("maps.view3d.reset")}
          </Button>
        </footer>
      )}
      {substitute && <p className="map-3d-note muted">{t("maps.view3d.substitute")}</p>}
    </Modal>
  );
}
