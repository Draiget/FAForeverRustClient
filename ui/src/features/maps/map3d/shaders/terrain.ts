// The ground's own shaders, one family per way a map can have its layers
// mixed. Each has the normals in the plane of the ground, drawn first into a
// buffer the decals add theirs to, and the lit colour that reads them back.
//
// Ported from FAForever/fa's `effects/terrain.fx`; the Terrain4xx family is
// from pull request 7344 there, which the newest maps are made for. What a
// technique is called on the map decides which family draws it.

import { FOG_GLSL, GROUND_GLSL } from "./common";

const BLENDING = /* glsl */ `
// Terrain200 and its relatives
vec4 splatLerp(vec4 t1, vec4 t2, float t2height, float opacity, float blurriness) {
  t2height = mix(t2height, 0.5, blurriness);
  t2height = (1.0 + SpecularColor.g) * t2height - 0.5 * SpecularColor.g;
  float factor = 0.0;
  if (opacity > 0.0) {
    factor = (opacity >= 1.0) ? 1.0 : saturate((t2height + opacity - 1.0 + 0.5 * blurriness) / blurriness);
  }
  return mix(t1, t2, factor);
}

vec3 splatBlendNormal(vec3 n1, vec3 n2, float t2height, float opacity, float blurriness) {
  t2height = mix(t2height, 0.5, blurriness);
  t2height = (1.0 + SpecularColor.g) * t2height - 0.5 * SpecularColor.g;
  float factor = 0.0;
  if (opacity > 0.0) {
    factor = (opacity >= 1.0) ? 1.0 : saturate((t2height + opacity - 1.0 + 0.5 * blurriness) / blurriness);
  }
  float factormodified = pow(factor, 0.6);
  return normalize(vec3((n1.xy * (1.0 - factormodified) + n2.xy * factormodified), n1.z));
}

vec4 atlas2D(vec2 uv, vec2 offset) {
  vec2 uv_ddx = dFdx(uv) / 8.0;
  vec2 uv_ddy = dFdy(uv) / 8.0;
  uv.x = fract(uv.x) / 4.0 + offset.x + 0.125;
  uv.y = fract(uv.y) / 4.0 + offset.y + 0.125;
  return textureGrad(AlbedoUpper, uv, uv_ddx, uv_ddy);
}

vec4 sampleAlbedo(int layer, vec2 position, vec2 scale, vec2 offset, bool firstBatch) {
  vec4 albedo = ALB(layer, position * scale);
  if (firstBatch) albedo.a = atlas2D(position * scale, offset).x;
  else            albedo.a = atlas2D(position * scale, offset).z;
  return albedo;
}

float sampleHeight(vec2 position, vec2 nearScale, vec2 farScale, vec2 offset, bool firstBatch) {
  float heightNear, heightFar;
  if (firstBatch) {
    heightNear = atlas2D(position * nearScale, offset).y;
    heightFar  = atlas2D(position * farScale, offset).y;
  } else {
    heightNear = atlas2D(position * nearScale, offset).w;
    heightFar  = atlas2D(position * farScale, offset).w;
  }
  return (heightNear + heightFar) / 2.0;
}

vec3 blendMacrotexture(vec2 position, int macrotextureblend, vec3 albedo) {
  if (macrotextureblend == 1) {
    vec4 macrotexture = ALB(LOWER, position.xy * AlbedoTile[0]);
    albedo = mix(albedo, macrotexture.rgb, macrotexture.a);
  } else if (macrotextureblend == 2) {
    vec4 macrotexture = ALB(LOWER, position.xy * AlbedoTile[0]);
    albedo = mix(albedo, 2.0 * macrotexture.rgb * albedo, macrotexture.a);
  }
  return albedo;
}

vec3 blendMacrotexture4(vec2 position, int macrotextureblend, vec3 albedo, float uncovered) {
  vec4 macrotexture = ALB(LOWER, position.xy * AlbedoTile[0]);
  float opacity = macrotexture.a * (1.0 - uncovered);
  if (macrotextureblend == 1) albedo = mix(albedo, macrotexture.rgb, opacity);
  else if (macrotextureblend == 2) albedo = mix(albedo, 2.0 * macrotexture.rgb * albedo, opacity);
  return albedo;
}

// triplanar (2xxT, 4xxT)
struct TriplanarSelection { vec4 sideUV; vec2 weights; float topSecond; };

TriplanarSelection selectTriplanarProjections(vec3 position) {
  vec2 terrainNormal = texture(NormalInfo, position.xy, 2.0).ag * 2.0 - 1.0;
  vec2 side = abs(terrainNormal);
  float up = sqrt(saturate(1.0 - dot(terrainNormal, terrainNormal)));
  float sideMax = max(side.x, side.y);
  float sideMin = min(side.x, side.y);
  float minorTop = step(up, sideMin);
  float minorYZ = step(side.x, side.y);
  TriplanarSelection selection;
  selection.sideUV.xy = mix(position.yz, position.xz, minorYZ);
  selection.sideUV.zw = mix(position.xz, position.yz, minorYZ);
  selection.weights = max(vec2(sideMax, mix(up, sideMin, minorTop)) - 0.5773, 0.0);
  selection.weights = selection.weights / (selection.weights.x + selection.weights.y);
  selection.topSecond = 1.0 - minorTop;
  return selection;
}

vec2 secondTriplanarUV(TriplanarSelection selection, vec2 topUV) {
  return mix(selection.sideUV.zw, topUV, selection.topSecond);
}

// strata 2 and 3 projected from the sides (1xxB, 2xxB)
vec2 biplanarWeights(vec2 position) {
  vec2 weights = pow(abs(texture(NormalInfo, position).ag * 2.0 - 1.0), vec2(3.0));
  return weights / (weights.x + weights.y);
}
vec3 biplanarNormal(int layer, vec3 position, vec2 scale, vec2 weights) {
  return normalize(NRM(layer, position.yz * scale).rgb * 2.0 - 1.0) * weights.x
       + normalize(NRM(layer, position.xz * scale).rgb * 2.0 - 1.0) * weights.y;
}
vec4 biplanarAlbedo(int layer, vec3 position, vec2 scale, vec2 offset, bool firstBatch, vec2 weights) {
  return sampleAlbedo(layer, position.yz, scale, offset, firstBatch) * weights.x
       + sampleAlbedo(layer, position.xz, scale, offset, firstBatch) * weights.y;
}
float biplanarHeight(vec3 position, vec2 weights, vec2 nearScale, vec2 farScale, vec2 offset, bool firstBatch) {
  return sampleHeight(position.yz, nearScale, farScale, offset, firstBatch) * weights.x
       + sampleHeight(position.xz, nearScale, farScale, offset, firstBatch) * weights.y;
}
`;

