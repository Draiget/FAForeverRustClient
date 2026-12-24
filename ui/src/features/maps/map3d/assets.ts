// The map's textures on the graphics card, by their game path. They arrive in
// batches while the map is already on the screen; until one is there, `get`
// answers `null` and what needs it is left out.

import { parseDds } from "./dds";
import { uploadDds, type Gl, type Texture } from "./gl";
import { unpack, type MapSource } from "./scene";

const FILES_PER_CALL = 24;

const keyOf = (path: string) => path.replace(/\\/g, "/").toLowerCase();

export class Assets {
  private readonly textures = new Map<string, Texture>();
  private readonly meshes = new Map<string, Uint8Array>();
  private readonly asked = new Set<string>();

  constructor(private readonly gl: Gl, private readonly source: MapSource) {}

  /**
   * Fetch what is not here yet. `clamped` textures end at their edge instead
   * of repeating. `stopped` says that nobody waits for them any more.
   */
  async load(paths: string[], clamped: boolean, stopped: () => boolean, arrived?: () => void): Promise<void> {
    const wanted = [...new Set(paths.filter((path) => path !== "").map(keyOf))].filter((path) => !this.asked.has(path));
    for (let at = 0; at < wanted.length && !stopped(); at += FILES_PER_CALL) {
      const batch = wanted.slice(at, at + FILES_PER_CALL);
      const files = unpack(await this.source.assets(batch), batch.length);
      if (stopped()) return;
      batch.forEach((path, i) => {
        this.asked.add(path);
        const bytes = files[i];
        if (!bytes) return;
        if (path.endsWith(".scm")) {
          this.meshes.set(path, bytes);
          return;
        }
        const image = parseDds(bytes);
        if (image) this.textures.set(path, uploadDds(this.gl, image, clamped ? "clamp" : "repeat"));
      });
      arrived?.();
    }
  }

  texture(path: string | undefined): Texture | null {
    return path ? this.textures.get(keyOf(path)) ?? null : null;
  }

  /** The bytes of a mesh, once: whoever asks keeps what it makes of them. */
  takeMesh(path: string): Uint8Array | null {
    const bytes = this.meshes.get(keyOf(path)) ?? null;
    this.meshes.delete(keyOf(path));
    return bytes;
  }
}
