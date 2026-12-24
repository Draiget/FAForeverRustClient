// The game's camera: a point on the ground it looks at, and how much of the
// world fits across the screen there, which the game calls the zoom. The fog,
// the levels of detail and the fading of decals are all measured in it.

import { add, clamp, cross, frustumPlanes, multiply, perspective, scaled, viewMatrix, type Mat4, type Plane, type Vec3 } from "./math";

const NEAR_ZOOM = 5;
const NEAR_VIEW_DEGREES = 65;
const FAR_VIEW_DEGREES = 60;
const LOWEST_PITCH = 0.05;
/** The share of the way to the ground's height gone in one frame. */
const SETTLING = 0.2;
const STEEPEST_PITCH = Math.PI / 2 - 0.001;

export interface CameraState {
  target: Vec3;
  zoom: number;
  /** Radians: 0 looks north. */
  heading: number;
  /** Radians below the horizon. */
  pitch: number;
}

/** What one frame is drawn with. */
export interface CameraView {
  eye: Vec3;
  right: Vec3;
  up: Vec3;
  forward: Vec3;
  zoom: number;
  distance: number;
  view: Mat4;
  projection: Mat4;
  viewProjection: Mat4;
  planes: Plane[];
  slopeX: number;
  slopeY: number;
  near: number;
}

export class OrbitCamera {
  readonly state: CameraState;

  constructor(private readonly width: number, private readonly height: number, private readonly ground: number) {
    this.state = this.start();
  }

  private start(): CameraState {
    const { width, height, ground } = this;
    return { target: [width / 2, ground, height / 2], zoom: Math.max(width, height) * 1.15, heading: 0, pitch: 0.9 };
  }

  /** Back to the whole map, seen from the south. */
  reset() {
    Object.assign(this.state, this.start());
  }

  get maxZoom(): number {
    return Math.max(this.width, this.height) * 2;
  }

  /** Turn around the point looked at, by a share of the screen. */
  turn(dx: number, dy: number) {
    this.state.heading += dx * Math.PI;
    this.state.pitch = clamp(this.state.pitch + dy * Math.PI, LOWEST_PITCH, STEEPEST_PITCH);
  }

  /** Move over the ground, by a share of the screen's width. */
  move(dx: number, dy: number) {
    const { heading, zoom, target } = this.state;
    const [sin, cos] = [Math.sin(heading), Math.cos(heading)];
    target[0] = clamp(target[0] + (-dx * cos + dy * sin) * zoom, 0, this.width);
    target[2] = clamp(target[2] + (-dx * sin - dy * cos) * zoom, 0, this.height);
  }

  /** Move over the ground, in ogrids. */
  shift(x: number, z: number) {
    const { target } = this.state;
    target[0] = clamp(target[0] + x, 0, this.width);
    target[2] = clamp(target[2] + z, 0, this.height);
  }

  /** The point looked at sinks and climbs with the ground it is moved over. */
  settle(ground: number) {
    const { target } = this.state;
    const away = ground - target[1];
    target[1] = Math.abs(away) < 0.01 ? ground : target[1] + away * SETTLING;
  }

  /** Raised until the eye is out of the ground `heightAt` describes. */
  clear(heightAt: (x: number, z: number) => number) {
    const { state } = this;
    for (let tries = 0; tries < 60; tries++) {
      const { eye, distance } = this.view(1);
      if (eye[1] > heightAt(eye[0], eye[2]) + Math.min(1, distance * 0.05)) return;
      if (state.pitch >= STEEPEST_PITCH) return;
      state.pitch = Math.min(STEEPEST_PITCH, state.pitch + 0.02);
    }
  }

  /** Nearer below 1, farther above it. */
  zoomBy(factor: number) {
    this.state.zoom = clamp(this.state.zoom * factor, NEAR_ZOOM, this.maxZoom);
  }

  view(aspect: number): CameraView {
    const { target, zoom, heading, pitch } = this.state;
    const share = Math.log(zoom / NEAR_ZOOM) / Math.log(this.maxZoom / NEAR_ZOOM);
    const angle = ((NEAR_VIEW_DEGREES + (FAR_VIEW_DEGREES - NEAR_VIEW_DEGREES) * clamp(share, 0, 1)) * Math.PI) / 180;
    const slopeX = Math.tan(angle / 2);
    const slopeY = slopeX / aspect;
    const distance = zoom / 2 / slopeX;
    const right: Vec3 = [Math.cos(heading), 0, Math.sin(heading)];
    const forward: Vec3 = [Math.sin(heading) * Math.cos(pitch), -Math.sin(pitch), -Math.cos(heading) * Math.cos(pitch)];
    const up = cross(right, forward);
    const eye = add(target, scaled(forward, -distance));
    const near = Math.max(distance * 0.01, 0.01);
    const view = viewMatrix(eye, right, up, forward);
    const projection = perspective(slopeX, slopeY, near, distance + 17000);
    const viewProjection = multiply(projection, view);
    return { eye, right, up, forward, zoom, distance, view, projection, viewProjection, planes: frustumPlanes(viewProjection), slopeX, slopeY, near };
  }
}

/** How much of the world fits across the screen where `point` is. */
export function widthAt(camera: CameraView, x: number, y: number, z: number): number {
  const { eye, forward, slopeX } = camera;
  return 2 * slopeX * ((x - eye[0]) * forward[0] + (y - eye[1]) * forward[1] + (z - eye[2]) * forward[2]);
}
