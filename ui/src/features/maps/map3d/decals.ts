// The map's decals. Each is drawn as the squares of ground it touches, so what
// goes to the graphics card is one entry per decal and square. Decals next to
// each other in the map's order that share their textures go out together; the
// order itself matters, since later ones cover earlier ones.

import type { Assets } from "./assets";
import { widthAt, type CameraView } from "./camera";
import type { Gl, Program } from "./gl";
import { SQUARE, type Ground } from "./ground";
import { boxVisible, clamp, type Vec3 } from "./math";
import type { MapDecal, MapScene } from "./scene";
import type { DECAL_PASSES } from "./shaders/decals";

export type DecalPass = keyof typeof DECAL_PASSES | "normals";

const PASS_OF_KIND: Record<number, DecalPass | undefined> = {
  1: "albedo", 2: "normals", 4: "waterAlbedo", 6: "glow", 7: "normals", 8: "glowMask", 9: "albedoXP",
};

export const DECAL_MASK = "/textures/engine/decalMask.dds";

/** The square's origin, u, v, then the alpha and the turn. */
const FLOATS = 2 + 4 + 4 + 3;

interface PlacedDecal {
  pass: DecalPass;
  textures: string[];
  position: Vec3;
  /** u and v as `dot(row, position)`. */
  u: number[];
  v: number[];
  turn: [number, number];
  /** Its extent over the ground: least and greatest x and z. */
  bounds: [number, number, number, number];
  far: number;
  near: number;
}

interface Batch {
  textures: string[];
  first: number;
  count: number;
}

export class Decals {
  private readonly placed: PlacedDecal[];
  private readonly vertices: WebGLVertexArrayObject;
  private readonly instances: WebGLBuffer;
  private batches = new Map<DecalPass, Batch[]>();
  private room = new Float32Array(FLOATS * 4096);

  constructor(private readonly gl: Gl, scene: MapScene, private readonly ground: Ground) {
    this.placed = scene.decals.flatMap(place);
    this.instances = gl.createBuffer();
    this.vertices = gl.createVertexArray();
    gl.bindVertexArray(this.vertices);
    ground.fillSquare();
    for (let location = 1; location <= 4; location++) {
      gl.enableVertexAttribArray(location);
      gl.vertexAttribDivisor(location, 1);
    }
    gl.bindVertexArray(null);
  }

  static texturePaths(scene: MapScene): string[] {
    return scene.decals.filter((decal) => PASS_OF_KIND[decal.kind]).flatMap((decal) => decal.textures);
  }

  /** Decide what `draw` draws. */
  look(camera: CameraView) {
    const { gl, ground } = this;
    const { step } = ground;
    const { across, down, low, high } = ground.extentsAt(step);
    const span = SQUARE * step;
    this.batches = new Map();
    let count = 0;
    for (const decal of this.placed) {
      const alpha = strength(decal, camera);
      const [x0, x1, z0, z1] = decal.bounds;
      if (alpha < 1 / 255 || !boxVisible(camera.planes, [x0, ground.low, z0], [x1, ground.high, z1])) continue;
      const first = count;
      const [left, right] = [Math.max(0, Math.floor(x0 / span)), Math.min(across - 1, Math.floor(x1 / span))];
      const [top, bottom] = [Math.max(0, Math.floor(z0 / span)), Math.min(down - 1, Math.floor(z1 / span))];
      for (let row = top; row <= bottom; row++) {
        for (let column = left; column <= right; column++) {
          const square = row * across + column;
          const min: Vec3 = [column * span, low[square], row * span];
          const max: Vec3 = [min[0] + span, high[square], min[2] + span];
          if (!meets(decal.u, min, max) || !meets(decal.v, min, max) || !boxVisible(camera.planes, min, max)) continue;
          if ((count + 1) * FLOATS > this.room.length) {
            const larger = new Float32Array(this.room.length * 2);
            larger.set(this.room);
            this.room = larger;
          }
          const at = count++ * FLOATS;
          this.room[at] = min[0];
          this.room[at + 1] = min[2];
          this.room.set(decal.u, at + 2);
          this.room.set(decal.v, at + 6);
          this.room[at + 10] = alpha;
          this.room[at + 11] = decal.turn[0];
          this.room[at + 12] = decal.turn[1];
        }
      }
      if (count === first) continue;
      const batches = this.batches.get(decal.pass) ?? [];
      this.batches.set(decal.pass, batches);
      const last = batches[batches.length - 1];
      if (last && last.first + last.count === first && last.textures.every((path, i) => path === decal.textures[i])) {
        last.count += count - first;
      } else {
        batches.push({ textures: decal.textures, first, count: count - first });
      }
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, this.instances);
    gl.bufferData(gl.ARRAY_BUFFER, this.room.subarray(0, count * FLOATS), gl.DYNAMIC_DRAW);
  }