// TTerrain
const TTERRAIN = /* glsl */ `
vec3 normalsPS() {
  vec2 p = vFa.xz * TerrainScale;
  vec4 mask = saturate(texture(UtilitySamplerA, p));
  vec4 lowerNormal    = normalize(NRM(0, p * NormalTile[0]) * 2.0 - 1.0);
  vec4 stratum0Normal = normalize(NRM(1, p * NormalTile[1]) * 2.0 - 1.0);
  vec4 stratum1Normal = normalize(NRM(2, p * NormalTile[2]) * 2.0 - 1.0);
  vec4 stratum2Normal = normalize(NRM(3, p * NormalTile[3]) * 2.0 - 1.0);
  vec4 stratum3Normal = normalize(NRM(4, p * NormalTile[4]) * 2.0 - 1.0);
  vec4 normal = lowerNormal;
  normal = mix(normal, stratum0Normal, mask.x);
  normal = mix(normal, stratum1Normal, mask.y);
  normal = mix(normal, stratum2Normal, mask.z);
  normal = mix(normal, stratum3Normal, mask.w);
  return normalize(normal.xyz);
}
vec4 albedoPS(vec3 normal) {
  vec2 p = vFa.xz * TerrainScale;
  vec4 mask = saturate(texture(UtilitySamplerA, p) * 2.0 - 1.0);
  vec4 upperAlbedo    = ALB(9, p * AlbedoTile[9]);
  vec4 lowerAlbedo    = ALB(0, p * AlbedoTile[0]);
  vec4 stratum0Albedo = ALB(1, p * AlbedoTile[1]);
  vec4 stratum1Albedo = ALB(2, p * AlbedoTile[2]);
  vec4 stratum2Albedo = ALB(3, p * AlbedoTile[3]);
  vec4 stratum3Albedo = ALB(4, p * AlbedoTile[4]);
  vec4 albedo = lowerAlbedo;
  albedo = mix(albedo, stratum0Albedo, mask.x);
  albedo = mix(albedo, stratum1Albedo, mask.y);
  albedo = mix(albedo, stratum2Albedo, mask.z);
  albedo = mix(albedo, stratum3Albedo, mask.w);
  albedo.xyz = mix(albedo.xyz, upperAlbedo.xyz, upperAlbedo.w);
  float waterDepth = texture(UtilitySamplerC, p).g;
  vec3 worldTerrain = vec3(vFa.x, vFa.z, vFa.y);
  return CalculateLighting(normal, worldTerrain, albedo.xyz, 1.0 - albedo.w, waterDepth, true);
}
`;

// TTerrainGlow
const TGLOW = /* glsl */ `
vec3 normalsPS() {
  vec2 p = vFa.xz * TerrainScale;
  vec4 mask = saturate(texture(UtilitySamplerA, p));
  vec4 lowerNormal    = normalize(NRM(0, p * NormalTile[0]) * 2.0 - 1.0);
  vec4 stratum0Normal = normalize(NRM(1, p * NormalTile[1]) * 2.0 - 1.0);
  vec4 stratum1Normal = normalize(NRM(2, p * NormalTile[2]) * 2.0 - 1.0);
  vec4 stratum2Normal = normalize(NRM(3, p * NormalTile[3]) * 2.0 - 1.0);
  vec4 stratum3Normal = normalize(NRM(4, p * NormalTile[4]) * 2.0 - 1.0);
  vec4 normal = lowerNormal;
  normal = mix(normal, stratum0Normal, mask.x);
  normal = mix(normal, stratum1Normal, mask.y);
  normal = mix(normal, stratum2Normal, mask.z);
  normal = mix(normal, stratum3Normal, mask.w);
  return normalize(normal.xyz);
}
vec4 albedoPS(vec3 normal) {
  vec2 p = vFa.xz * TerrainScale;
  vec4 mask = saturate(texture(UtilitySamplerA, p) * 2.0 - 1.0);
  vec4 upperAlbedo    = ALB(9, p * AlbedoTile[9]);
  vec4 lowerAlbedo    = ALB(0, p * AlbedoTile[0]);
  vec4 stratum0Albedo = ALB(1, p * AlbedoTile[1]);
  // the second layer drifts in a small circle, and its alpha glows
  vec2 drift = vec2(sin(Time * 0.125), cos(Time * 0.125)) * 0.01;
  vec4 stratum1Albedo = ALB(2, p * AlbedoTile[2] + drift);
  float glow = ALB(2, p * AlbedoTile[2] + drift.yx).a;
  stratum1Albedo.a = 0.0;
  vec4 stratum2Albedo = ALB(3, p * AlbedoTile[3]);
  vec4 stratum3Albedo = ALB(4, p * AlbedoTile[4]);
  vec4 albedo = lowerAlbedo;
  albedo = mix(albedo, stratum0Albedo, mask.x);
  albedo = mix(albedo, stratum1Albedo, mask.y);
  albedo = mix(albedo, stratum2Albedo, mask.z);
  albedo = mix(albedo, stratum3Albedo, mask.w);
  albedo.xyz = mix(albedo.xyz, upperAlbedo.xyz, upperAlbedo.w);
  float waterDepth = texture(UtilitySamplerC, p).g;
  vec3 worldTerrain = vec3(vFa.x, vFa.z, vFa.y);
  vec4 color = CalculateLighting(normal, worldTerrain, albedo.xyz, 1.0 - albedo.w, waterDepth, true);
  color.a = glow * mask.y + 0.01;
  return color;
}
`;

// TTerrainXP
const TTERRAINXP = /* glsl */ `
vec3 normalsPS() {
  vec2 p = vFa.xz * TerrainScale;
  vec4 mask0 = saturate(texture(UtilitySamplerA, p));
  vec4 mask1 = saturate(texture(UtilitySamplerB, p));
  vec4 normal = normalize(NRM(0, p * NormalTile[0]) * 2.0 - 1.0);
  normal = mix(normal, normalize(NRM(1, p * NormalTile[1]) * 2.0 - 1.0), mask0.x);
  normal = mix(normal, normalize(NRM(2, p * NormalTile[2]) * 2.0 - 1.0), mask0.y);
  normal = mix(normal, normalize(NRM(3, p * NormalTile[3]) * 2.0 - 1.0), mask0.z);
  normal = mix(normal, normalize(NRM(4, p * NormalTile[4]) * 2.0 - 1.0), mask0.w);
  normal = mix(normal, normalize(NRM(5, p * NormalTile[5]) * 2.0 - 1.0), mask1.x);
  normal = mix(normal, normalize(NRM(6, p * NormalTile[6]) * 2.0 - 1.0), mask1.y);
  normal = mix(normal, normalize(NRM(7, p * NormalTile[7]) * 2.0 - 1.0), mask1.z);
  normal = mix(normal, normalize(NRM(8, p * NormalTile[8]) * 2.0 - 1.0), mask1.w);
  return normalize(normal.xyz);
}
vec4 albedoPS(vec3 normal) {
  vec2 position = vFa.xz * TerrainScale;
  vec4 mask0 = saturate(texture(UtilitySamplerA, position) * 2.0 - 1.0);
  vec4 mask1 = saturate(texture(UtilitySamplerB, position) * 2.0 - 1.0);
  vec4 albedo = ALB(0, position * AlbedoTile[0]);
  albedo = mix(albedo, ALB(1, position * AlbedoTile[1]), mask0.x);
  albedo = mix(albedo, ALB(2, position * AlbedoTile[2]), mask0.y);
  albedo = mix(albedo, ALB(3, position * AlbedoTile[3]), mask0.z);
  albedo = mix(albedo, ALB(4, position * AlbedoTile[4]), mask0.w);
  albedo = mix(albedo, ALB(5, position * AlbedoTile[5]), mask1.x);
  albedo = mix(albedo, ALB(6, position * AlbedoTile[6]), mask1.y);
  albedo = mix(albedo, ALB(7, position * AlbedoTile[7]), mask1.z);
  albedo = mix(albedo, ALB(8, position * AlbedoTile[8]), mask1.w);
  vec4 upperAlbedo = ALB(9, position * AlbedoTile[9]);
  albedo.rgb = mix(albedo.xyz, upperAlbedo.xyz, upperAlbedo.w);

  vec3 r = reflect(viewDir(), normal);
  vec3 specular = pow(saturate(dot(r, SunDirection)), 80.0) * albedo.aaa * SpecularColor.a * SpecularColor.rgb;
  float dotSunNormal = dot(SunDirection, normal);
  float shadow = sunShadow();
  vec3 light = SunColor * saturate(dotSunNormal) * shadow + SunAmbience;
  light = LightingMultiplier * light + ShadowFillColor * (1.0 - light);
  albedo.rgb = light * (albedo.rgb + specular.rgb);
  float waterDepth = texture(UtilitySamplerC, vFa.xz * TerrainScale).g;
  albedo.rgb = ApplyWaterColor(-viewDir(), vFa.y, waterDepth, albedo.rgb);
  return vec4(albedo.rgb, 0.01);
}
`;

