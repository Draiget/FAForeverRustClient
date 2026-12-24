// The props' shaders, one per way of drawing the game's blueprints can name.
//
// Ported from FAForever/fa's `effects/mesh.fx`, by way of ForgeMapToolkit's
// port of it: NormalMapped, VertexNormal and Clutter for trees and rocks, and
// the four factions' unit shaders for the wrecks and buildings on some maps.

import { FOG_GLSL } from "./common";

const MESH_PLACE = /* glsl */ `
layout(location = 0) in vec3 position;
layout(location = 4) in vec2 uv0;
layout(location = 6) in vec4 row0;   // world x = dot(row0, position), and so on
layout(location = 7) in vec4 row1;
layout(location = 8) in vec4 row2;
layout(location = 9) in float fade;
uniform mat4 View;
uniform mat4 Projection;
uniform float Time;                  // in game ticks
vec3 placed() {
#ifdef BLOATING
  vec3 direction = normalize(position);
  vec3 swollen = position + 2.0 * length(direction.xz) * sin(0.1 * Time + length(vec2(row0.w, row2.w))) * direction;
#else
  vec3 swollen = position;
#endif
  vec4 local = vec4(swollen, 1.0);
  vec3 world = vec3(dot(row0, local), dot(row1, local), dot(row2, local));
#ifdef SWAY
  // SWAY is how much it moves per unit of height, SWAY_SPEED how fast
  const vec3 windDirection = vec3(0.707, 0.0, 0.707);
  float s = sin(SWAY_SPEED * Time - dot(windDirection, vec3(row0.w, row1.w, row2.w)));
  world += SWAY * position.y * s * s * windDirection;
#endif
  return world;
}
`;

export const MESH_VERTEX = /* glsl */ `
${MESH_PLACE}
layout(location = 1) in vec3 normal;
layout(location = 2) in vec3 tangent;
layout(location = 3) in vec3 binormal;
layout(location = 5) in vec2 uv1;
uniform vec3 cameraPos;
uniform float surfaceElevation;
out vec3 vNormal;
out vec3 vTangent;
out vec3 vBinormal;
out vec4 vTexcoord0;
out vec3 vViewDirection;
out float vDepth;
out vec3 vPosition;
out float vFade;
out float vViewDepth;
vec3 turned(vec3 v) { return vec3(dot(row0.xyz, v), dot(row1.xyz, v), dot(row2.xyz, v)); }
void main() {
  vPosition = placed();
  vDepth = vPosition.y - surfaceElevation;
  vViewDirection = normalize(cameraPos - vPosition);
  vTexcoord0 = vec4(uv0, uv1);
  vNormal = turned(normal);
#ifdef VERTEX_NORMAL
  vNormal = normalize(vNormal);
#endif
  vTangent = turned(tangent);
  vBinormal = turned(binormal);
  vFade = fade;
  vec4 seen = View * vec4(vPosition, 1.0);
  vViewDepth = -seen.z;
  gl_Position = Projection * seen;
}
`;

/** Into the shadow map: solid, but for the holes of its colour texture. */
export const MESH_SHADOW_VERTEX = /* glsl */ `
${MESH_PLACE}
out vec2 vUv;
void main() {
  vUv = uv0;
  gl_Position = Projection * (View * vec4(placed(), 1.0));
}
`;

export const MESH_SHADOW_FRAGMENT = /* glsl */ `
uniform sampler2D albedoSampler;
in vec2 vUv;
out vec4 outColor;
void main() {
#ifdef CLIP
  if (texture(albedoSampler, vUv).a < 0.5) discard;
#endif
  outColor = vec4(0.0, 0.0, 0.0, 1.0);
}
`;

