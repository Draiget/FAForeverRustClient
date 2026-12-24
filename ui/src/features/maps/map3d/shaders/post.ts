// What happens to a finished frame: its glowing parts are copied into a
// smaller picture, blurred twice and added on top, as in the game's
// `effects/frame.fx`. The blur of the shadow map is from the same file.

export const COPY_GLOW = /* glsl */ `
uniform sampler2D Frame;
uniform float GlowCopyAdd;
in vec2 vUv;
out vec4 outColor;
void main() {
  const float MinimumGlow = 0.02;
  const float GlowCopyScale = 2.0;
  vec4 c = texture(Frame, vUv);
  float a = clamp((c.a - MinimumGlow) * GlowCopyScale + GlowCopyAdd, 0.0, 1.0);
  outColor = vec4(c.rgb * a, a);
}
`;

export const BLUR_GLOW = /* glsl */ `
uniform sampler2D Frame;
uniform vec2 Texel;
in vec2 vUv;
out vec4 outColor;
void main() {
  const float BlurScale = 1.5;
  float w[7] = float[7](0.102734, 0.120985, 0.176033, 0.199471, 0.176033, 0.120985, 0.102734);
  vec4 color = vec4(0.0);
  for (int i = 0; i < 7; i++) color += w[i] * texture(Frame, vUv + Texel * float(i - 3));
  outColor = color * BlurScale;
}
`;

export const ADD_GLOW = /* glsl */ `
uniform sampler2D Frame;
uniform sampler2D Glow;
uniform bool GlowOn;
in vec2 vUv;
out vec4 outColor;
void main() {
  vec3 color = texture(Frame, vUv).rgb;
  if (GlowOn) color += texture(Glow, vUv).rgb;
  outColor = vec4(color, 1.0);
}
`;

/** Five points across, or four pairs of points down. */
export const BLUR_SHADOW = /* glsl */ `
uniform sampler2D Frame;
in vec2 vUv;
out vec4 outColor;
void main() {
  vec2 t = 1.0 / vec2(textureSize(Frame, 0));
  float g = 0.0;
#ifdef DOWN
  g += 2.0 * texture(Frame, vUv + vec2(0.0, -1.5 * t.y)).g;
  g += 6.0 * texture(Frame, vUv + vec2(0.0, -0.5 * t.y)).g;
  g += 6.0 * texture(Frame, vUv + vec2(0.0, 0.5 * t.y)).g;
  g += 2.0 * texture(Frame, vUv + vec2(0.0, 1.5 * t.y)).g;
#else
  g += texture(Frame, vUv + vec2(-2.0 * t.x, 0.0)).g;
  g += 4.0 * texture(Frame, vUv + vec2(-t.x, 0.0)).g;
  g += 6.0 * texture(Frame, vUv).g;
  g += 4.0 * texture(Frame, vUv + vec2(t.x, 0.0)).g;
  g += texture(Frame, vUv + vec2(2.0 * t.x, 0.0)).g;
#endif
  outColor = vec4(0.0, g / 16.0, 0.0, 1.0);
}
`;
