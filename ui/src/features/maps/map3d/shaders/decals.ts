// The pictures laid on the ground, one fragment shader per kind of decal.
// Ported from FAForever/fa's `effects/terrain.fx` (DecalsPS and what follows
// it). A decal is drawn as the ground itself once more, over the squares it
// touches, with its own texture coordinates.

import { FOG_GLSL, GROUND_GLSL } from "./common";

/** What the engine calls the kinds of decal; the number is in the map file. */
export const DECAL_PASSES = {
  /** 1, TDecals */
  albedo: "color=decalAlbedo(); ",
  /** 9, TDecalsXP */
  albedoXP: "color=decalAlbedoXP();",
  /** 8, TDecalGlowMask */
  glowMask: "color=decalGlowMask();",
  /** 6, TDecalsGlow */
  glow: "color=decalGlow();",
  /** 4, TDecalsWaterAlbedo */
  waterAlbedo: "color=decalWaterAlbedo();",
} as const;

const DECAL_INPUTS = /* glsl */ `
uniform sampler2D DecalAlbedoSampler;
uniform sampler2D DecalSpecSampler;
uniform sampler2D DecalMaskSampler;
in vec2 vDecal;
flat in vec3 vDecalLook;            // alpha, then the cosine and sine of its turn

// The textures end where the decal does: what lies outside is only drawn
// because the squares of the ground are larger than it.
void cutToDecal() {
  if (any(lessThan(vDecal, vec2(0.0))) || any(greaterThan(vDecal, vec2(1.0)))) discard;
}
`;

export const decalColour = (pass: keyof typeof DECAL_PASSES): string => /* glsl */ `
${GROUND_GLSL}${FOG_GLSL}${DECAL_INPUTS}
out vec4 outColor;

bool ShaderUsesPbrRendering() { return AlbedoTile[9].x < 1.0; }

vec4 decalAlbedo() {
  vec4 albedo = texture(DecalAlbedoSampler, vDecal);
  vec4 spec = texture(DecalSpecSampler, vDecal);
  float mask = texture(DecalMaskSampler, vDecal).x;
  vec3 normal = screenNormal();
  float waterDepth = texture(UtilitySamplerC, vFa.xz * TerrainScale).g;
  vec3 color;
  if (ShaderUsesPbrRendering()) {
    color = PBR(albedo.rgb, normal, 0.9 * (1.0 - spec.r), waterDepth);
    color = ApplyWaterColor(-viewDir(), vFa.y, waterDepth, color);
  } else {
    color = CalculateLighting(normal, vFa.xzy, albedo.rgb, spec.r, waterDepth, true).rgb;
  }
  return vec4(fogged(color, vDepth), albedo.w * mask * vDecalLook.x);
}

vec4 decalAlbedoXP() {
  vec4 albedo = texture(DecalAlbedoSampler, vDecal);
  float specularAmount = texture(DecalSpecSampler, vDecal).a;
  float mask = texture(DecalMaskSampler, vDecal).a;
  vec3 normal = screenNormal();
  vec3 r = reflect(viewDir(), normal);
  vec3 specular = pow(saturate(dot(r, SunDirection)), 80.0) * specularAmount * SpecularColor.a * SpecularColor.rgb;
  vec3 light = SunColor * saturate(dot(SunDirection, normal)) * sunShadow() + SunAmbience;
  light = LightingMultiplier * light + ShadowFillColor * (1.0 - light);
  vec3 color = light * (albedo.rgb + specular);
  float waterDepth = texture(UtilitySamplerC, vFa.xz * TerrainScale).g;
  vec4 water = texture(WaterRampSampler, vec2(waterDepth, 0.5));
  color = mix(color, water.rgb, water.a);
  return vec4(fogged(color, vDepth), vDecalLook.x * albedo.a * mask);
}

vec4 decalGlowMask() {
  vec4 albedo = texture(DecalAlbedoSampler, vDecal);
  float mask = texture(DecalMaskSampler, vDecal).x;
  if (saturate(albedo.w * mask * vDecalLook.x) < 0.90) discard;
  float waterDepth = texture(UtilitySamplerC, vFa.xz * TerrainScale).g;
  float spec = texture(DecalSpecSampler, vDecal).r;
  vec3 color = CalculateLighting(screenNormal(), vFa.xzy, albedo.rgb, spec, waterDepth, false).rgb;
  return vec4(fogged(color, vDepth), 0.01);
}

vec4 decalGlow() {
  float glow = texture(DecalAlbedoSampler, vDecal).a;
  return vec4(glow * texture(DecalMaskSampler, vDecal).x * 0.25 * vDecalLook.x);
}

vec4 decalWaterAlbedo() {
  vec4 albedo = texture(DecalAlbedoSampler, vDecal);
  float mask = texture(DecalMaskSampler, vDecal).x;
  return vec4(fogged(LightingMultiplier * albedo.rgb, vDepth), albedo.w * mask * vDecalLook.x);
}

void main() {
  vec4 color;
  cutToDecal();
  ${DECAL_PASSES[pass].trim()}
  outColor = color;
}
`;

/** 2 and 7: a normal of its own in the buffer the ground's are in. */
export const DECAL_NORMALS = /* glsl */ `
${DECAL_INPUTS}
out vec4 outColor;
void main() {
  cutToDecal();
  vec4 raw = texture(DecalAlbedoSampler, vDecal);
  vec3 normal;
  normal.xz = raw.ag * 2.0 - 1.0;
  normal.y = sqrt(max(1.0 - dot(normal.xz, normal.xz), 0.0));
  // mul(TangentMatrix, normal), a turn around the vertical
  float c = vDecalLook.y;
  float s = vDecalLook.z;
  normal = normalize(vec3(c * normal.x - s * normal.z, normal.y, s * normal.x + c * normal.z));
  outColor = vec4(normal.xz * 0.5 + 0.5, 0.0, raw.r * texture(DecalMaskSampler, vDecal).w * vDecalLook.x);
}
`;