export const MESH_FRAGMENT = /* glsl */ `
${FOG_GLSL}
uniform sampler2D ShadowDepth;
uniform mat4 ShadowMatrix;
uniform bool ShadowsEnabled;
uniform sampler2D albedoSampler;
uniform sampler2D normalsSampler;
uniform sampler2D specularSampler;
uniform samplerCube environmentSampler;
uniform sampler2D WaterRampSampler;
uniform sampler2D anisotropicSampler;   // FAF: the BRDF response, not the old insect ramp
uniform float envLodBias;               // log2(cube size / 512): texCUBEgrad's LOD for this cube
uniform vec3  sunDirection;
uniform vec3  sunDiffuse;
uniform vec3  sunAmbient;
uniform vec3  shadowFill;
uniform float lightMultiplier;
uniform float surfaceElevation;
uniform float abyssElevation;
uniform float alphaRef;
uniform vec3  teamColor;

in vec3 vNormal;
in vec3 vTangent;
in vec3 vBinormal;
in vec4 vTexcoord0;
in vec3 vViewDirection;
in float vDepth;
in vec3 vPosition;
in float vFade;                        // 1, or less for one too far away
in float vViewDepth;
out vec4 outColor;
// mesh.fx ComputeShadow, with five reads of the shadow map
float sunShadow() {
  if (!ShadowsEnabled) return 1.0;
  vec3 at = (ShadowMatrix * vec4(vPosition, 1.0)).xyz * 0.5 + 0.5;
  // behind the far end of the map there is nothing it could be in the shadow of
  if (any(lessThan(at.xy, vec2(0.0))) || any(greaterThan(at, vec3(1.0)))) return 1.0;
  float t = 1.0 / float(textureSize(ShadowDepth, 0).x);
  vec2 taps[5] = vec2[5](vec2(-0.5 * t, 0.0), vec2(0.0, -0.5 * t), vec2(-t, 0.0), vec2(t, 0.0), vec2(0.0, t));
  float lit = 0.0;
  for (int i = 0; i < 5; i++) lit += step(at.z - 0.001, texture(ShadowDepth, at.xy + taps[i]).r + 0.005);
  return lit / 5.0;
}

const vec3 NormalMappedPhongCoeff = vec3(0.6, 0.80, 0.90);
const float glowMultiplier = 2.000;
const float glowMinimum = 0.010;

bool MapUsesAdvancedWater() { return lightMultiplier > 2.1; }

vec3 ComputeLight(float dotLightNormal, float attenuation) {
  vec3 light = sunDiffuse * clamp(dotLightNormal, 0.0, 1.0) * attenuation + sunAmbient;
  return lightMultiplier * light + (1.0 - light) * shadowFill;
}

vec3 ComputeNormal(vec2 uv) {
  vec3 normal = 2.0 * texture(normalsSampler, uv).gaa - 1.0;
  normal.z = sqrt(max(1.0 - normal.x * normal.x - normal.y * normal.y, 0.0));
  // mul(normal, float3x3(binormal, tangent, normal)): rows times the vector
  return normalize(normal.x * vBinormal + normal.y * vTangent + normal.z * vNormal);
}

vec3 ApplyWaterColor(float depth, vec3 viewDirection, vec3 color, vec3 emission) {
  if (surfaceElevation > 0.0) {
    if (MapUsesAdvancedWater()) {
      float scaledDepth = clamp(-depth / (surfaceElevation - abyssElevation), 0.0, 1.0);
      vec3 up = vec3(0.0, 1.0, 0.0);
      float oneOverCosV = 1.0 / max(dot(up, normalize(viewDirection)), 0.0001);
      float inAttenuation = exp(-scaledDepth * 2.0);
      float outAttenuation = exp(-scaledDepth * oneOverCosV);
      float waterAbsorption = 1.0 - inAttenuation * outAttenuation;
      color *= inAttenuation;
      color += emission;
      color *= outAttenuation;
      vec4 waterColor = texture(WaterRampSampler, vec2(waterAbsorption, 0.5));
      color = mix(color, waterColor.rgb, waterAbsorption);
    } else {
      color += emission;
      vec4 waterColor = texture(WaterRampSampler, vec2(-depth / (surfaceElevation - abyssElevation), 0.5));
      color = mix(color, waterColor.rgb, waterColor.w);
    }
  } else {
    color += emission;
  }
  return color;
}

#if defined(UNIT_UEF) || defined(UNIT_AEON) || defined(UNIT_AEON_CZAR) || defined(UNIT_INSECT) || defined(UNIT_SERAPHIM)
#define UNIT_PBR 1
const float PI = 3.14159265359;

float mapRange(float value, float min1, float max1, float min2, float max2) {
  float perc = (value - min1) / (max1 - min1);
  return perc * (max2 - min2) + min2;
}
float logisticFn(float x, float x0, float k, float L, float m) {
  return L / (1.0 + pow(2.71828, -k * (m * x - x0)));
}
vec3 FresnelSchlick(float hDotN, vec3 F0) {
  return F0 + (1.0 - F0) * pow(1.0 - hDotN, 5.0);
}
vec3 FresnelSchlickRoughness(float cosTheta, vec3 F0, float roughness) {
  return F0 + (max(vec3(1.0 - roughness), F0) - F0) * pow(clamp(1.0 - cosTheta, 0.0, 1.0), 5.0);
}
float NormalDistribution(vec3 n, vec3 h, float roughness) {
  float a2 = roughness * roughness;
  float nDotH = max(dot(n, h), 0.0);
  float denom = nDotH * nDotH * (a2 - 1.0) + 1.0;
  return a2 / (PI * denom * denom);
}
float GeometrySchlick(float nDotV, float roughness) {
  float r = roughness + 1.0;
  float k = (r * r) / 8.0;
  return nDotV / (nDotV * (1.0 - k) + k);
}
float GeometrySmith(vec3 n, float nDotV, vec3 l, float roughness) {
  return GeometrySchlick(max(dot(n, l), 0.0), roughness) * GeometrySchlick(nDotV, roughness);
}
// texCUBEgrad(.., float3(scale/256, 0, 0), ..) with scale = exp2(lod)
vec3 envAt(vec3 dir, float lod) {
  return textureLod(environmentSampler, dir, max(lod + envLodBias, 0.0)).rgb;
}

vec3 PBR(vec3 albedo, float metallic, float roughness, vec3 n, float facingSpecular, float ao) {
  vec3 v = normalize(vViewDirection);
  vec3 reflection = reflect(-v, n);
  vec3 env_reflection = envAt(reflection, roughness * 10.0);
  vec3 env_irradiance = envAt(n, 5.0);
  vec2 envBRDFlookuptexture = texture(anisotropicSampler, vec2(dot(n, v), 1.0 - roughness)).rg;
  envBRDFlookuptexture.g *= 0.5;

  if (vDepth < 0.0) facingSpecular = facingSpecular * 0.05;
  vec3 F0 = mix(vec3(facingSpecular), albedo, metallic);
  vec3 l = sunDirection;
  vec3 h = normalize(v + l);
  float nDotL = max(dot(n, l), 0.0);
  float nDotV = abs(dot(n, v)) + 0.001;

  float shadow = sunShadow();
  vec3 sunLight = sunDiffuse * lightMultiplier * shadow;

  vec3 F = FresnelSchlick(max(dot(h, v), 0.0), F0);
  float NDF = NormalDistribution(n, h, roughness);
  float G = GeometrySmith(n, nDotV, l, roughness);
  vec3 numerator = PI * NDF * G * F;
  float denominator = 4.0 * nDotV * nDotL + 0.0001;
  vec3 reflected = numerator / denominator;
  vec3 kD = (vec3(1.0) - F) * (1.0 - metallic);
  vec3 refracted = kD * albedo;
  vec3 irradiance = sunLight * nDotL;
  vec3 color = (refracted + reflected) * irradiance;

  vec3 kS = FresnelSchlickRoughness(nDotV, F0, roughness);
  kD = (vec3(1.0) - kS) * (1.0 - metallic);
  vec3 shadowColor = (1.0 - (sunDiffuse * shadow * nDotL + sunAmbient)) * shadowFill;
  vec3 ambient = sunAmbient * lightMultiplier + shadowColor;
  float shadowCorrection = clamp((ambient.r + ambient.g + ambient.b) / 3.0, 0.0, 1.0);
  shadowCorrection = mix(shadowCorrection, 1.0, shadow * nDotL);
  env_irradiance *= shadowCorrection;
  env_reflection *= shadowCorrection;
  env_irradiance += ambient * 0.5;
  env_reflection += ambient * 0.15;
  vec3 diffuse = env_irradiance * albedo;
  vec3 specular = env_reflection * (kS * envBRDFlookuptexture.r + envBRDFlookuptexture.g);
  color += (kD * diffuse + specular) * ao;
  return color;
}
#endif

void main() {
  vec4 albedo = texture(albedoSampler, vTexcoord0.xy);
  float alpha;
  vec3 color;
#if defined(NORMAL_MAPPED)
  vec3 normal = ComputeNormal(vTexcoord0.zw);
  float dotLightNormal = dot(sunDirection, normal);
  vec4 specular = texture(specularSampler, vTexcoord0.xy);
  vec3 environment = texture(environmentSampler, reflect(-vViewDirection, normal)).rgb;
  // albedo.rgb * vertex.color.rgb: white for props
  float phongAmount = clamp(dot(reflect(sunDirection, normal), -vViewDirection), 0.0, 1.0);
  vec3 phongAdditive = NormalMappedPhongCoeff * pow(phongAmount, 2.0) * specular.g;
  vec3 phongMultiplicative = vec3(2.0 * environment * specular.r);
  vec3 light = ComputeLight(dotLightNormal, sunShadow());
  float emissive = glowMultiplier * specular.b;
  color = albedo.rgb * (emissive + light + phongMultiplicative) + phongAdditive;
  color = ApplyWaterColor(vDepth, vViewDirection, color, vec3(0.0));
#ifdef GLOW
  alpha = specular.b + glowMinimum;
#else
  alpha = albedo.a * vFade;
#endif
#elif defined(TERRAIN_LIKE)
  vec3 normal = ComputeNormal(vTexcoord0.zw);
  vec3 light = ComputeLight(dot(sunDirection, normal), sunShadow());
  color = ApplyWaterColor(vDepth, vViewDirection, light * albedo.rgb, vec3(0.0));
  alpha = glowMinimum;
#elif defined(UNIT_PBR)
  vec3 normal = ComputeNormal(vTexcoord0.zw);
  vec4 specular = texture(specularSampler, vTexcoord0.xy);
  // teamColorFactor = 1: a finished unit
#if defined(UNIT_UEF)
  // PBR_UEF
  vec3 alb = albedo.rgb;
  float ao = 0.5 + logisticFn(length(alb) / sqrt(3.0), 0.1, 40.0, 0.5, 2.0);
  float teamcolor = min(pow(specular.a * 1.1, 0.6), 1.0);
  float metallic = max(1.0 - teamcolor * 2.2, 0.0);
  alb = mix(alb, alb * 1.9, metallic);
  alb = mix(alb, teamColor * 0.6, teamcolor);
  float planeCockpitMask = clamp((specular.r - 0.65) * 3.0, 0.0, 1.0);
  alb += planeCockpitMask;
  float roughness = specular.g * 0.6 + 0.35 + clamp(pow(specular.a * 3.7, 0.6), 0.0, 1.0) * 0.3;
  roughness += planeCockpitMask - specular.b * 3.0;
  roughness = clamp(1.0 - roughness, 0.0, 1.0);
  color = PBR(alb, metallic, roughness, normal, 0.04, ao);
  float emission = specular.b * 0.8;
  color = ApplyWaterColor(vDepth, vViewDirection, color, emission * alb);
#elif defined(UNIT_AEON) || defined(UNIT_AEON_CZAR)
#if defined(UNIT_AEON)
  // PBR_Aeon
  vec3 alb = albedo.rgb;
  float fullTeamColor = clamp(specular.a * 2.5, 0.0, 1.0);
  float metallic = specular.r < 0.4
    ? clamp(mapRange(specular.r, 0.2267, 0.3643, 0.0, 1.0), 0.0, 1.0)
    : min(max(mapRange(specular.r, 0.4129, 0.5384, 1.0, 0.0), 0.3), 1.0);
  metallic = clamp(metallic - fullTeamColor, 0.0, 1.0);
  float specG = specular.g < 0.45
    ? 0.022 * (exp(6.0 * specular.g) - 1.0) + 0.023 + specular.a * 0.2
    : 0.762 * specular.g - 0.014;
  float teamcolorBorder = clamp(mapRange(specular.a, 0.54, 0.6, 0.0, 1.0), 0.0, 1.0);
  float darkAreas = clamp(clamp(mapRange(specular.r, 0.3, 0.44, 1.0, 0.0), 0.0, 1.0) - length(alb), 0.0, 1.0);
  float roughness = mix(specG, 0.03, teamcolorBorder);
  roughness = clamp(roughness + darkAreas, 0.0, 1.0);
  alb *= (specular.r + 0.3) * 1.25;
  alb = pow(alb, vec3(1.0 - metallic * 0.95));
  alb = mix(alb, teamColor * specular.a * 0.4, fullTeamColor);
  float specularAmount = mix(0.08, 0.0, darkAreas);
  specularAmount = mix(specularAmount, 0.04, fullTeamColor);
  color = PBR(alb, metallic, roughness, normal, specularAmount, 1.0);
  vec3 emission = vec3(specular.b) + specular.a * teamColor * 0.5;
  color = ApplyWaterColor(vDepth, vViewDirection, color, emission);
#else
  // PBR_AeonCZARPS, without the secondary texture's scrolling glow
  vec3 alb = albedo.rgb;
  float metallic = clamp((specular.r - 0.02) * 4.0 - specular.a * 5.0, 0.0, 1.0);
  alb *= 1.0 + metallic;
  float x = alb.r;
  alb = (pow(x, 3.0) - 3.0 * pow(x, 2.0) + 3.0 * x) * alb;
  alb = mix(alb, teamColor * 0.8, specular.a);
  float specG = specular.g < 0.45
    ? 0.022 * (exp(6.0 * specular.g) - 1.0) + 0.023 + specular.a * 0.2
    : 0.762 * specular.g - 0.014;
  float teamcolorBorder = clamp(mapRange(specular.a, 0.54, 0.6, 0.0, 1.0), 0.0, 1.0);
  float darkAreas = specular.r < 0.18 ? clamp(0.7 - pow(specular.r, 0.6), 0.0, 1.0) : 0.0;
  float roughness = max(mix(specG, 0.03, teamcolorBorder), darkAreas);
  float specularAmount = mix(0.08, 0.0, darkAreas);
  specularAmount = mix(specularAmount, 0.04, clamp(specular.a * 3.0, 0.0, 1.0));
  color = PBR(alb, metallic, roughness, normal, specularAmount, 1.0);
  vec3 emission = (specular.b + pow(specular.a, 2.0) * 0.13) * alb;
  color = ApplyWaterColor(vDepth, vViewDirection, color, emission);
#endif
#elif defined(UNIT_INSECT)
  // PBR_Cybran
  vec3 alb = albedo.rgb;
  float metallic = clamp(specular.r + clamp(specular.g - 0.1, 0.0, 1.0) * 0.87 - specular.a * 2.2, 0.0, 1.0);
  float roughness = mix(0.8 * (1.0 - specular.g), mix(0.5, 0.25, specular.g), metallic);
  alb += specular.r * 0.1;
  alb = min(mix(alb, alb * 2.3, pow(metallic, 2.5)), vec3(0.9));
  alb = mix(alb, teamColor, specular.a);
  color = PBR(alb, metallic, roughness, normal, 0.04, 1.0);
  float emission = pow(max(specular.b - 0.04, 0.0), 0.5);
  color = ApplyWaterColor(vDepth, vViewDirection, color, emission * alb);
#else
  // PBR_Seraphim: the team mask is the ALBEDO's alpha, not SpecTeam's
  float NdotV = clamp(dot(normalize(vViewDirection), normal), 0.0, 1.0);
  NdotV = 2.0 * pow(NdotV, 6.0) - 2.0 * NdotV + 1.5;
  vec3 team = NdotV * teamColor;
  vec3 whiteness = clamp(albedo.rgb - vec3(0.4), 0.0, 1.0);
  vec3 alb = (albedo.bbg + vec3(0.4, 0.43, 0.47)) * 0.8;
  alb = mix(alb, team, albedo.a);
  float roughness = clamp((1.0 - pow(specular.g, 0.5) + 0.3) * 0.7, 0.0, 1.0);
  color = PBR(alb, 1.0, roughness, normal, 0.04, 1.0);
  color = mix(color, team * 0.5, albedo.a - 0.2);
  vec3 emission = vec3(clamp(specular.b - 0.1, 0.0, 1.0)) + team * albedo.a + whiteness * 1.5;
  float mask = clamp(clamp(specular.b * 2.0, 0.0, 1.0) - albedo.a, 0.0, 1.0);
  color = mix(color, vec3(specular.b * 2.0), mask);
  // emission * albedo: float3 * float4 in HLSL keeps the .rgb
  color = ApplyWaterColor(vDepth, vViewDirection, color, emission * alb);
#endif
  alpha = specular.b + glowMinimum;
#elif defined(VERTEX_NORMAL)
  float dotLightNormal = dot(sunDirection, vNormal);
  vec3 light = ComputeLight(dotLightNormal, sunShadow());
  alpha = albedo.a * vFade;
  color = albedo.rgb * light;
  color = ApplyWaterColor(vDepth, vViewDirection, color, vec3(0.0));
#else
  // ClutterPS
  vec3 normal = ComputeNormal(vTexcoord0.zw);
  float dotLightNormal = dot(sunDirection, normal);
  vec3 light = ComputeLight(dotLightNormal, 1.0);
  alpha = albedo.a * vFade;
  color = albedo.rgb * light;
#endif
  // the technique's alpha test: AlphaFunc Greater, AlphaRef
  if (!(alpha * 255.0 > alphaRef)) discard;
  outColor = vec4(fogged(color, vViewDepth), alpha);
}
`;