// Terrain000 and TTerrainXPExt
const T000 = /* glsl */ `
vec3 normalsPS() {
  vec2 p = vFa.xz * TerrainScale;
  vec4 mask0 = texture(UtilitySamplerA, p);
  vec4 mask1 = texture(UtilitySamplerB, p);
#ifdef HALF_RANGE
  mask0 = saturate(mask0 * 2.0 - 1.0);
  mask1 = saturate(mask1 * 2.0 - 1.0);
#endif
  vec4 normal = normalize(NRM(0, p * NormalTile[0]) * 2.0 - 1.0);
  normal = normalize(mix(normal, normalize(NRM(1, p * NormalTile[1]) * 2.0 - 1.0), mask0.x));
  normal = normalize(mix(normal, normalize(NRM(2, p * NormalTile[2]) * 2.0 - 1.0), mask0.y));
  normal = normalize(mix(normal, normalize(NRM(3, p * NormalTile[3]) * 2.0 - 1.0), mask0.z));
  normal = normalize(mix(normal, normalize(NRM(4, p * NormalTile[4]) * 2.0 - 1.0), mask0.w));
  normal = normalize(mix(normal, normalize(NRM(5, p * NormalTile[5]) * 2.0 - 1.0), mask1.x));
  normal = normalize(mix(normal, normalize(NRM(6, p * NormalTile[6]) * 2.0 - 1.0), mask1.y));
  normal = normalize(mix(normal, normalize(NRM(7, p * NormalTile[7]) * 2.0 - 1.0), mask1.z));
  return normal.xyz;
}
vec4 albedoPS(vec3 normal) {
  vec2 p = vFa.xz * TerrainScale;
  vec4 mask0 = texture(UtilitySamplerA, p);
  vec4 mask1 = texture(UtilitySamplerB, p);
#ifdef HALF_RANGE
  mask0 = saturate(mask0 * 2.0 - 1.0);
  mask1 = saturate(mask1 * 2.0 - 1.0);
#endif
  vec4 albedo = ALB(0, p * AlbedoTile[0]);
  albedo = mix(albedo, ALB(1, p * AlbedoTile[1]), mask0.x);
  albedo = mix(albedo, ALB(2, p * AlbedoTile[2]), mask0.y);
  albedo = mix(albedo, ALB(3, p * AlbedoTile[3]), mask0.z);
  albedo = mix(albedo, ALB(4, p * AlbedoTile[4]), mask0.w);
  albedo = mix(albedo, ALB(5, p * AlbedoTile[5]), mask1.x);
  albedo = mix(albedo, ALB(6, p * AlbedoTile[6]), mask1.y);
  albedo = mix(albedo, ALB(7, p * AlbedoTile[7]), mask1.z);
  vec4 upperAlbedo = ALB(9, p * AlbedoTile[9]);
  albedo.rgb = mix(albedo.rgb, upperAlbedo.rgb, upperAlbedo.w);
  float shadow = sunShadow();
  float ambientOcclusion = 1.0;
  if (ShaderUsesTerrainInfoTexture()) {
    vec4 terrainInfo = ALB(8, p);
    shadow *= terrainInfo.a;
    ambientOcclusion = terrainInfo.g;
  }
  vec3 r = reflect(viewDir(), normal);
  vec3 specular = pow(saturate(dot(r, SunDirection)), 80.0) * albedo.aaa * SpecularColor.a * SpecularColor.rgb;
  vec3 light = SunColor * saturate(dot(SunDirection, normal)) * shadow + SunAmbience * ambientOcclusion;
  light = LightingMultiplier * light + ShadowFillColor * (1.0 - light);
  albedo.rgb = light * (albedo.rgb + specular);
  float waterDepth = texture(UtilitySamplerC, p).g;
  return vec4(ApplyWaterColor(-viewDir(), vFa.y, waterDepth, albedo.rgb), 0.01);
}
`;

// Terrain001
const T001 = /* glsl */ `
vec3 UDNBlending(vec3 n1, vec3 n2, float factor) {
  return normalize(vec3(n1.xy + n2.xy * factor, n1.z));
}
vec3 normalsPS() {
  vec2 p = vFa.xz * TerrainScale;
  vec4 mask0 = texture(UtilitySamplerA, p);
  vec4 mask1 = texture(UtilitySamplerB, p);
#ifdef HALF_RANGE
  mask0 = saturate(mask0 * 2.0 - 1.0);
  mask1 = saturate(mask1 * 2.0 - 1.0);
#endif
  vec3 normal = normalize(NRM(0, p * NormalTile[0]) * 2.0 - 1.0).xyz;
  normal = UDNBlending(normal, normalize(NRM(1, p * NormalTile[1]) * 2.0 - 1.0).xyz, mask0.x);
  normal = UDNBlending(normal, normalize(NRM(2, p * NormalTile[2]) * 2.0 - 1.0).xyz, mask0.y);
  normal = UDNBlending(normal, normalize(NRM(3, p * NormalTile[3]) * 2.0 - 1.0).xyz, mask0.z);
  normal = UDNBlending(normal, normalize(NRM(4, p * NormalTile[4]) * 2.0 - 1.0).xyz, mask0.w);
  normal = UDNBlending(normal, normalize(NRM(5, p * NormalTile[5]) * 2.0 - 1.0).xyz, mask1.x);
  normal = UDNBlending(normal, normalize(NRM(6, p * NormalTile[6]) * 2.0 - 1.0).xyz, mask1.y);
  normal = UDNBlending(normal, normalize(NRM(7, p * NormalTile[7]) * 2.0 - 1.0).xyz, mask1.z);
  return normal;
}
vec4 albedoPS(vec3 normal) {
  vec2 p = vFa.xz * TerrainScale;
  vec4 mask0 = texture(UtilitySamplerA, p);
  vec4 mask1 = texture(UtilitySamplerB, p);
#ifdef HALF_RANGE
  mask0 = saturate(mask0 * 2.0 - 1.0);
  mask1 = saturate(mask1 * 2.0 - 1.0);
#endif
  float shadow = sunShadow() * ALB(8, p).a;
  vec4 mapSpecular = ALB(9, p);
  vec4 lowerAlbedo = ALB(0, p * AlbedoTile[0]);
  vec4 albedo = lowerAlbedo;
  albedo = mix(albedo, ALB(1, p * AlbedoTile[1]), mask0.x);
  albedo = mix(albedo, ALB(2, p * AlbedoTile[2]), mask0.y);
  albedo = mix(albedo, ALB(3, p * AlbedoTile[3]), mask0.z);
  albedo = mix(albedo, ALB(4, p * AlbedoTile[4]), mask0.w);
  albedo = mix(albedo, ALB(5, p * AlbedoTile[5]), mask1.x);
  albedo = mix(albedo, ALB(6, p * AlbedoTile[6]), mask1.y);
  albedo = mix(albedo, ALB(7, p * AlbedoTile[7]), mask1.z);
  albedo = mix(albedo, lowerAlbedo, lowerAlbedo.w);
  vec3 r = reflect(viewDir(), normal);
  vec3 specular = pow(saturate(dot(r, SunDirection)), 80.0 * mapSpecular.a * SpecularColor.r) * mapSpecular.rgb * shadow * SunColor;
  vec3 light = SunColor * saturate(dot(SunDirection, normal)) * shadow + SunAmbience;
  light = LightingMultiplier * light + ShadowFillColor * (1.0 - light);
  albedo.rgb = light * (albedo.rgb + specular);
  float waterDepth = texture(UtilitySamplerC, p).g;
  return vec4(ApplyWaterColor(-viewDir(), vFa.y, waterDepth, albedo.rgb), 0.01);
}
`;

