// What the shaders of the ground and of the decals on it share: the light, the
// water's colour over what lies beneath it, and the distance fog.
//
// Ported line by line from FAForever/fa's `effects/terrain.fx` and
// `effects/frame.fx`, by way of ForgeMapToolkit's port of them. The names are
// the game's, so the two can be read side by side.

export const GROUND_GLSL = /* glsl */ `
uniform sampler2DArray AlbedoArray;   // strata 0 to 6
uniform sampler2DArray NormalArray;   // lower, strata 0 to 6
uniform sampler2D AlbedoLower;
uniform sampler2D AlbedoInfo;         // stratum 7, on newer maps about the whole map
uniform sampler2D AlbedoUpper;
uniform sampler2D NormalInfo;         // stratum 7
uniform sampler2D UtilitySamplerA;
uniform sampler2D UtilitySamplerB;
uniform sampler2D UtilitySamplerC;
uniform sampler2D WaterRampSampler;
uniform sampler2D NormalBuffer;       // the ground's normals as seen on the screen
uniform sampler2D ShadowSampler;

uniform vec2  AlbedoTile[10];         // the map's sides / albedo scale
uniform vec2  NormalTile[9];          // the map's sides / normal scale
uniform vec2  TerrainScale;           // 1 / the map's sides
uniform mat4  ShadowMatrix;
uniform bool  ShadowsEnabled;
uniform float Time;                   // in game ticks

uniform vec3  CameraPosition;
uniform float LightingMultiplier;
uniform vec3  SunDirection;
uniform vec3  SunAmbience;
uniform vec3  SunColor;
uniform vec3  ShadowFillColor;
uniform vec4  SpecularColor;
uniform float WaterElevation;

in vec3 vFa;                          // position in the world
in float vDepth;                      // how far in front of the camera

vec4 ALB(int layer, vec2 uv) {
  if (layer == 0) return texture(AlbedoLower, uv);
  if (layer == 8) return texture(AlbedoInfo, uv);
  if (layer == 9) return texture(AlbedoUpper, uv);
  return texture(AlbedoArray, vec3(uv, float(layer - 1)));
}
vec4 NRM(int layer, vec2 uv) {
  if (layer == 8) return texture(NormalInfo, uv);
  return texture(NormalArray, vec3(uv, float(layer)));
}

#define LOWER 0

// ComputeShadow, with the sampler's white border
float sunShadow() {
  if (!ShadowsEnabled) return 1.0;
  vec2 uv = (ShadowMatrix * vec4(vFa, 1.0)).xy * 0.5 + 0.5;
  if (uv.x < 0.0 || uv.y < 0.0 || uv.x > 1.0 || uv.y > 1.0) return 1.0;
  return texture(ShadowSampler, uv).g;
}

const float PI = 3.14159265359;
float saturate(float x) { return clamp(x, 0.0, 1.0); }
vec2  saturate(vec2 x)  { return clamp(x, 0.0, 1.0); }
vec3  saturate(vec3 x)  { return clamp(x, 0.0, 1.0); }
vec4  saturate(vec4 x)  { return clamp(x, 0.0, 1.0); }

bool ShaderUsesTerrainInfoTexture() { return AlbedoTile[8].x < 1.0; }
bool UseMapNormalFromTexture()      { return NormalTile[8].x < 1.0; }
bool MapUsesAdvancedWater()         { return LightingMultiplier > 2.1; }

// HLSL mul(p, M) and mul(M, v) for M = float2x2(float2(c, -s), float2(s, c))
vec2 mulRow(vec2 p, float c, float s) { return vec2(p.x * c + p.y * s, -p.x * s + p.y * c); }
vec2 mulCol(float c, float s, vec2 v) { return vec2(c * v.x - s * v.y, s * v.x + c * v.y); }

vec3 ApplyWaterColor(vec3 viewDirection, float terrainHeight, float waterDepth, vec3 color) {
  if (waterDepth > 0.0) {
    float opacity = saturate(smoothstep(10.0, 200.0, CameraPosition.y - WaterElevation) + step(terrainHeight, WaterElevation));
    if (MapUsesAdvancedWater()) {
      vec3 up = vec3(0.0, 1.0, 0.0);
      float oneOverCosV = 1.0 / max(dot(up, normalize(viewDirection)), 0.0001);
      float waterAbsorption = 1.0 - exp(-waterDepth * (2.0 + oneOverCosV));
      color *= 1.0 - waterAbsorption * opacity;
      vec4 waterColor = texture(WaterRampSampler, vec2(waterAbsorption, 0.5));
      color = mix(color, waterColor.rgb, waterAbsorption * opacity);
    } else {
      vec4 waterColor = texture(WaterRampSampler, vec2(waterDepth, 0.5));
      color = mix(color, waterColor.rgb, waterColor.a * opacity);
    }
  }
  return color;
}

// legacy lighting (TTerrain)
vec4 CalculateLighting(vec3 inNormal, vec3 worldTerrain, vec3 inAlbedo, float specAmount, float waterDepth, bool inShadows) {
  vec4 color = vec4(0.0);
  float shadow = inShadows ? sunShadow() : 1.0;
  float ambientOcclusion = 1.0;
  if (ShaderUsesTerrainInfoTexture()) {
    vec4 terrainInfo = ALB(8, TerrainScale * worldTerrain.xy);
    shadow *= terrainInfo.a;
    ambientOcclusion = terrainInfo.g;
  }
  vec3 viewDirection = normalize(worldTerrain.xzy - CameraPosition);
  float SunDotNormal = dot(SunDirection, inNormal);
  vec3 R = SunDirection - 2.0 * SunDotNormal * inNormal;
  float specular = pow(saturate(dot(R, viewDirection)), 80.0) * SpecularColor.x * specAmount;
  vec3 light = SunColor * saturate(SunDotNormal) * shadow + SunAmbience * ambientOcclusion + specular;
  light = LightingMultiplier * light + ShadowFillColor * (1.0 - light);
  color.rgb = light * inAlbedo;
  color.rgb = ApplyWaterColor(-viewDirection, worldTerrain.z, waterDepth, color.rgb);
  color.a = 0.01 + (specular * SpecularColor.w);
  return color;
}

vec3 FresnelSchlick(float hDotN, vec3 F0) { return F0 + (1.0 - F0) * pow(1.0 - hDotN, 5.0); }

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
  return nDotV / (nDotV * (1.0 - k) + k);
}

float GeometrySmith(vec3 n, float nDotV, vec3 l, float roughness) {
  float nDotL = max(dot(n, l), 0.0);
  return GeometrySchlick(nDotL, roughness) * GeometrySchlick(nDotV, roughness);
}

vec3 viewDir() { return normalize(vFa - CameraPosition); }   // inV.mViewDirection

vec3 PBR(vec3 albedo, vec3 n, float roughness, float waterDepth) {
  float shadow = sunShadow();
  float ambientOcclusion = 1.0;
  if (ShaderUsesTerrainInfoTexture()) {
    vec4 terrainInfo = ALB(8, TerrainScale * vFa.xz);
    shadow *= terrainInfo.a;
    ambientOcclusion = terrainInfo.g;
  }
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
  vec3 numerator = PI * NDF * G * F;
  float denominator = 4.0 * nDotV * nDotL + 0.0001;
  vec3 reflected = numerator / denominator;

  vec3 kD = vec3(1.0) - F;
  vec3 refracted = kD * albedo;
  vec3 irradiance = sunLight * nDotL;
  vec3 color = (refracted + reflected) * irradiance;

  vec3 shadowColor = (1.0 - (SunColor * shadow * nDotL + SunAmbience)) * ShadowFillColor;
  vec3 ambient = SunAmbience * ambientOcclusion * LightingMultiplier + shadowColor;
  color += albedo * ambient;
  return color;
}

vec3 applyPbrShading(float waterDepth, vec4 albedo, vec3 normal, float roughnessVariation) {
  float roughness = saturate(albedo.a * roughnessVariation * 2.0 + 0.01);
  vec3 color = PBR(albedo.rgb, normal, roughness, waterDepth);
  color = ApplyWaterColor(-1.0 * viewDir(), vFa.y, waterDepth, color);
  return color;
}

// frame.fx BasisPS: the tangent-space normal in red and green turned onto the
// ground's own slope in blue and alpha
vec3 screenNormal() {
  vec4 raw = texelFetch(NormalBuffer, ivec2(gl_FragCoord.xy), 0) * 2.0 - 1.0;
  vec3 tangentNormal = vec3(raw.x, sqrt(max(1.0 - dot(raw.xy, raw.xy), 0.0)), raw.y);
  vec3 baseNormal = vec3(raw.z, sqrt(max(1.0 - dot(raw.zw, raw.zw), 0.0)), raw.w);
  vec3 h = normalize(baseNormal + vec3(0.0, 1.0, 0.0));
  vec3 mterm = vec3(-2.0, 2.0, -2.0);
  vec3 xaxis = h.xxx * h.xyz * mterm + vec3(1.0, 0.0, 0.0);
  vec3 zaxis = h.zzz * h.xyz * mterm + vec3(0.0, 0.0, 1.0);
  return normalize(vec3(dot(tangentNormal, xaxis), dot(tangentNormal, baseNormal), dot(tangentNormal, zaxis)));
}
`;

/**
 * The engine's distance fog. Direct3D mixes it in after a pixel shader has run,
 * so it belongs to the ground, its decals, the props and the water alike.
 */
export const FOG_GLSL = /* glsl */ `
uniform vec3 FogColor;
uniform float FogStart;
uniform float FogEnd;
vec3 fogged(vec3 color, float depth) {
  if (FogEnd <= FogStart) return color;
  return mix(FogColor, color, clamp((FogEnd - depth) / (FogEnd - FogStart), 0.0, 1.0));
}
`;
