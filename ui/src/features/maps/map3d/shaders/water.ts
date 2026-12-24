// The water's surface. Ported from FAForever/fa's `effects/water2.fx`, by way
// of ForgeMapToolkit's port of it. The screen's v grows upwards here and
// downwards in Direct3D, which is why one offset has another sign.

import { FOG_GLSL } from "./common";

export const WATER_VERTEX = /* glsl */ `
uniform float WaterElevation;
uniform float Time;
uniform vec3  ViewPosition;
uniform vec4  normalRepeatRate;
uniform vec2  normal1Movement;
uniform vec2  normal2Movement;
uniform vec2  normal3Movement;
uniform vec2  normal4Movement;

out vec2 mLayer0;
out vec2 mLayer1;
out vec2 mLayer2;
out vec2 mLayer3;
out vec3 mViewVec;
out vec4 mScreenPos;
uniform vec2 TerrainScale;           // 1 / the map's sides
uniform mat4 View;
uniform mat4 Projection;
layout(location = 0) in vec2 corner;
out vec2 mTexUV;
out float vDepth;

void main() {
  vec3 inPos = vec3(corner.x / TerrainScale.x, WaterElevation, corner.y / TerrainScale.y);
  vec4 seen = View * vec4(inPos, 1.0);
  vDepth = -seen.z;
  gl_Position = Projection * seen;
  mScreenPos = gl_Position;

  // calculate the texture coordinates for all 3 layers of water
  mLayer0 = (inPos.xz + (normal1Movement * Time)) * normalRepeatRate.x;
  mLayer1 = (inPos.xz + (normal2Movement * Time)) * normalRepeatRate.y;
  mLayer2 = (inPos.xz + (normal3Movement * Time)) * normalRepeatRate.z;
  mLayer3 = (inPos.xz + (normal4Movement * Time)) * normalRepeatRate.w;

  // calculate the view vector
  mViewVec = ViewPosition - inPos;
  mTexUV = inPos.xz * TerrainScale;
}
`;

/**
 * Before the surface is drawn, it marks in the frame's alpha where it will be:
 * everywhere it is nearer than the ground. (The game asks its water map first
 * and draws the shore as a mesh of its own; the depth says the same.)
 */
export const WATER_MASK_FRAGMENT = /* glsl */ `
out vec4 outColor;
void main() { outColor = vec4(0.0); }
`;