// Terrain100, 15x with HALF_RANGE, 1xxB with BIPLANAR
const T100 = /* glsl */ `
vec3 UDNBlending(vec3 n1, vec3 n2, float factor) {
  return normalize(vec3(n1.xy + n2.xy * factor, n1.z));
}
vec3 normalsPS() {
  vec3 position = TerrainScale.x * vFa.xzy;
  vec2 p = position.xy;
  vec4 mask0 = texture(UtilitySamplerA, p);
  vec4 mask1 = texture(UtilitySamplerB, p);
#ifdef HALF_RANGE
  mask0 = saturate(mask0 * 2.0 - 1.0);
  mask1 = saturate(mask1 * 2.0 - 1.0);
#endif
#ifdef BIPLANAR
  vec2 side = biplanarWeights(p);
  vec3 stratum2Normal = biplanarNormal(3, position, NormalTile[3], side);
  vec3 stratum3Normal = biplanarNormal(4, position, NormalTile[4], side);
#else
  vec3 stratum2Normal = normalize(NRM(3, p * NormalTile[3]).rgb * 2.0 - 1.0);
  vec3 stratum3Normal = normalize(NRM(4, p * NormalTile[4]).rgb * 2.0 - 1.0);
#endif
  vec3 normal = normalize(NRM(0, p * NormalTile[0]).rgb * 2.0 - 1.0);
  normal = UDNBlending(normal, normalize(NRM(1, p * NormalTile[1]).rgb * 2.0 - 1.0), mask0.x);
  normal = UDNBlending(normal, normalize(NRM(2, p * NormalTile[2]).rgb * 2.0 - 1.0), mask0.y);
  normal = UDNBlending(normal, stratum2Normal, mask0.z);
  normal = UDNBlending(normal, stratum3Normal, mask0.w);
  normal = UDNBlending(normal, normalize(NRM(5, p * NormalTile[5]).rgb * 2.0 - 1.0), mask1.x);
  normal = UDNBlending(normal, normalize(NRM(6, p * NormalTile[6]).rgb * 2.0 - 1.0), mask1.y);
  normal = UDNBlending(normal, normalize(NRM(7, p * NormalTile[7]).rgb * 2.0 - 1.0), mask1.z);
  return normal;
}
vec4 albedoPS(vec3 normal) {
  vec3 position = TerrainScale.x * vFa.xzy;
  vec2 p = position.xy;
  vec4 mask0 = texture(UtilitySamplerA, p);
  vec4 mask1 = texture(UtilitySamplerB, p);
#ifdef HALF_RANGE
  mask0 = saturate(mask0 * 2.0 - 1.0);
  mask1.xyz = saturate(mask1.xyz * 2.0 - 1.0);   // not the roughness mask
#endif
#ifdef BIPLANAR
  vec2 side = biplanarWeights(p);
  vec4 stratum2Albedo = biplanarAlbedo(3, position, AlbedoTile[3], vec2(0.5, 0.5), true, side);
  vec4 stratum3Albedo = biplanarAlbedo(4, position, AlbedoTile[4], vec2(0.0, 0.0), false, side);
  float waterDepth = ALB(8, p).r;
#else
  vec4 stratum2Albedo = sampleAlbedo(3, p, AlbedoTile[3], vec2(0.5, 0.5), true);
  vec4 stratum3Albedo = sampleAlbedo(4, p, AlbedoTile[4], vec2(0.0, 0.0), false);
  float waterDepth = texture(UtilitySamplerC, p).g;
#endif
  vec4 albedo = sampleAlbedo(0, p, AlbedoTile[0], vec2(0.0, 0.0), true);
  albedo = mix(albedo, sampleAlbedo(1, p, AlbedoTile[1], vec2(0.5, 0.0), true), mask0.x);
  albedo = mix(albedo, sampleAlbedo(2, p, AlbedoTile[2], vec2(0.0, 0.5), true), mask0.y);
  albedo = mix(albedo, stratum2Albedo, mask0.z);
  albedo = mix(albedo, stratum3Albedo, mask0.w);
  albedo = mix(albedo, sampleAlbedo(5, p, AlbedoTile[5], vec2(0.5, 0.0), false), mask1.x);
  albedo = mix(albedo, sampleAlbedo(6, p, AlbedoTile[6], vec2(0.0, 0.5), false), mask1.y);
  albedo = mix(albedo, sampleAlbedo(7, p, AlbedoTile[7], vec2(0.5, 0.5), false), mask1.z);
  albedo.rgb = blendMacrotexture(p, MACRO, albedo.rgb);
  return vec4(applyPbrShading(waterDepth, albedo, normal, mask1.w), 0.01);
}
`;

