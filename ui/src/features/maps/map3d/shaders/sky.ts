// The sky: a dome that goes from one colour at the horizon to another above,
// the planets on it, and four drifting layers of thin cloud. Ported from the
// game's `effects/sky.fx`. It is drawn first and without depth, so everything
// else covers it.

export const DOME_VERTEX = /* glsl */ `
uniform mat4 ViewProjection;
uniform float Time;
uniform vec4 Cirrus[4];             // frequency, then speed times direction
uniform vec2 CirrusDirection[4];
layout(location = 0) in vec3 position;
layout(location = 1) in float theta;
out float vElevation;
out float vTheta;
out vec4 vCirrus0;
out vec4 vCirrus1;
vec2 cirrusCoord(int layer) {
  vec2 d = CirrusDirection[layer];
  vec2 turned = vec2(position.x * d.x + position.z * d.y, position.x * d.y - position.z * d.x);
  return Cirrus[layer].xy * (turned - Time * Cirrus[layer].zw);
}
void main() {
  vElevation = position.y;
  vTheta = theta;
  vCirrus0 = vec4(cirrusCoord(0), cirrusCoord(1));
  vCirrus1 = vec4(cirrusCoord(2), cirrusCoord(3));
  gl_Position = ViewProjection * vec4(position, 1.0);
}
`;

export const ATMOSPHERE_FRAGMENT = /* glsl */ `
uniform sampler2D HorizonLookup;
uniform float HorizonBegin;
uniform float HorizonEnd;
uniform vec3 HorizonColor;
uniform vec3 SkyColor;
in float vElevation;
in float vTheta;
out vec4 outColor;
void main() {
  float th = clamp(vTheta, 0.0, 6.28318530718) / 6.28318530718;
  float tv = clamp((vElevation - HorizonBegin) / (HorizonEnd - HorizonBegin), 0.0, 1.0);
  float t = texture(HorizonLookup, vec2(th, 0.25)).a * texture(HorizonLookup, vec2(tv, 0.75)).a;
  outColor = vec4(mix(HorizonColor, SkyColor, 1.0 - t), 0.0);
}
`;

export const CIRRUS_FRAGMENT = /* glsl */ `
uniform sampler2D CirrusSampler;
uniform float CirrusMultiplier;
uniform vec3 CirrusColor;
in vec4 vCirrus0;
in vec4 vCirrus1;
out vec4 outColor;
void main() {
  outColor = vec4(CirrusColor, CirrusMultiplier
    * texture(CirrusSampler, vCirrus0.xy).r * texture(CirrusSampler, vCirrus0.zw).g
    * texture(CirrusSampler, vCirrus1.xy).b * texture(CirrusSampler, vCirrus1.zw).a);
}
`;

export const PLANET_VERTEX = /* glsl */ `
uniform mat4 ViewProjection;
uniform vec3 ViewRight;
uniform vec3 ViewUp;
layout(location = 0) in vec4 place;  // position and turn
layout(location = 1) in vec2 size;
layout(location = 2) in vec4 uvBox;
out vec2 vUv;
void main() {
  vec2 corner = vec2(gl_VertexID & 1, gl_VertexID >> 1) * 2.0 - 1.0;
  vUv = uvBox.xy + 0.5 * uvBox.zw * (corner + 1.0);
  vUv.y = 1.0 - vUv.y;
  corner *= size;
  float c = cos(place.w);
  float s = sin(place.w);
  vec2 r = vec2(corner.x * c - corner.y * s, corner.x * s + corner.y * c);
  gl_Position = ViewProjection * vec4(place.xyz + r.x * ViewRight + r.y * ViewUp, 1.0);
}
`;

export const PLANET_FRAGMENT = /* glsl */ `
uniform sampler2D PlanetSampler;
uniform float GlowMultiplier;
in vec2 vUv;
out vec4 outColor;
void main() {
  vec4 texel = texture(PlanetSampler, vUv);
#ifdef GLOW
  outColor = vec4(0.0, 0.0, 0.0, GlowMultiplier * texel.a);
#else
  outColor = texel;
#endif
}
`;