export interface MeshTechnique {
  defines: string[];
  /** Drawn where the colour's alpha, of 255, is above this. */
  alphaRef: number;
  /** Mixed with what is behind it. */
  blend: boolean;
  /** Its alpha is how much it glows. */
  glows: boolean;
  /** Drawn after the water. */
  late: boolean;
  shadow: "solid" | "clip" | "none";
}

/** What `ShaderDictionary` of the engine calls the first game's techniques. */
const RENAMED: Record<string, string> = {
  tmeshnonormals: "vertexnormal",
  tmeshalpha: "normalmappedalpha",
  tmeshglow: "normalmappedglow",
  tmeshterrain: "normalmappedterrain",
  simple: "unit",
  team: "unit",
};

const cut = (alphaRef: number, defines: string[]): MeshTechnique =>
  ({ defines, alphaRef, blend: false, glows: false, late: false, shadow: "clip" });
const solid = (define: string): MeshTechnique =>
  ({ defines: [define], alphaRef: -1, blend: false, glows: true, late: false, shadow: "solid" });
const clutter = (defines: string[]): MeshTechnique =>
  ({ ...cut(0x70, ["CLUTTER", ...defines]), late: true, shadow: "none" });

const TECHNIQUES: Record<string, MeshTechnique> = {
  normalmappedalpha: cut(0x80, ["NORMAL_MAPPED"]),
  normalmappedalphanoshadow: { ...cut(0x80, ["NORMAL_MAPPED"]), late: true, shadow: "none" },
  undulatingnormalmappedalpha: cut(0x80, ["NORMAL_MAPPED", "SWAY 0.003", "SWAY_SPEED 0.05"]),
  bloatingnormalmappedalpha: { ...cut(0x80, ["NORMAL_MAPPED", "BLOATING"]), late: true },
  normalmappedglow: { ...solid("NORMAL_MAPPED"), defines: ["NORMAL_MAPPED", "GLOW"] },
  normalmappedterrain: solid("TERRAIN_LIKE"),
  vertexnormal: { ...cut(0x23, ["VERTEX_NORMAL"]), blend: true },
  clutter: clutter([]),
  underwaterclutter: { ...clutter([]), late: false },
  undulatingclutter: clutter(["SWAY 0.1", "SWAY_SPEED 0.0625"]),
  underwaterundulatingclutter: { ...clutter(["SWAY 0.1", "SWAY_SPEED 0.0625"]), late: false },
  unit: solid("UNIT_UEF"),
  aeon: solid("UNIT_AEON"),
  aeonczar: solid("UNIT_AEON_CZAR"),
  insect: solid("UNIT_INSECT"),
  seraphim: solid("UNIT_SERAPHIM"),
};

/** `null` for what the game draws nothing of on a map: shields and markers. */
export function meshTechniqueFor(shader: string): MeshTechnique | null {
  const name = shader.toLowerCase();
  return TECHNIQUES[RENAMED[name] ?? name] ?? null;
}