// Terrain200, 25x with HALF_RANGE, 2xxT with TRIPLANAR, 2xxB with BIPLANAR
const T200 = /* glsl */ `
vec3 normalsPS() {
  vec3 position = TerrainScale.x * vec3(vFa.x, vFa.z, vFa.y);
  float c = SpecularColor.b, s = SpecularColor.a;   // 30 degree rotation
  vec2 rotated_pos = mulRow(position.xy, c, s);
  vec4 mask0 = texture(UtilitySamplerA, position.xy);
  vec4 mask1 = texture(UtilitySamplerB, position.xy);
#ifdef HALF_RANGE
  mask0 = saturate(mask0 * 2.0 - 1.0);
  mask1 = saturate(mask1 * 2.0 - 1.0);
#endif
  vec3 lowerNormal    = normalize(NRM(0, position.xy * NormalTile[0]).rgb * 2.0 - 1.0);
  vec3 stratum0Normal = normalize(NRM(1, rotated_pos * AlbedoTile[1]).rgb * 2.0 - 1.0);
  vec3 stratum1Normal = normalize(NRM(2, position.xy * AlbedoTile[2]).rgb * 2.0 - 1.0);
  vec3 stratum4Normal = normalize(NRM(5, rotated_pos * AlbedoTile[5]).rgb * 2.0 - 1.0);
  vec3 stratum5Normal = normalize(NRM(6, position.xy * AlbedoTile[6]).rgb * 2.0 - 1.0);
  vec3 stratum6Normal = normalize(NRM(7, rotated_pos * AlbedoTile[7]).rgb * 2.0 - 1.0);
  stratum0Normal.xy = mulCol(c, s, stratum0Normal.xy);
  stratum4Normal.xy = mulCol(c, s, stratum4Normal.xy);
  stratum6Normal.xy = mulCol(c, s, stratum6Normal.xy);
  float stratum0Height = sampleHeight(rotated_pos, AlbedoTile[1], NormalTile[1], vec2(0.5, 0.0), true);
  float stratum1Height = sampleHeight(position.xy, AlbedoTile[2], NormalTile[2], vec2(0.0, 0.5), true);
  float stratum4Height = sampleHeight(rotated_pos, AlbedoTile[5], NormalTile[5], vec2(0.5, 0.0), false);
  float stratum5Height = sampleHeight(position.xy, AlbedoTile[6], NormalTile[6], vec2(0.0, 0.5), false);
  float stratum6Height = sampleHeight(rotated_pos, AlbedoTile[7], NormalTile[7], vec2(0.5, 0.5), false);
#ifdef TRIPLANAR
  TriplanarSelection triplanar = selectTriplanarProjections(position);
  vec2 stratum2UV = secondTriplanarUV(triplanar, rotated_pos);
  vec2 stratum3UV = secondTriplanarUV(triplanar, position.xy);
  vec3 stratum2NormalA = normalize(NRM(3, triplanar.sideUV.xy * AlbedoTile[3]).rgb * 2.0 - 1.0);
  vec3 stratum2NormalB = normalize(NRM(3, stratum2UV * AlbedoTile[3]).rgb * 2.0 - 1.0);
  stratum2NormalB.xy = mix(stratum2NormalB.xy, mulCol(c, s, stratum2NormalB.xy), triplanar.topSecond);
  vec3 stratum2Normal = stratum2NormalA * triplanar.weights.x + stratum2NormalB * triplanar.weights.y;
  vec3 stratum3NormalA = normalize(NRM(4, triplanar.sideUV.xy * AlbedoTile[4]).rgb * 2.0 - 1.0);
  vec3 stratum3NormalB = normalize(NRM(4, stratum3UV * AlbedoTile[4]).rgb * 2.0 - 1.0);
  vec3 stratum3Normal = stratum3NormalA * triplanar.weights.x + stratum3NormalB * triplanar.weights.y;
  float stratum2Height = triplanar.weights.x * sampleHeight(triplanar.sideUV.xy, AlbedoTile[3], NormalTile[3], vec2(0.5, 0.5), true)
                       + triplanar.weights.y * sampleHeight(stratum2UV,          AlbedoTile[3], NormalTile[3], vec2(0.5, 0.5), true);
  float stratum3Height = triplanar.weights.x * sampleHeight(triplanar.sideUV.xy, AlbedoTile[4], NormalTile[4], vec2(0.0, 0.0), false)
                       + triplanar.weights.y * sampleHeight(stratum3UV,          AlbedoTile[4], NormalTile[4], vec2(0.0, 0.0), false);
#elif defined(BIPLANAR)
  vec2 side = biplanarWeights(position.xy);
  vec3 stratum2Normal = biplanarNormal(3, position, AlbedoTile[3], side);
  vec3 stratum3Normal = biplanarNormal(4, position, AlbedoTile[4], side);
  float stratum2Height = biplanarHeight(position, side, AlbedoTile[3], NormalTile[3], vec2(0.5, 0.5), true);
  float stratum3Height = biplanarHeight(position, side, AlbedoTile[4], NormalTile[4], vec2(0.0, 0.0), false);
#else
  vec3 stratum2Normal = normalize(NRM(3, rotated_pos * AlbedoTile[3]).rgb * 2.0 - 1.0);
  vec3 stratum3Normal = normalize(NRM(4, position.xy * AlbedoTile[4]).rgb * 2.0 - 1.0);
  stratum2Normal.xy = mulCol(c, s, stratum2Normal.xy);
  float stratum2Height = sampleHeight(rotated_pos, AlbedoTile[3], NormalTile[3], vec2(0.5, 0.5), true);
  float stratum3Height = sampleHeight(position.xy, AlbedoTile[4], NormalTile[4], vec2(0.0, 0.0), false);
#endif
  vec3 normal = lowerNormal;
  normal = splatBlendNormal(normal, stratum0Normal, stratum0Height, mask0.x, SpecularColor.r);
  normal = splatBlendNormal(normal, stratum1Normal, stratum1Height, mask0.y, SpecularColor.r);
  normal = splatBlendNormal(normal, stratum2Normal, stratum2Height, mask0.z, SpecularColor.r);
  normal = splatBlendNormal(normal, stratum3Normal, stratum3Height, mask0.w, SpecularColor.r);
  normal = splatBlendNormal(normal, stratum4Normal, stratum4Height, mask1.x, SpecularColor.r);
  normal = splatBlendNormal(normal, stratum5Normal, stratum5Height, mask1.y, SpecularColor.r);
  normal = splatBlendNormal(normal, stratum6Normal, stratum6Height, mask1.z, SpecularColor.r);
  return normal;
}
vec4 albedoPS(vec3 normal) {
  vec3 position = TerrainScale.x * vec3(vFa.x, vFa.z, vFa.y);
  float c = SpecularColor.b, s = SpecularColor.a;
  vec2 rotated_pos = mulRow(position.xy, c, s);
  vec4 mask0 = texture(UtilitySamplerA, position.xy);
  vec4 mask1 = texture(UtilitySamplerB, position.xy);
#ifdef HALF_RANGE
  mask0 = saturate(mask0 * 2.0 - 1.0);
  mask1.xyz = saturate(mask1.xyz * 2.0 - 1.0);   // don't touch the roughness mask
#endif
  vec4 lowerAlbedo    = sampleAlbedo(0, position.xy, AlbedoTile[0], vec2(0.0, 0.0), true);
  vec4 stratum0Albedo = sampleAlbedo(1, rotated_pos, AlbedoTile[1], vec2(0.5, 0.0), true);
  vec4 stratum1Albedo = sampleAlbedo(2, position.xy, AlbedoTile[2], vec2(0.0, 0.5), true);
  vec4 stratum4Albedo = sampleAlbedo(5, rotated_pos, AlbedoTile[5], vec2(0.5, 0.0), false);
  vec4 stratum5Albedo = sampleAlbedo(6, position.xy, AlbedoTile[6], vec2(0.0, 0.5), false);
  vec4 stratum6Albedo = sampleAlbedo(7, rotated_pos, AlbedoTile[7], vec2(0.5, 0.5), false);
  float stratum0Height = sampleHeight(rotated_pos, AlbedoTile[1], NormalTile[1], vec2(0.5, 0.0), true);
  float stratum1Height = sampleHeight(position.xy, AlbedoTile[2], NormalTile[2], vec2(0.0, 0.5), true);
  float stratum4Height = sampleHeight(rotated_pos, AlbedoTile[5], NormalTile[5], vec2(0.5, 0.0), false);
  float stratum5Height = sampleHeight(position.xy, AlbedoTile[6], NormalTile[6], vec2(0.0, 0.5), false);
  float stratum6Height = sampleHeight(rotated_pos, AlbedoTile[7], NormalTile[7], vec2(0.5, 0.5), false);
#ifdef TRIPLANAR
  TriplanarSelection triplanar = selectTriplanarProjections(position);
  vec2 stratum2UV = secondTriplanarUV(triplanar, rotated_pos);
  vec2 stratum3UV = secondTriplanarUV(triplanar, position.xy);
  vec4 stratum2Albedo = sampleAlbedo(3, triplanar.sideUV.xy, AlbedoTile[3], vec2(0.5, 0.5), true) * triplanar.weights.x
                      + sampleAlbedo(3, stratum2UV,          AlbedoTile[3], vec2(0.5, 0.5), true) * triplanar.weights.y;
  vec4 stratum3Albedo = sampleAlbedo(4, triplanar.sideUV.xy, AlbedoTile[4], vec2(0.0, 0.0), false) * triplanar.weights.x
                      + sampleAlbedo(4, stratum3UV,          AlbedoTile[4], vec2(0.0, 0.0), false) * triplanar.weights.y;
  float stratum2Height = triplanar.weights.x * sampleHeight(triplanar.sideUV.xy, AlbedoTile[3], NormalTile[3], vec2(0.5, 0.5), true)
                       + triplanar.weights.y * sampleHeight(stratum2UV,          AlbedoTile[3], NormalTile[3], vec2(0.5, 0.5), true);
  float stratum3Height = triplanar.weights.x * sampleHeight(triplanar.sideUV.xy, AlbedoTile[4], NormalTile[4], vec2(0.0, 0.0), false)
                       + triplanar.weights.y * sampleHeight(stratum3UV,          AlbedoTile[4], NormalTile[4], vec2(0.0, 0.0), false);
  float waterDepth = ALB(8, position.xy).r;
#elif defined(BIPLANAR)
  vec2 side = biplanarWeights(position.xy);
  vec4 stratum2Albedo = biplanarAlbedo(3, position, AlbedoTile[3], vec2(0.5, 0.5), true, side);
  vec4 stratum3Albedo = biplanarAlbedo(4, position, AlbedoTile[4], vec2(0.0, 0.0), false, side);
  float stratum2Height = biplanarHeight(position, side, AlbedoTile[3], NormalTile[3], vec2(0.5, 0.5), true);
  float stratum3Height = biplanarHeight(position, side, AlbedoTile[4], NormalTile[4], vec2(0.0, 0.0), false);
  float waterDepth = ALB(8, position.xy).r;
#else
  vec4 stratum2Albedo = sampleAlbedo(3, rotated_pos, AlbedoTile[3], vec2(0.5, 0.5), true);
  vec4 stratum3Albedo = sampleAlbedo(4, position.xy, AlbedoTile[4], vec2(0.0, 0.0), false);
  float stratum2Height = sampleHeight(rotated_pos, AlbedoTile[3], NormalTile[3], vec2(0.5, 0.5), true);
  float stratum3Height = sampleHeight(position.xy, AlbedoTile[4], NormalTile[4], vec2(0.0, 0.0), false);
  float waterDepth = texture(UtilitySamplerC, position.xy).g;
#endif
  vec4 albedo = lowerAlbedo;
  albedo = splatLerp(albedo, stratum0Albedo, stratum0Height, mask0.x, SpecularColor.r);
  albedo = splatLerp(albedo, stratum1Albedo, stratum1Height, mask0.y, SpecularColor.r);
  albedo = splatLerp(albedo, stratum2Albedo, stratum2Height, mask0.z, SpecularColor.r);
  albedo = splatLerp(albedo, stratum3Albedo, stratum3Height, mask0.w, SpecularColor.r);
  albedo = splatLerp(albedo, stratum4Albedo, stratum4Height, mask1.x, SpecularColor.r);
  albedo = splatLerp(albedo, stratum5Albedo, stratum5Height, mask1.y, SpecularColor.r);
  albedo = splatLerp(albedo, stratum6Albedo, stratum6Height, mask1.z, SpecularColor.r);
  albedo.rgb = blendMacrotexture(position.xy, MACRO, albedo.rgb);
  return vec4(applyPbrShading(waterDepth, albedo, normal, mask1.w), 0.01);
}
`;

