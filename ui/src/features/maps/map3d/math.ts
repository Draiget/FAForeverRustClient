// The little linear algebra the 3D view needs. Matrices are column major, as
// WebGL takes them. The game's world has x to the east, y up and z to the
// south, which is a right-handed space, so nothing is mirrored anywhere.

export type Vec3 = [number, number, number];
export type Mat4 = Float32Array;

export const add = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
export const subtract = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const scaled = (a: Vec3, by: number): Vec3 => [a[0] * by, a[1] * by, a[2] * by];
export const dot = (a: Vec3, b: Vec3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const cross = (a: Vec3, b: Vec3): Vec3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
export const normalised = (a: Vec3): Vec3 => scaled(a, 1 / (Math.hypot(a[0], a[1], a[2]) || 1));
export const clamp = (value: number, low: number, high: number): number => Math.min(high, Math.max(low, value));

export function multiply(a: Mat4, b: Mat4): Mat4 {
  const out = new Float32Array(16);
  for (let column = 0; column < 4; column++) {
    for (let row = 0; row < 4; row++) {
      let sum = 0;
      for (let k = 0; k < 4; k++) sum += a[k * 4 + row] * b[column * 4 + k];
      out[column * 4 + row] = sum;
    }
  }
  return out;
}

/** World to view space for an eye whose axes are `right`, `up` and `-forward`. */
export function viewMatrix(eye: Vec3, right: Vec3, up: Vec3, forward: Vec3): Mat4 {
  return new Float32Array([
    right[0], up[0], -forward[0], 0,
    right[1], up[1], -forward[1], 0,
    right[2], up[2], -forward[2], 0,
    -dot(right, eye), -dot(up, eye), dot(forward, eye), 1,
  ]);
}

/** `slopeX` and `slopeY` are the tangents of half the angles of view. */
export function perspective(slopeX: number, slopeY: number, near: number, far: number): Mat4 {
  return new Float32Array([
    1 / slopeX, 0, 0, 0,
    0, 1 / slopeY, 0, 0,
    0, 0, (far + near) / (near - far), -1,
    0, 0, (2 * far * near) / (near - far), 0,
  ]);
}

export function orthographic(
  left: number, right: number, bottom: number, top: number, near: number, far: number,
): Mat4 {
  return new Float32Array([
    2 / (right - left), 0, 0, 0,
    0, 2 / (top - bottom), 0, 0,
    0, 0, 2 / (near - far), 0,
    (left + right) / (left - right), (bottom + top) / (bottom - top), (near + far) / (near - far), 1,
  ]);
}

/** a·x + b·y + c·z + d, positive on the inside. */
export type Plane = [number, number, number, number];

/** The six sides of what a view-projection shows. */
export function frustumPlanes(m: Mat4): Plane[] {
  const row = (i: number) => [m[i], m[4 + i], m[8 + i], m[12 + i]];
  const w = row(3);
  const planes: Plane[] = [];
  for (let axis = 0; axis < 3; axis++) {
    const r = row(axis);
    for (const sign of [1, -1]) {
      const p = w.map((value, i) => value + sign * r[i]);
      const length = Math.hypot(p[0], p[1], p[2]) || 1;
      planes.push([p[0] / length, p[1] / length, p[2] / length, p[3] / length]);
    }
  }
  return planes;
}

export function boxVisible(planes: Plane[], min: Vec3, max: Vec3): boolean {
  return planes.every(([a, b, c, d]) =>
    a * (a > 0 ? max[0] : min[0]) + b * (b > 0 ? max[1] : min[1]) + c * (c > 0 ? max[2] : min[2]) + d >= 0);
}

/**
 * The corners of what a box and a view have in common: the faces of the view,
 * cut by the sides of the box, and the faces of the box, cut by the view.
 */
export function commonCorners(viewCorners: Vec3[], planes: Plane[], min: Vec3, max: Vec3): Vec3[] {
  const boxPlanes: Plane[] = [
    [1, 0, 0, -min[0]], [-1, 0, 0, max[0]],
    [0, 1, 0, -min[1]], [0, -1, 0, max[1]],
    [0, 0, 1, -min[2]], [0, 0, -1, max[2]],
  ];
  const boxCorners: Vec3[] = [0, 1, 2, 3, 4, 5, 6, 7].map((i) => [
    i & 1 ? max[0] : min[0],
    i & 2 ? max[1] : min[1],
    i & 4 ? max[2] : min[2],
  ]);
  return [
    ...FACES.flatMap((face) => clipPolygon(face.map((i) => viewCorners[i]), boxPlanes)),
    ...FACES.flatMap((face) => clipPolygon(face.map((i) => boxCorners[i]), planes)),
  ];
}

/** Corner i of a box or a view has bit 0 for right, 1 for top, 2 for far. */
const FACES = [[0, 1, 3, 2], [4, 5, 7, 6], [0, 1, 5, 4], [2, 3, 7, 6], [0, 2, 6, 4], [1, 3, 7, 5]];

function clipPolygon(polygon: Vec3[], planes: Plane[]): Vec3[] {
  let points = polygon;
  for (const [a, b, c, d] of planes) {
    const side = (p: Vec3) => a * p[0] + b * p[1] + c * p[2] + d;
    const kept: Vec3[] = [];
    points.forEach((point, i) => {
      const next = points[(i + 1) % points.length];
      const [here, there] = [side(point), side(next)];
      if (here >= 0) kept.push(point);
      if (here >= 0 !== there >= 0) kept.push(add(point, scaled(subtract(next, point), here / (here - there))));
    });
    points = kept;
  }
  return points;
}
