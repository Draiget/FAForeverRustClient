// The sun's shadow map. It covers what the camera sees nearby, as the engine
// fits it, and holds two things: the depth, which the props compare theirs
// with, and in green whether the ground is in the sun, blurred, which is what
// the ground reads. So the ground throws shadows on props but not on itself.

import type { CameraView } from "./camera";
import { colourTarget, emptyTexture, Program, type Gl, type Target } from "./gl";
import { add, commonCorners, cross, dot, frustumPlanes, multiply, normalised, orthographic, scaled, viewMatrix, type Mat4, type Plane, type Vec3 } from "./math";
import { SCREEN_VERTEX } from "./shaders/ground";
import { BLUR_SHADOW } from "./shaders/post";

const SIZE = 2048;
/** `ren_ShadowLOD`: from farther away the game draws no shadows. */
const FARTHEST = 250;
/** `ren_ShadowCoeff`: how much of the view they cover, in camera distances. */
const REACH = 3;

export interface LightView {
  view: Mat4;
  projection: Mat4;
  matrix: Mat4;
  planes: Plane[];
}

export class ShadowMap {
  readonly depth: WebGLTexture;
  private readonly frame: WebGLFramebuffer;
  private readonly sunlit: Target;
  private readonly half: Target;
  private readonly across: Program;
  private readonly down: Program;

  constructor(private readonly gl: Gl) {
    this.sunlit = colourTarget(gl, SIZE, SIZE, false);
    this.half = colourTarget(gl, SIZE, SIZE, false);
    this.depth = emptyTexture(gl, gl.DEPTH_COMPONENT24, SIZE, SIZE, gl.NEAREST);
    this.frame = this.sunlit.frame;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.frame);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, this.depth, 0);
    this.across = new Program(gl, "shadow-blur", SCREEN_VERTEX, BLUR_SHADOW);
    this.down = new Program(gl, "shadow-blur", SCREEN_VERTEX, BLUR_SHADOW, ["DOWN"]);
  }

  /** Blurred, for the ground. */
  get ground(): WebGLTexture {
    return this.sunlit.colour;
  }

  begin() {
    const { gl } = this;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.frame);
    gl.viewport(0, 0, SIZE, SIZE);
    gl.clearColor(1, 1, 1, 1);
    gl.clearDepth(1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
  }

  finish() {
    const { gl } = this;
    gl.disable(gl.DEPTH_TEST);
    gl.depthMask(false);
    const passes: [Program, Target, Target][] = [[this.across, this.sunlit, this.half], [this.down, this.half, this.sunlit]];
    for (const [program, from, to] of passes) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, to.frame);
      program.use({ Frame: from.colour });
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }
    gl.depthMask(true);
    gl.enable(gl.DEPTH_TEST);
  }
}

/** What the sun looks at, or `null` where the game would draw no shadows. */
export function lightView(camera: CameraView, sun: Vec3, min: Vec3, max: Vec3): LightView | null {
  if (camera.distance > FARTHEST) return null;
  const { eye, right, up, forward, slopeX, slopeY, near } = camera;
  const far = REACH * camera.distance;
  const corner = (i: number): Vec3 => {
    const depth = i & 4 ? far : near;
    const [x, y] = [i & 1 ? slopeX : -slopeX, i & 2 ? slopeY : -slopeY];
    return add(add(add(eye, scaled(forward, depth)), scaled(right, x * depth)), scaled(up, y * depth));
  };
  const cut: Plane[] = [...camera.planes.slice(0, 5), [-forward[0], -forward[1], -forward[2], dot(forward, eye) + far]];
  const points = commonCorners([0, 1, 2, 3, 4, 5, 6, 7].map(corner), cut, min, max);
  if (points.length === 0) return null;
  const direction = normalised(sun);
  const towards = scaled(direction, -1);
  const lightUp: Vec3 = Math.abs(direction[2]) > 0.99 ? [0, 1, 0] : [0, 0, -1];
  const lightRight = normalised(cross(towards, lightUp));
  const lightTop = cross(lightRight, towards);
  const view = viewMatrix([0, 0, 0], lightRight, lightTop, towards);
  const range = (axis: Vec3) => {
    const along = points.map((point) => dot(point, axis));
    return [Math.min(...along), Math.max(...along)];
  };
  const [left, rightEnd] = range(lightRight);
  const [bottom, top] = range(lightTop);
  const [first, last] = range(towards);
  const projection = orthographic(left, rightEnd, bottom, top, first - 25, last);
  const matrix = multiply(projection, view);
  return { view, projection, matrix, planes: frustumPlanes(matrix) };
}