// Terrain301, for maps of the generator 1.11 to 1.14
const T301 = /* glsl */ `
vec4 splatLerp_old(vec4 t1, vec4 t2, float t2height, float opacity, float blurriness) {
  float height1 = 1.0;
  float height2 = t2height * (1.0 - 2.0 * blurriness) + blurriness + opacity;
  float ma = max(height1, height2) - blurriness;
  float factor1 = max(height1 - ma, 0.0);
  float factor2 = max(height2 - ma, 0.0);
  return (t1 * factor1 + t2 * factor2) / (factor1 + factor2);
}
vec3 splatBlendNormal_old(vec3 n1, vec3 n2, float t2height, float opacity, float blurriness) {
  float height1 = 1.0;
  float height2 = t2height * (1.0 - 2.0 * blurriness) + blurriness + opacity;
  float ma = max(height1, height2) - blurriness;
  float factor1 = max(height1 - ma, 0.0);
  float factor2 = max(height2 - ma, 0.0);
  float factor1modified = pow(factor1 / (factor1 + factor2), 0.6);
  float factor2modified = pow(factor2 / (factor1 + factor2), 0.6);
  return normalize(vec3((n1.xy * factor1modified + n2.xy * factor2modified), n1.z));
}
vec4 atlas2D_old(vec2 uv, vec2 offset) {   // the atlas in the Stratum7 normal slot
  vec2 uv_ddx = dFdx(uv) / 4.0;
  vec2 uv_ddy = dFdy(uv) / 4.0;
  uv.x = fract(uv.x) / 4.0 + offset.x + 0.125;
  uv.y = fract(uv.y) / 4.0 + offset.y + 0.125;
  return textureGrad(NormalInfo, uv, uv_ddx, uv_ddy);
}
vec4 sampleAlbedo_old(int layer, vec2 position, vec2 scale, vec2 offset, bool firstBatch) {
  vec4 albedo = ALB(layer, position * scale);
  if (firstBatch) albedo.a = atlas2D_old(position * scale, offset).y;
  else            albedo.a = atlas2D_old(position * scale, offset).w;
  return albedo;
}
float sampleHeight_old(vec2 position, vec2 nearScale, vec2 farScale, vec2 offset, bool firstBatch) {
  float heightNear, heightFar;
  if (firstBatch) {
    heightNear = atlas2D_old(position * nearScale, offset).x;
    heightFar  = atlas2D_old(position * farScale, offset).x;
  } else {
    heightNear = atlas2D_old(position * nearScale, offset).z;
    heightFar  = atlas2D_old(position * farScale, offset).z;
  }
  return (heightNear + heightFar) / 2.0;
}
vec3 PBR_old(vec3 albedo, vec3 n, float roughness, float waterDepth) {
  float shadow = sunShadow();
  float terrainShadow = ALB(9, TerrainScale * vFa.xz).w;
  shadow *= terrainShadow;
  float facingSpecular = 0.04;
  float underwater = mix(step(vFa.y, WaterElevation), saturate(waterDepth * 20.0), smoothstep(10.0, 200.0, CameraPosition.y - WaterElevation));
  facingSpecular *= 1.0 - 0.9 * underwater;
  vec3 v = normalize(-viewDir());
  vec3 F0 = vec3(facingSpecular);
  vec3 l = SunDirection;
  vec3 h = normalize(v + l);
  float nDotL = max(dot(n, l), 0.0);
  float nDotV = abs(dot(n, v)) + 0.001;
  vec3 sunLight = SunColor * LightingMultiplier * shadow;
  vec3 F = FresnelSchlick(max(dot(h, v), 0.0), F0);
  float NDF = NormalDistribution(n, h, roughness);
  float G = GeometrySmith(n, nDotV, l, roughness);
  vec3 reflected = (PI * NDF * G * F) / (4.0 * nDotV * nDotL + 0.0001);
  vec3 kD = vec3(1.0) - F;
  vec3 color = (kD * albedo + reflected) * (sunLight * nDotL);
  vec3 shadowColor = (1.0 - (SunColor * shadow * nDotL + SunAmbience)) * ShadowFillColor;
  vec3 ambient = SunAmbience * LightingMultiplier + shadowColor;
  color += albedo * ambient;
  return color;
}
vec3 normalsPS() {
  vec4 position = vec4(TerrainScale * vFa.xz, 0.0, 0.0);
  position.zw = mulRow(position.xy, 0.866, 0.5);
  vec4 mask0 = saturate(texture(UtilitySamplerA, position.xy) * 2.0 - 1.0);
  vec4 mask1 = saturate(texture(UtilitySamplerB, position.xy) * 2.0 - 1.0);
  vec3 lowerNormal    = normalize(NRM(0, position.xy * AlbedoTile[0]).rgb * 2.0 - 1.0);
  vec3 stratum0Normal = normalize(NRM(1, position.zw * AlbedoTile[1]).rgb * 2.0 - 1.0);
  vec3 stratum1Normal = normalize(NRM(2, position.xy * AlbedoTile[2]).rgb * 2.0 - 1.0);
  vec3 stratum2Normal = normalize(NRM(3, position.zw * AlbedoTile[3]).rgb * 2.0 - 1.0);
  vec3 stratum3Normal = normalize(NRM(4, position.xy * AlbedoTile[4]).rgb * 2.0 - 1.0);
  vec3 stratum4Normal = normalize(NRM(5, position.zw * AlbedoTile[5]).rgb * 2.0 - 1.0);
  vec3 stratum5Normal = normalize(NRM(6, position.xy * AlbedoTile[6]).rgb * 2.0 - 1.0);
  vec3 stratum6Normal = normalize(NRM(7, position.zw * AlbedoTile[7]).rgb * 2.0 - 1.0);
  vec3 normal = lowerNormal;
  normal = splatBlendNormal_old(normal, stratum0Normal, sampleHeight_old(position.zw, AlbedoTile[1], NormalTile[1], vec2(0.5, 0.0), true),  mask0.x, SpecularColor.r);
  normal = splatBlendNormal_old(normal, stratum1Normal, sampleHeight_old(position.xy, AlbedoTile[2], NormalTile[2], vec2(0.0, 0.5), true),  mask0.y, SpecularColor.r);
  normal = splatBlendNormal_old(normal, stratum2Normal, sampleHeight_old(position.zw, AlbedoTile[3], NormalTile[3], vec2(0.5, 0.5), true),  mask0.z, SpecularColor.r);
  normal = splatBlendNormal_old(normal, stratum3Normal, sampleHeight_old(position.xy, AlbedoTile[4], NormalTile[4], vec2(0.0, 0.0), false), mask0.w, SpecularColor.r);
  normal = splatBlendNormal_old(normal, stratum4Normal, sampleHeight_old(position.zw, AlbedoTile[5], NormalTile[5], vec2(0.5, 0.0), false), mask1.x, SpecularColor.r);
  normal = splatBlendNormal_old(normal, stratum5Normal, sampleHeight_old(position.xy, AlbedoTile[6], NormalTile[6], vec2(0.0, 0.5), false), mask1.y, SpecularColor.r);
  normal = splatBlendNormal_old(normal, stratum6Normal, sampleHeight_old(position.zw, AlbedoTile[7], NormalTile[7], vec2(0.5, 0.5), false), mask1.z, SpecularColor.r);
  return normal;
}
vec4 albedoPS(vec3 normal) {
  vec4 position = vec4(TerrainScale * vFa.xz, 0.0, 0.0);
  position.zw = mulRow(position.xy, 0.866, 0.5);
  vec4 mask0 = saturate(texture(UtilitySamplerA, position.xy) * 2.0 - 1.0);
  vec4 mask1 = saturate(texture(UtilitySamplerB, position.xy) * 2.0 - 1.0);
  vec4 albedo = sampleAlbedo_old(0, position.xy, AlbedoTile[0], vec2(0.0, 0.0), true);
  albedo = splatLerp_old(albedo, sampleAlbedo_old(1, position.zw, AlbedoTile[1], vec2(0.5, 0.0), true),  sampleHeight_old(position.zw, AlbedoTile[1], NormalTile[1], vec2(0.5, 0.0), true),  mask0.x, SpecularColor.r);
  albedo = splatLerp_old(albedo, sampleAlbedo_old(2, position.xy, AlbedoTile[2], vec2(0.0, 0.5), true),  sampleHeight_old(position.xy, AlbedoTile[2], NormalTile[2], vec2(0.0, 0.5), true),  mask0.y, SpecularColor.r);
  albedo = splatLerp_old(albedo, sampleAlbedo_old(3, position.zw, AlbedoTile[3], vec2(0.5, 0.5), true),  sampleHeight_old(position.zw, AlbedoTile[3], NormalTile[3], vec2(0.5, 0.5), true),  mask0.z, SpecularColor.r);
  albedo = splatLerp_old(albedo, sampleAlbedo_old(4, position.xy, AlbedoTile[4], vec2(0.0, 0.0), false), sampleHeight_old(position.xy, AlbedoTile[4], NormalTile[4], vec2(0.0, 0.0), false), mask0.w, SpecularColor.r);
  albedo = splatLerp_old(albedo, sampleAlbedo_old(5, position.zw, AlbedoTile[5], vec2(0.5, 0.0), false), sampleHeight_old(position.zw, AlbedoTile[5], NormalTile[5], vec2(0.5, 0.0), false), mask1.x, SpecularColor.r);
  albedo = splatLerp_old(albedo, sampleAlbedo_old(6, position.xy, AlbedoTile[6], vec2(0.0, 0.5), false), sampleHeight_old(position.xy, AlbedoTile[6], NormalTile[6], vec2(0.0, 0.5), false), mask1.y, SpecularColor.r);
  albedo = splatLerp_old(albedo, sampleAlbedo_old(7, position.zw, AlbedoTile[7], vec2(0.5, 0.5), false), sampleHeight_old(position.zw, AlbedoTile[7], NormalTile[7], vec2(0.5, 0.5), false), mask1.z, SpecularColor.r);
  vec4 mapwide = ALB(8, position.xy);
  albedo.rgb = mix(albedo.rgb, mapwide.rgb, mapwide.a);
  float roughness = saturate(albedo.a * mask1.w * 2.0 + 0.01);
  float waterDepth = ALB(9, position.xy).b;
  vec3 color = PBR_old(albedo.rgb, normal, roughness, waterDepth);
  color = ApplyWaterColor(-1.0 * viewDir(), vFa.y, waterDepth, color);
  return vec4(color, 0.01);
}
`;