export const WATER_FRAGMENT = /* glsl */ `
${FOG_GLSL}
uniform samplerCube SkySampler;
uniform sampler2D NormalSampler0;
uniform sampler2D NormalSampler1;
uniform sampler2D NormalSampler2;
uniform sampler2D NormalSampler3;
uniform sampler2D RefractionSampler;

// r shadow, g depth, b shoreline, a foam reduction
uniform sampler2D UtilitySamplerC;
in vec2 mTexUV;

uniform vec3  waterColor;
uniform vec2  waterLerp;
uniform float refractionScale;
uniform float skyreflectionAmount;
uniform float waveCrestThreshold;
uniform vec3  waveCrestColor;
uniform float SunShininess;
uniform vec3  SunDirection;
uniform vec3  SunColor;

in vec2 mLayer0;
in vec2 mLayer1;
in vec2 mLayer2;
in vec2 mLayer3;
in vec3 mViewVec;
in vec4 mScreenPos;
in float vDepth;
out vec4 outColor;

const float PI = 3.14159265359;

float FresnelSchlick(float d, float F0) {
  return F0 + (1.0 - F0) * pow(1.0 - d, 5.0);
}

float NormalDistribution(vec3 n, vec3 h, float roughness) {
  float a2 = roughness * roughness;
  float nDotH = max(dot(n, h), 0.0);
  float nDotH2 = nDotH * nDotH;
  float num = a2;
  float denom = nDotH2 * (a2 - 1.0) + 1.0;
  denom = PI * denom * denom;
  return num / denom;
}

float GeometrySchlick(float nDotV, float roughness) {
  float r = (roughness + 1.0);
  float k = (r * r) / 8.0;
  float num = nDotV;
  float denom = nDotV * (1.0 - k) + k;
  return num / denom;
}

float GeometrySmith(vec3 n, float nDotV, vec3 l, float roughness) {
  float nDotL = max(dot(n, l), 0.0);
  float gs2 = GeometrySchlick(nDotV, roughness);
  float gs1 = GeometrySchlick(nDotL, roughness);
  return gs1 * gs2;
}

vec3 calculateSunReflection(vec3 R, vec3 v, vec3 n) {
  vec3 color;
  // Legacy fallback for the old behaviour, so we don't change all maps accidentally.
  // This check works because the default sun position is under the horizon.
  if (SunDirection.y < 0.0) {
    vec3 sunReflection = pow(clamp(dot(-R, SunDirection), 0.0, 1.0), SunShininess) * SunColor;
    color = sunReflection * FresnelSchlick(max(dot(n, v), 0.0), 0.06);
  } else {
    float roughness = 1.0 / SunShininess;
    float facingSpecular = 0.02;
    vec3 l = SunDirection;
    vec3 h = normalize(v + l);
    float nDotL = max(dot(n, l), 0.0);
    float nDotV = abs(dot(n, v)) + 0.001;
    vec3 F = vec3(FresnelSchlick(max(dot(h, v), 0.0), facingSpecular));
    float NDF = NormalDistribution(n, h, roughness);
    float G = GeometrySmith(n, nDotV, l, roughness);
    vec3 numerator = PI * NDF * G * F;
    // add 0.0001 to avoid division by zero
    float denominator = 4.0 * nDotV * nDotL + 0.0001;
    vec3 reflected = numerator / denominator;
    color = reflected * SunColor * nDotL;
  }
  return color;
}

void main() {
  // calculate the depth of water at this pixel
  vec4 waterTexture = texture(UtilitySamplerC, mTexUV);
  float waterDepth = waterTexture.g;

  vec3 viewVector = normalize(mViewVec);

  // get perspective correct coordinate for sampling from the other textures
  float OneOverW = 1.0 / mScreenPos.w;
  vec2 screenPos = mScreenPos.xy * OneOverW * 0.5 + 0.5;

  // get the unaltered sea floor
  vec4 backGroundPixels = texture(RefractionSampler, screenPos);
  // because the alpha value holds the unit parts above water and uses a small value
  // for the land cutout, we multiply by a large number and then saturate
  float mask = clamp(backGroundPixels.a * 255.0, 0.0, 1.0);

  // calculate the normal we will be using for the water surface
  vec4 W0 = texture(NormalSampler0, mLayer0);
  vec4 W1 = texture(NormalSampler1, mLayer1);
  vec4 W2 = texture(NormalSampler2, mLayer2);
  vec4 W3 = texture(NormalSampler3, mLayer3);

  vec4 sum = W0 + W1 + W2 + W3;
  float waveCrest = clamp(sum.a - waveCrestThreshold, 0.0, 1.0);

  // scale, bias and normalize
  vec3 N = 2.0 * sum.xyz - 4.0;
  N = normalize(N.xzy);

  vec3 R = reflect(-viewVector, N);

  // get the correct coordinate for sampling refraction and reflection
  // (D3D's screen v points down, GL's up: the v offset changes sign)
  vec2 refractionPos = screenPos;
  vec2 offset = sqrt(waterDepth) * refractionScale * N.xz * OneOverW;
  refractionPos += vec2(-offset.x, offset.y);

  // keep in mind the alpha channel holds the unit parts above water
  vec4 refractedPixels = texture(RefractionSampler, refractionPos);

  // we need to exclude the unit refraction above the water line
  refractedPixels.rgb = mix(refractedPixels, backGroundPixels, clamp(refractedPixels.a * 255.0, 0.0, 1.0)).rgb;
  // we want to lerp in the water color based on depth, but clamped
  float factor = clamp(waterDepth, waterLerp.x, waterLerp.y);
  refractedPixels.rgb = mix(refractedPixels.rgb, waterColor, factor);

  // no units, so nothing is in the unit reflection map
  vec4 unitReflections = vec4(0.0);

  vec4 skyReflection = texture(SkySampler, R);
  vec3 reflections = mix(skyReflection.rgb, unitReflections.rgb, clamp(unitReflections.a, 0.0, 1.0));

  // Schlick approximation for fresnel
  float NDotV = clamp(dot(viewVector, N), 0.0, 1.0);
  float fresnel = FresnelSchlick(NDotV, 0.08);

  // the default value of 1.5 is way to high, but we want to preserve manually set values in existing maps
  float skyAmount = skyreflectionAmount == 1.5 ? 1.0 : skyreflectionAmount;
  vec3 water = mix(refractedPixels.rgb, reflections, clamp(fresnel * skyAmount, 0.0, 1.0));

  // add in the sun reflection
  vec3 sunReflection = calculateSunReflection(R, viewVector, N);
  // the sun shouldn't be visible where a unit reflection is
  sunReflection *= (1.0 - clamp(unitReflections.a * 4.0, 0.0, 1.0));
  // we can control this value to have terrain cast a shadow on the water surface
  sunReflection *= waterTexture.r;
  water += sunReflection;

  // Lerp in the wave crests
  water = mix(water, waveCrestColor, (1.0 - waterTexture.a) * (1.0 - waterTexture.b) * waveCrest);

  // return the pixels masked out by the water mask (alpha test: NotEqual 0)
  float alpha = 1.0 - mask;
  if (alpha == 0.0) discard;
  outColor = vec4(fogged(water, vDepth), alpha);
}
`;
