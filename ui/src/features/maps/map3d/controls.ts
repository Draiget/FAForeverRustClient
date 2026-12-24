// Moving over the map with the mouse, the fingers or the keys.

import type { MapRenderer } from "./MapRenderer";

const WHEEL_STEP = 1.0015;
const KEY_ZOOM = 1.2;
const KEY_MOVE = 0.06;
const KEY_TURN = 0.05;

type Place = { x: number; y: number };

const middle = (places: Place[]): Place => ({
  x: places.reduce((sum, place) => sum + place.x, 0) / places.length,
  y: places.reduce((sum, place) => sum + place.y, 0) / places.length,
});

const apart = ([a, b]: Place[]): number => Math.max(1, Math.hypot(a.x - b.x, a.y - b.y));

/** Until the function it returns is called, `stage` steers what `map` shows. */
export function steer(stage: HTMLElement, map: MapRenderer): () => void {
  const held = new Map<number, Place>();
  let turning = false;

  /** Zoom with the ground under the pointer staying under it, as the game does. */
  const zoomAt = (factor: number, at: Place) => {
    const { camera } = map;
    if (!camera) return;
    const box = stage.getBoundingClientRect();
    const [x, y] = [(at.x - box.left) / box.width, (at.y - box.top) / box.height];
    const before = map.groundAt(x, y);
    camera.zoomBy(factor);
    const after = map.groundAt(x, y);
    if (before && after) camera.shift(before[0] - after[0], before[1] - after[1]);
  };

  const onDown = (event: PointerEvent) => {
    held.set(event.pointerId, { x: event.clientX, y: event.clientY });
    turning = event.button !== 0 || event.ctrlKey || event.shiftKey;
    stage.setPointerCapture(event.pointerId);
    stage.focus({ preventScroll: true });
    // The middle button would start the browser's own scrolling.
    if (event.button === 1) event.preventDefault();
  };

  const onMove = (event: PointerEvent) => {
    const { camera } = map;
    if (!held.has(event.pointerId) || !camera) return;
    const before = [...held.values()];
    held.set(event.pointerId, { x: event.clientX, y: event.clientY });
    const now = [...held.values()];
    const [from, to] = [middle(before), middle(now)];
    const [dx, dy] = [(to.x - from.x) / stage.clientWidth, (to.y - from.y) / stage.clientWidth];
    if (now.length === 1 && turning) {
      camera.turn(dx, dy);
      return;
    }
    camera.move(dx, dy);
    if (now.length === 2) zoomAt(apart(before) / apart(now), to);
  };

  const onUp = (event: PointerEvent) => {
    held.delete(event.pointerId);
  };

  const onWheel = (event: WheelEvent) => {
    event.preventDefault();
    const pixels = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? event.deltaY * 33 : event.deltaY;
    zoomAt(WHEEL_STEP ** pixels, { x: event.clientX, y: event.clientY });
  };

  const onKey = (event: KeyboardEvent) => {
    const { camera } = map;
    if (!camera || event.ctrlKey || event.altKey || event.metaKey) return;
    const step = event.shiftKey ? KEY_TURN : KEY_MOVE;
    const go = (x: number, y: number) => (event.shiftKey ? camera.turn(x * step, y * step) : camera.move(x * step, y * step));
    const actions: Record<string, () => void> = {
      ArrowLeft: () => go(1, 0),
      ArrowRight: () => go(-1, 0),
      ArrowUp: () => go(0, 1),
      ArrowDown: () => go(0, -1),
      "+": () => camera.zoomBy(1 / KEY_ZOOM),
      "=": () => camera.zoomBy(1 / KEY_ZOOM),
      "-": () => camera.zoomBy(KEY_ZOOM),
      Home: () => camera.reset(),
    };
    const action = actions[event.key];
    if (!action) return;
    event.preventDefault();
    action();
  };

  const onMenu = (event: Event) => event.preventDefault();

  stage.addEventListener("pointerdown", onDown);
  stage.addEventListener("pointermove", onMove);
  stage.addEventListener("pointerup", onUp);
  stage.addEventListener("pointercancel", onUp);
  stage.addEventListener("wheel", onWheel, { passive: false });
  stage.addEventListener("keydown", onKey);
  stage.addEventListener("contextmenu", onMenu);
  return () => {
    stage.removeEventListener("pointerdown", onDown);
    stage.removeEventListener("pointermove", onMove);
    stage.removeEventListener("pointerup", onUp);
    stage.removeEventListener("pointercancel", onUp);
    stage.removeEventListener("wheel", onWheel);
    stage.removeEventListener("keydown", onKey);
    stage.removeEventListener("contextmenu", onMenu);
  };
}