// Terrain400
const T400 = /* glsl */ `
vec2 layerAtlas(vec2 uv, vec2 offset, bool firstBatch) {
  // the top mip only (MipFilter NONE)
  vec4 r = textureLod(AlbedoUpper, fract(uv) / 4.0 + offset + 0.125, 0.0);
  return firstBatch ? r.xy : r.zw;
}
void terrain400Weights(vec4 mask0, vec4 mask1, out vec4 weightsA, out vec4 weightsB) {
  float summedWeight = dot(mask0, vec4(1.0)) + dot(mask1.xyz, vec3(1.0));
  float scale = 1.0 / max(summedWeight, 1.0);
  weightsA = vec4(saturate(1.0 - summedWeight), mask0.xyz * scale);
  weightsB = vec4(mask0.w, mask1.xyz) * scale;
}
void terrain400HeightBlend(vec4 heightsA, vec4 heightsB, inout vec4 weightsA, inout vec4 weightsB) {
  vec4 weightedA = heightsA * weightsA;
  vec4 weightedB = heightsB * weightsB;
  vec4 highest4 = max(weightedA, weightedB);
  float highest = max(max(highest4.x, highest4.y), max(highest4.z, highest4.w));
  float transition = max(SpecularColor.r, 0.001);
  weightsA = (max(weightedA + transition - highest, 0.0) + 0.01 * transition) * weightsA;
  weightsB = (max(weightedB + transition - highest, 0.0) + 0.01 * transition) * weightsB;
  float sum = dot(weightsA, vec4(1.0)) + dot(weightsB, vec4(1.0));
  weightsA = weightsA / sum;
  weightsB = weightsB / sum;
}
vec4 stratumN(int layer, vec2 position, vec2 scale, TriplanarSelection selection, vec2 secondUV, bool triplanar) {
  if (triplanar) return NRM(layer, selection.sideUV.xy * scale) * selection.weights.x + NRM(layer, secondUV * scale) * selection.weights.y;
  return NRM(layer, position * scale);
}
vec4 stratumA(int layer, vec2 position, vec2 scale, TriplanarSelection selection, vec2 secondUV, bool triplanar) {
  if (triplanar) return ALB(layer, selection.sideUV.xy * scale) * selection.weights.x + ALB(layer, secondUV * scale) * selection.weights.y;
  return ALB(layer, position * scale);
}
#ifdef TRIPLANAR
const bool USE_TRIPLANAR = true;
#else
const bool USE_TRIPLANAR = false;
#endif
vec3 normalsPS() {
  vec3 position = TerrainScale.x * vec3(vFa.x, vFa.z, vFa.y);
  vec4 mask0 = texture(UtilitySamplerA, position.xy);
  vec4 mask1 = texture(UtilitySamplerB, position.xy);
  TriplanarSelection selection = selectTriplanarProjections(position);
  vec2 secondUV = secondTriplanarUV(selection, position.xy);
  vec4 lowerNormal    = NRM(0, position.xy * NormalTile[0]);
  vec4 stratum0Normal = NRM(1, position.xy * AlbedoTile[1]);
  vec4 stratum1Normal = NRM(2, position.xy * AlbedoTile[2]);
  vec4 stratum2Normal = stratumN(3, position.xy, AlbedoTile[3], selection, secondUV, USE_TRIPLANAR);
  vec4 stratum3Normal = stratumN(4, position.xy, AlbedoTile[4], selection, secondUV, USE_TRIPLANAR);
  vec4 stratum4Normal = NRM(5, position.xy * AlbedoTile[5]);
  vec4 stratum5Normal = NRM(6, position.xy * AlbedoTile[6]);
  vec4 stratum6Normal = NRM(7, position.xy * AlbedoTile[7]);
  vec4 weightsA, weightsB;
  terrain400Weights(mask0, mask1, weightsA, weightsB);
  terrain400HeightBlend(vec4(0.5, stratum0Normal.a, stratum1Normal.a, stratum2Normal.a),
                        vec4(stratum3Normal.a, stratum4Normal.a, stratum5Normal.a, stratum6Normal.a), weightsA, weightsB);
  vec3 packed = lowerNormal.rgb * weightsA.x + stratum0Normal.rgb * weightsA.y
              + stratum1Normal.rgb * weightsA.z + stratum2Normal.rgb * weightsA.w
              + stratum3Normal.rgb * weightsB.x + stratum4Normal.rgb * weightsB.y
              + stratum5Normal.rgb * weightsB.z + stratum6Normal.rgb * weightsB.w;
  return normalize(packed * 2.0 - 1.0);
}
vec4 albedoPS(vec3 normal) {
  vec3 position = TerrainScale.x * vec3(vFa.x, vFa.z, vFa.y);
  vec4 mask0 = texture(UtilitySamplerA, position.xy);
  vec4 mask1 = texture(UtilitySamplerB, position.xy);
  TriplanarSelection selection = selectTriplanarProjections(position);
  vec2 secondUV = secondTriplanarUV(selection, position.xy);
  vec4 lowerAlbedo    = ALB(0, position.xy * AlbedoTile[0]);
  vec4 stratum0Albedo = ALB(1, position.xy * AlbedoTile[1]);
  vec4 stratum1Albedo = ALB(2, position.xy * AlbedoTile[2]);
  vec4 stratum2Albedo = stratumA(3, position.xy, AlbedoTile[3], selection, secondUV, USE_TRIPLANAR);
  vec4 stratum3Albedo = stratumA(4, position.xy, AlbedoTile[4], selection, secondUV, USE_TRIPLANAR);
  vec4 stratum4Albedo = ALB(5, position.xy * AlbedoTile[5]);
  vec4 stratum5Albedo = ALB(6, position.xy * AlbedoTile[6]);
  vec4 stratum6Albedo = ALB(7, position.xy * AlbedoTile[7]);
  vec4 weightsA, weightsB;
  terrain400Weights(mask0, mask1, weightsA, weightsB);
  terrain400HeightBlend(vec4(0.5, stratum0Albedo.a, stratum1Albedo.a, stratum2Albedo.a),
                        vec4(stratum3Albedo.a, stratum4Albedo.a, stratum5Albedo.a, stratum6Albedo.a), weightsA, weightsB);
  vec4 albedo;
  albedo.rgb = lowerAlbedo.rgb * weightsA.x + stratum0Albedo.rgb * weightsA.y + stratum1Albedo.rgb * weightsA.z + stratum2Albedo.rgb * weightsA.w
             + stratum3Albedo.rgb * weightsB.x + stratum4Albedo.rgb * weightsB.y + stratum5Albedo.rgb * weightsB.z + stratum6Albedo.rgb * weightsB.w;
  vec2 atlas = weightsA.x * layerAtlas(position.xy * AlbedoTile[0], vec2(0.0, 0.0), true)
             + weightsA.y * layerAtlas(position.xy * AlbedoTile[1], vec2(0.5, 0.0), true)
             + weightsA.z * layerAtlas(position.xy * AlbedoTile[2], vec2(0.0, 0.5), true)
             + weightsA.w * layerAtlas(position.xy * AlbedoTile[3], vec2(0.5, 0.5), true)
             + weightsB.x * layerAtlas(position.xy * AlbedoTile[4], vec2(0.0, 0.0), false)
             + weightsB.y * layerAtlas(position.xy * AlbedoTile[5], vec2(0.5, 0.0), false)
             + weightsB.z * layerAtlas(position.xy * AlbedoTile[6], vec2(0.0, 0.5), false)
             + weightsB.w * layerAtlas(position.xy * AlbedoTile[7], vec2(0.5, 0.5), false);
  albedo.a = atlas.x;
  albedo.rgb = blendMacrotexture4(position.xy, MACRO, albedo.rgb, atlas.y);
  float waterDepth = ALB(8, position.xy).r;
  return vec4(applyPbrShading(waterDepth, albedo, normal, mask1.w), 0.01);
}
`;