  has(pass: DecalPass): boolean {
    return this.batches.has(pass);
  }

  /** With the program in use. A decal whose picture is missing is left out. */
  draw(pass: DecalPass, program: Program, assets: Assets, nothing: WebGLTexture) {
    const { gl, ground } = this;
    const batches = this.batches.get(pass);
    const mask = assets.texture(DECAL_MASK);
    if (!batches || !mask) return;
    program.set({ Heights: ground.heights, Step: ground.step, DecalMaskSampler: mask.texture });
    gl.bindVertexArray(this.vertices);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.instances);
    for (const { textures, first, count } of batches) {
      const picture = assets.texture(textures[0]);
      if (!picture) continue;
      program.set({
        DecalAlbedoSampler: picture.texture,
        DecalSpecSampler: assets.texture(textures[1])?.texture ?? nothing,
      });
      let offset = first * FLOATS * 4;
      [2, 4, 4, 3].forEach((size, i) => {
        gl.vertexAttribPointer(i + 1, size, gl.FLOAT, false, FLOATS * 4, offset);
        offset += size * 4;
      });
      gl.drawElementsInstanced(gl.TRIANGLES, SQUARE * SQUARE * 6, gl.UNSIGNED_SHORT, 0, count);
    }
    gl.bindVertexArray(null);
  }
}

/** Whether 0 to 1 of a texture coordinate reaches into a box. */
function meets(row: number[], min: Vec3, max: Vec3): boolean {
  let [low, high] = [row[3], row[3]];
  for (let axis = 0; axis < 3; axis++) {
    const [a, b] = [row[axis] * min[axis], row[axis] * max[axis]];
    low += Math.min(a, b);
    high += Math.max(a, b);
  }
  return high >= 0 && low <= 1;
}

/** It fades out over the second half of its reach, and in below its nearest. */
function strength(decal: PlacedDecal, camera: CameraView): number {
  const distance = widthAt(camera, ...decal.position);
  const share = (limit: number) => (clamp(distance, limit * 0.5, limit) - limit * 0.5) / (limit * 0.5);
  if (decal.near > 0) return share(decal.near);
  return decal.far > 0 ? 1 - share(decal.far) : 0;
}

function place(decal: MapDecal): PlacedDecal[] {
  const pass = PASS_OF_KIND[decal.kind];
  const [sx, sy, sz] = decal.scale;
  if (!pass || sx === 0 || sy === 0 || sz === 0) return [];
  const [ax, ay, az] = decal.rotation;
  const [cx, nx, cy, ny, cz, nz] = [Math.cos(ax), Math.sin(ax), Math.cos(ay), Math.sin(ay), Math.cos(az), Math.sin(az)];
  const rotation = product(product(
    [[cy, 0, -ny], [0, 1, 0], [ny, 0, cy]],
    [[1, 0, 0], [0, cx, nx], [0, -nx, cx]]),
    [[cz, nz, 0], [-nz, cz, 0], [0, 0, 1]]);
  const [x, y, z] = decal.position;
  const row = (column: number, scale: number) => {
    const part = rotation.map((r) => r[column] / scale);
    return [...part, -(part[0] * x + part[1] * y + part[2] * z)];
  };
  const [ex, ez] = [[sx * cy, sx * ny], [-sz * ny, sz * cy]];
  const xs = [0, ex[0], ez[0], ex[0] + ez[0]].map((d) => x + d);
  const zs = [0, ex[1], ez[1], ex[1] + ez[1]].map((d) => z + d);
  return [{
    pass,
    textures: decal.textures.map((path) => path.toLowerCase()),
    position: decal.position,
    u: row(0, sx),
    v: row(2, sz),
    turn: [cy, ny],
    bounds: [Math.min(...xs), Math.max(...xs), Math.min(...zs), Math.max(...zs)],
    far: decal.cutOff,
    near: decal.nearCutOff,
  }];
}

const product = (a: number[][], b: number[][]) =>
  a.map((row) => [0, 1, 2].map((column) => row.reduce((sum, value, k) => sum + value * b[k][column], 0)));
