// What the shell hands over for one map, unpacked: `map_scene` as it is, and
// the two binary answers (`map_scene_data`, `map_scene_assets`), which are a
// list of lengths followed by the blocks themselves.

import type { MapScene as RawScene, MapSky as RawSky } from "../../../ipc/bindings";

/** The shell never sends a number that is not finite, which its type cannot say. */
type Finite<T> = T extends null ? never : T extends object ? { [K in keyof T]: Finite<T[K]> } : T;

export type MapSky = Finite<RawSky>;
export type MapScene = Finite<Omit<RawScene, "sky">> & { sky: MapSky | null };
export type MapDecal = MapScene["decals"][number];
export type PropModel = MapScene["props"][number];
export type PropLod = PropModel["lods"][number];

export interface SceneData {
  /** Sixteen words for each prop, see `PROP_WORDS`. */
  props: DataView;
  propCount: number;
  /** `(width + 1) * (height + 1)`, row by row. */
  heights: Uint16Array;
  /** DDS files. */
  maskLow: Uint8Array;
  maskHigh: Uint8Array;
  foam: Uint8Array;
  flatness: Uint8Array;
}

/** The number of its model, its place, its three axes and its scale. */
export const PROP_WORDS = 16;

/** Where the 3D view gets a map from: the shell, or a test. */
export interface MapSource {
  scene: () => Promise<RawScene>;
  data: () => Promise<ArrayBuffer>;
  assets: (paths: string[]) => Promise<ArrayBuffer>;
}

const MISSING = 0xffffffff;

/** The blocks of an answer that begins with `count` lengths. */
export function unpack(answer: ArrayBuffer, count: number): (Uint8Array | null)[] {
  const view = new DataView(answer);
  let at = count * 4;
  return Array.from({ length: count }, (_, i) => {
    const length = view.getUint32(i * 4, true);
    if (length === MISSING) return null;
    const block = new Uint8Array(answer, at, length);
    at += Math.ceil(length / 4) * 4;
    return block;
  });
}

export function unpackSceneData(answer: ArrayBuffer): SceneData {
  const [props, heights, maskLow, maskHigh, foam, flatness] =
    unpack(answer, 6).map((block) => block ?? new Uint8Array());
  return {
    props: new DataView(props.buffer, props.byteOffset, props.byteLength),
    propCount: props.byteLength / (PROP_WORDS * 4),
    heights: new Uint16Array(heights.buffer, heights.byteOffset, heights.byteLength / 2),
    maskLow, maskHigh, foam, flatness,
  };
}