const FAMILIES = {
  TTERRAIN: TTERRAIN,
  TGLOW: TGLOW,
  TTERRAINXP: TTERRAINXP,
  T000: T000,
  T001: T001,
  T100: BLENDING + T100,
  T200: BLENDING + T200,
  T301: BLENDING + T301,
  T400: BLENDING + T400,
} as const;

export interface TerrainTechnique {
  family: keyof typeof FAMILIES;
  defines: string[];
  /** The map asks for something this has no port of, and gets the usual one. */
  substitute: boolean;
}

export function techniqueFor(name: string): TerrainTechnique {
  const plain = (family: TerrainTechnique["family"], defines: string[] = []) => ({ family, defines, substitute: false });
  if (name === "TTerrain") return plain("TTERRAIN");
  if (name === "TTerrainXP") return plain("TTERRAINXP");
  if (name === "TTerrainXPExt") return plain("T000", ["HALF_RANGE"]);
  if (name === "TTerrainGlow") return plain("TGLOW");
  if (name === "Terrain301") return plain("T301");
  const [, hundreds, half, macro, sides] = /^Terrain([0124])([05])([012])([BT]?)$/.exec(name) ?? [];
  const defines = [
    `MACRO ${macro}`,
    ...(half === "5" ? ["HALF_RANGE"] : []),
    ...(sides === "T" ? ["TRIPLANAR"] : []),
    ...(sides === "B" ? ["BIPLANAR"] : []),
  ];
  if (hundreds === "0" && macro !== "2" && !sides) return plain(macro === "0" ? "T000" : "T001", defines);
  if (hundreds === "1" && sides !== "T") return plain("T100", defines);
  if (hundreds === "2") return plain("T200", defines);
  if (hundreds === "4" && half === "0" && sides !== "B") return plain("T400", defines);
  return { family: "TTERRAINXP", defines: [], substitute: true };
}

/** The strata's normals in red and green, the ground's slope in blue and alpha. */
export const terrainNormals = (family: TerrainTechnique["family"]): string => /* glsl */ `
${GROUND_GLSL}${FAMILIES[family]}
uniform sampler2D HeightNormals;
uniform vec2 HeightNormalsSpan;     // the map, in ogrids
out vec4 outColor;

// TerrainBasisPSBiCubic: a cubic B-spline out of four filtered reads
vec4 bicubic(sampler2D source, vec2 uv) {
  vec2 size = vec2(textureSize(source, 0));
  vec2 at = uv * size - 0.5;
  vec2 a = fract(at);
  vec2 i = floor(at);
  vec2 w0 = (1.0 - a) * (1.0 - a) * (1.0 - a) / 6.0;
  vec2 w1 = (3.0 * a * a * a - 6.0 * a * a + 4.0) / 6.0;
  vec2 w3 = a * a * a / 6.0;
  vec2 g1 = 1.0 - w0 - w1;
  vec2 low = (i - 0.5 + w1 / (w0 + w1)) / size;
  vec2 high = (i + 1.5 + w3 / g1) / size;
  return mix(
    mix(texture(source, low), texture(source, vec2(high.x, low.y)), g1.x),
    mix(texture(source, vec2(low.x, high.y)), texture(source, high), g1.x),
    g1.y);
}

void main() {
  vec2 slope = UseMapNormalFromTexture()
    ? texture(NormalInfo, vFa.xz * TerrainScale).ag
    : bicubic(HeightNormals, vFa.xz / HeightNormalsSpan).rg;
  outColor = vec4(normalsPS().xy * 0.5 + 0.5, slope);
}
`;

/** The lit ground, over the normals in `NormalBuffer`. */
export const terrainColour = (family: TerrainTechnique["family"]): string => /* glsl */ `
${GROUND_GLSL}${FOG_GLSL}${FAMILIES[family]}
out vec4 outColor;
void main() {
  outColor = albedoPS(screenNormal());
  outColor.rgb = fogged(outColor.rgb, vDepth);
}
`;
