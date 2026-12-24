// How the ground gets onto the screen: a square of 16 by 16 quads, drawn once
// for each part of the map in view, whose corners take their height from a
// texture. Every pass over the ground uses this shader, so that all of them
// put a point at exactly the same depth.

export const GROUND_VERTEX = /* glsl */ `
uniform usampler2D Heights;
uniform float HeightScale;
uniform mat4 View;
uniform mat4 Projection;
uniform float Step;                 // ogrids per quad
layout(location = 0) in vec2 corner;
layout(location = 1) in vec2 origin;
#ifdef DECAL
layout(location = 2) in vec4 rowU;  // decal u = dot(rowU, position)
layout(location = 3) in vec4 rowV;
layout(location = 4) in vec3 look;
out vec2 vDecal;
flat out vec3 vDecalLook;
#endif
#ifdef ON_WATER
uniform float WaterElevation;
#endif
out vec3 vFa;
out float vDepth;
invariant gl_Position;

void main() {
  ivec2 last = textureSize(Heights, 0) - 1;
  ivec2 at = min(ivec2(origin + corner * Step), last);
  vec3 position = vec3(float(at.x), float(texelFetch(Heights, at, 0).r) * HeightScale, float(at.y));
#ifdef ON_WATER
  if (position.y < WaterElevation) position.y = WaterElevation + 0.01;
#endif
  vFa = position;
#ifdef DECAL
  vDecal = vec2(dot(rowU, vec4(position, 1.0)), dot(rowV, vec4(position, 1.0)));
  vDecalLook = look;
#endif
  vec4 seen = View * vec4(position, 1.0);
  vDepth = -seen.z;
#ifndef SHADOW
  seen.xyz *= 1.0005;               // terrain.fx calculateHomogenousCoordinate
#endif
  gl_Position = Projection * seen;
}
`;

/** One triangle over the whole target. */
export const SCREEN_VERTEX = /* glsl */ `
out vec2 vUv;
void main() {
  vUv = vec2(gl_VertexID & 1, gl_VertexID >> 1) * 2.0;
  gl_Position = vec4(vUv * 2.0 - 1.0, 0.0, 1.0);
}
`;

/** CWldTerrainRes: the ground's own normals, one per ogrid. */
export const HEIGHT_NORMALS = /* glsl */ `
uniform usampler2D Heights;
uniform float HeightScale;
out vec4 outColor;
float h(ivec2 at) { return float(texelFetch(Heights, at, 0).r) * HeightScale; }
void main() {
  ivec2 at = ivec2(gl_FragCoord.xy);
  float a = h(at);
  float b = h(at + ivec2(1, 0));
  float c = h(at + ivec2(0, 1));
  float d = h(at + ivec2(1, 1));
  vec3 normal = normalize(vec3((a + c - b - d) * 0.5, 1.0, (a + b - c - d) * 0.5));
  outColor = vec4(min(floor((normal.xz + 1.0) * 128.0), 255.0) / 255.0, 0.0, 1.0);
}
`;

/**
 * The engine's water map, one point for two ogrids: how calm the water is, how
 * deep, whether it is a shore, and how much foam.
 */
export const WATER_MAP = /* glsl */ `
uniform usampler2D Heights;
uniform sampler2D Foam;
uniform sampler2D Flatness;
uniform float HeightScale;
uniform float WaterElevation;
uniform float AbyssElevation;
uniform bool HasWater;
out vec4 outColor;
float h(ivec2 at) { return float(texelFetch(Heights, at, 0).r) * HeightScale; }
void main() {
  ivec2 at = ivec2(gl_FragCoord.xy);
  vec4 corners = vec4(h(at * 2), h(at * 2 + ivec2(2, 0)), h(at * 2 + ivec2(0, 2)), h(at * 2 + 2));
  bool below = HasWater && any(lessThan(corners, vec4(WaterElevation)));
  bool above = !HasWater || any(greaterThan(corners, vec4(WaterElevation)));
  float depth = below ? clamp((WaterElevation - corners.x) / (WaterElevation - AbyssElevation), 0.0, 1.0) : 0.0;
  outColor = vec4(texelFetch(Flatness, at, 0).r, floor(depth * 255.0) / 255.0, above ? 1.0 : 0.0, texelFetch(Foam, at, 0).r);
}
`;

/** The edge of the map, where the ground is cut off. */
export const SKIRT_VERTEX = /* glsl */ `
uniform mat4 View;
uniform mat4 Projection;
layout(location = 0) in vec3 position;
out float vDepth;
void main() {
  vec4 seen = View * vec4(position, 1.0);
  vDepth = -seen.z;
  seen.xyz *= 1.0005;
  gl_Position = Projection * seen;
}
`;
