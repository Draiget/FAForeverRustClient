// Draws an installed map the way the game does, pass by pass in the order
// `WRenViewport` of the engine has them: the sky, the ground's normals with
// the decals' over them, the shadow map, the lit ground and its decals, the
// props, the water over a copy of all that, and the glow on top.

import { Assets } from "./assets";
import { OrbitCamera, type CameraView } from "./camera";
import { DECAL_MASK, Decals, type DecalPass } from "./decals";
import { colourTarget, plainTexture, Program, type Gl, type Target, type UniformValue } from "./gl";
import { Ground } from "./ground";
import { BRDF_LOOKUP, Props } from "./props";
import { unpackSceneData, type MapScene, type MapSource } from "./scene";
import { DECAL_NORMALS, decalColour } from "./shaders/decals";
import { FOG_GLSL } from "./shaders/common";
import { GROUND_VERTEX, SCREEN_VERTEX, SKIRT_VERTEX } from "./shaders/ground";
import { ADD_GLOW, BLUR_GLOW, COPY_GLOW } from "./shaders/post";
import { techniqueFor, terrainColour, terrainNormals } from "./shaders/terrain";
import { WATER_FRAGMENT, WATER_MASK_FRAGMENT, WATER_VERTEX } from "./shaders/water";
import { lightView, ShadowMap, type LightView } from "./shadow";
import { Sky, skyOf } from "./sky";

const TICKS_PER_SECOND = 10;
const SAMPLES = 4;
/** `fog_OffsetMultiplier`: the fog keeps its distance from the camera. */
const FOG_OFFSET = 1.01;
/** `Rasterizer_Bias_Decal`, -0.00001 of a depth between 0 and 1, and some slope. */
const DECAL_BIAS = -168;

/** What the reader can switch off. */
export interface Shown {
  water: boolean;
  decals: boolean;
  props: boolean;
  shadows: boolean;
  fog: boolean;
  sky: boolean;
  glow: boolean;
}

export const EVERYTHING: Shown = {
  water: true, decals: true, props: true, shadows: true, fog: true, sky: true, glow: true,
};

/** The page or the graphics card has no WebGL 2. */
export class NoWebGl extends Error {}

/** The graphics card took its textures back, as it does when its driver restarts. */
export class PictureLost extends Error {}

export class MapRenderer {
  shown: Shown = EVERYTHING;
  /** The map asks for a ground shader there is no port of. */
  substitute = false;
  private readonly gl: Gl;
  private readonly assets: Assets;
  private stopped = false;
  private world: World | null = null;
  private request = 0;
  private stale = true;

  constructor(private readonly canvas: HTMLCanvasElement, private readonly source: MapSource) {
    const gl = canvas.getContext("webgl2", { alpha: false, antialias: false, powerPreference: "high-performance" });
    if (!gl) throw new NoWebGl("webgl2");
    this.gl = gl;
    this.assets = new Assets(gl, source);
  }

  /**
   * Calls `progress(true)` once the ground is on the screen and only the
   * decals and props are still to come, `progress(false)` when they are there.
   */
  async start(progress: (loading: boolean) => void): Promise<void> {
    const { gl, assets, source } = this;
    const stopped = () => this.stopped;
    const [raw, answer] = await Promise.all([source.scene(), source.data()]);
    if (this.stopped) return;
    // The shell never sends a number that is not finite.
    const scene = raw as MapScene;
    const data = unpackSceneData(answer);
    const ground = new Ground(gl, scene, data);
    const sky = skyOf(scene, ground.low, ground.high);
    const skyPaths = Sky.texturePaths(sky);
    const { water } = scene;
    await assets.load([water.ramp, DECAL_MASK, BRDF_LOOKUP, ...skyPaths.clamped], true, stopped);
    await assets.load([
      ...Ground.texturePaths(scene), ...skyPaths.repeated, water.cube,
      ...water.waves.map((wave) => wave.texture), ...scene.environmentCubes.map((cube) => cube.texture),
    ], false, stopped);
    if (this.stopped) return;
    ground.takeLayers(assets);
    this.substitute = techniqueFor(scene.shader).substitute;
    const camera = new OrbitCamera(scene.width, scene.height, ground.heightAt(scene.width / 2, scene.height / 2));
    this.world = new World(gl, scene, ground, assets, camera, new Sky(gl, sky), new Decals(gl, scene, ground), new Props(gl, scene, data));
    this.request = requestAnimationFrame(this.frame);

    progress(true);
    const arrived = () => { this.stale = true; };
    await assets.load(Decals.texturePaths(scene), true, stopped, arrived);
    await assets.load(Props.texturePaths(scene), false, stopped, arrived);
    if (!this.stopped) progress(false);
  }

  get camera(): OrbitCamera | null {
    return this.world?.camera ?? null;
  }

  /** The point of the ground under a place on the canvas, 0 to 1 across and down. */
  groundAt(x: number, y: number): [number, number] | null {
    return this.world?.groundAt(x, y, this.canvas.width / this.canvas.height) ?? null;
  }

  private readonly frame = (now: number) => {
    if (this.stopped) return;
    this.request = requestAnimationFrame(this.frame);
    this.draw(now / 1000);
  };

  draw(seconds: number) {
    const { canvas } = this;
    const ratio = Math.min(2, window.devicePixelRatio || 1);
    const width = Math.max(1, Math.round(canvas.clientWidth * ratio));
    const height = Math.max(1, Math.round(canvas.clientHeight * ratio));
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    this.world?.draw(this.shown, width, height, seconds * TICKS_PER_SECOND, this.stale);
    this.stale = false;
  }

  /** Gives everything back; the canvas cannot be used again. */
  stop() {
    this.stopped = true;
    cancelAnimationFrame(this.request);
    this.gl.getExtension("WEBGL_lose_context")?.loseContext();
  }
}

/** What the frame is drawn into, at the canvas's size. */
interface Targets {
  /** Drawn into with several samples a pixel, then settled into `settled`. */
  frame: WebGLFramebuffer;
  settled: Target;
  normals: Target;
  glow: [Target, Target];
  dispose: () => void;
}

class World {
  private readonly normalsProgram: Program;
  private readonly colourProgram: Program;
  private readonly sunlitProgram: Program;
  private readonly skirtProgram: Program;
  private readonly waterProgram: Program;
  private readonly waterMaskProgram: Program;
  private readonly copyGlow: Program;
  private readonly blurGlow: Program;
  private readonly addGlow: Program;
  private readonly decalPrograms = new Map<DecalPass, Program>();
  private readonly shadow: ShadowMap;
  private readonly surface: WebGLVertexArrayObject;
  private readonly white: WebGLTexture;
  private readonly nothing: WebGLTexture;
  private readonly noCube: WebGLTexture;
  private targets: Targets | null = null;
  private light: LightView | null = null;
  private seen = "";

  constructor(
    private readonly gl: Gl,
    private readonly scene: MapScene,
    private readonly ground: Ground,
    private readonly assets: Assets,
    readonly camera: OrbitCamera,
    private readonly sky: Sky,
    private readonly decals: Decals,
    private readonly props: Props,
  ) {
    const { family, defines } = techniqueFor(scene.shader);
    this.normalsProgram = new Program(gl, "ground-normals", GROUND_VERTEX, terrainNormals(family), defines);
    this.colourProgram = new Program(gl, "ground", GROUND_VERTEX, terrainColour(family), defines);
    this.sunlitProgram = new Program(gl, "ground-shadow", GROUND_VERTEX, `
      out vec4 outColor;
      void main() { outColor = vec4(0.0, 1.0, 0.0, 1.0); }
    `, ["SHADOW"]);
    this.skirtProgram = new Program(gl, "map-edge", SKIRT_VERTEX, `
      ${FOG_GLSL}
      in float vDepth;
      out vec4 outColor;
      void main() { outColor = vec4(fogged(vec3(0.1), vDepth), 1.0); }
    `);
    this.waterProgram = new Program(gl, "water", WATER_VERTEX, WATER_FRAGMENT);
    this.waterMaskProgram = new Program(gl, "water-mask", WATER_VERTEX, WATER_MASK_FRAGMENT);
    this.copyGlow = new Program(gl, "glow-copy", SCREEN_VERTEX, COPY_GLOW);
    this.blurGlow = new Program(gl, "glow-blur", SCREEN_VERTEX, BLUR_GLOW);
    this.addGlow = new Program(gl, "glow", SCREEN_VERTEX, ADD_GLOW);
    this.shadow = new ShadowMap(gl);
    this.white = plainTexture(gl, [255, 255, 255, 255]).texture;
    this.nothing = plainTexture(gl, [0, 0, 0, 0]).texture;
    this.noCube = plainTexture(gl, [0, 0, 0, 255], true).texture;
    this.surface = gl.createVertexArray();
    gl.bindVertexArray(this.surface);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 0, 1, 1, 0, 1, 1]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindVertexArray(null);
  }

  draw(shown: Shown, width: number, height: number, time: number, stale: boolean) {
    const { gl, scene, ground, assets } = this;
    const { target } = this.camera.state;
    // Over water the game looks at its surface, not at the bed.
    this.camera.settle(Math.max(ground.heightAt(target[0], target[2]), scene.water.present ? scene.water.elevation : -Infinity));
    this.camera.clear((x, z) => ground.heightAt(x, z));
    const camera = this.camera.view(width / height);
    const targets = this.targetsFor(width, height);
    this.lookAround(camera, shown, width, stale);
    const { light } = this;

    const fogOn = shown.fog && scene.light.fogEnd > scene.light.fogStart;
    const fog = {
      FogColor: scene.light.fogColour,
      FogStart: fogOn ? scene.light.fogStart + FOG_OFFSET * camera.distance : 0,
      FogEnd: fogOn ? scene.light.fogEnd + FOG_OFFSET * camera.distance : 0,
    };
    const view = { View: camera.view, Projection: camera.projection, Time: time };
    const groundUniforms: Record<string, UniformValue> = {
      ...ground.uniforms,
      ...view,
      ...fog,
      WaterRampSampler: assets.texture(scene.water.ramp)?.texture ?? this.nothing,
      ShadowSampler: light ? this.shadow.ground : this.white,
      ShadowMatrix: light?.matrix ?? camera.view,
      ShadowsEnabled: light !== null,
      CameraPosition: camera.eye,
      LightingMultiplier: scene.light.multiplier,
      SunDirection: scene.light.sunDirection,
      SunAmbience: scene.light.sunAmbience,
      SunColor: scene.light.sunColour,
      ShadowFillColor: scene.light.shadowFill,
      SpecularColor: scene.light.specular,
      HeightScale: scene.heightScale,
    };

    if (light) this.drawShadowMap(light, time, shown.props);

    // The normals, the ground's own and then the decals'.
    gl.bindFramebuffer(gl.FRAMEBUFFER, targets.normals.frame);
    gl.viewport(0, 0, width, height);
    gl.clearColor(0.5, 0.5, 0.5, 0.5);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);
    ground.draw(this.normalsProgram.use(groundUniforms));
    if (shown.decals) this.drawDecals("normals", groundUniforms);

    gl.bindFramebuffer(gl.FRAMEBUFFER, targets.frame);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    if (shown.sky) this.sky.draw(camera, time, assets);

    const lit = { ...groundUniforms, NormalBuffer: targets.normals.colour };
    ground.draw(this.colourProgram.use(lit));
    if (shown.decals) {
      for (const pass of ["glowMask", "albedo", "albedoXP", "glow"] as const) this.drawDecals(pass, lit);
    }
    gl.colorMask(true, true, true, false);
    this.skirtProgram.use({ ...view, ...fog });
    ground.drawSkirt();
    gl.colorMask(true, true, true, true);

    const propUniforms = this.propUniforms(camera, { ...view, ...fog });
    if (shown.props) this.props.draw(false, propUniforms, assets);
    if (shown.water && scene.water.present) {
      this.drawWater(camera, targets, { ...view, ...fog });
      if (shown.decals) this.drawDecals("waterAlbedo", lit);
    }
    if (shown.props) this.props.draw(true, propUniforms, assets);

    this.finish(targets, shown.glow);
  }

  /** Work out again what is in view, if the camera or the map has changed. */
  private lookAround(camera: CameraView, shown: Shown, width: number, stale: boolean) {
    const now = `${camera.viewProjection.join()} ${width} ${shown.shadows}`;
    if (now === this.seen && !stale) return;
    this.seen = now;
    const { ground, scene } = this;
    this.light = shown.shadows
      ? lightView(camera, scene.light.sunDirection, [0, ground.low, 0], [scene.width, ground.high + 8, scene.height])
      : null;
    ground.chooseStep(camera.zoom, width);
    ground.look(camera.planes);
    this.decals.look(camera);
    this.props.look(camera, this.light?.planes ?? null, this.assets);
  }

  private propUniforms(camera: CameraView, shared: Record<string, UniformValue>): Record<string, UniformValue> {
    const { scene, ground, light } = this;
    return {
      ...shared,
      cameraPos: camera.eye,
      surfaceElevation: ground.waterElevation,
      abyssElevation: ground.abyssElevation,
      sunDirection: scene.light.sunDirection,
      sunDiffuse: scene.light.sunColour,
      sunAmbient: scene.light.sunAmbience,
      shadowFill: scene.light.shadowFill,
      lightMultiplier: scene.light.multiplier,
      WaterRampSampler: this.assets.texture(scene.water.ramp)?.texture ?? this.nothing,
      ShadowDepth: light ? this.shadow.depth : this.white,
      ShadowMatrix: light?.matrix ?? camera.view,
      ShadowsEnabled: light !== null,
    };
  }

  private drawShadowMap(light: LightView, time: number, props: boolean) {
    const { gl, ground } = this;
    const view = { View: light.view, Projection: light.projection, Time: time };
    this.shadow.begin();
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);
    if (props) this.props.drawShadows(view, this.assets);
    ground.draw(this.sunlitProgram.use({ ...view, HeightScale: this.scene.heightScale }));
    this.shadow.finish();
  }

  private drawDecals(pass: DecalPass, uniforms: Record<string, UniformValue>) {
    if (!this.decals.has(pass)) return;
    const { gl } = this;
    let program = this.decalPrograms.get(pass);
    if (!program) {
      const fragment = pass === "normals" ? DECAL_NORMALS : decalColour(pass);
      program = new Program(gl, `decal-${pass}`, GROUND_VERTEX, fragment, pass === "waterAlbedo" ? ["DECAL", "ON_WATER"] : ["DECAL"]);
      this.decalPrograms.set(pass, program);
    }
    gl.depthMask(false);
    gl.enable(gl.POLYGON_OFFSET_FILL);
    gl.polygonOffset(0, DECAL_BIAS);
    if (pass === "glowMask") {
      gl.disable(gl.BLEND);
    } else {
      gl.enable(gl.BLEND);
      if (pass === "glow") gl.blendFunc(gl.ONE, gl.ONE);
      else gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      if (pass === "normals") gl.colorMask(true, true, false, false);
      else if (pass === "glow") gl.colorMask(false, false, false, true);
      else gl.colorMask(true, true, true, false);
    }
    this.decals.draw(pass, program.use(uniforms), this.assets, this.nothing);
    gl.colorMask(true, true, true, true);
    gl.disable(gl.BLEND);
    gl.disable(gl.POLYGON_OFFSET_FILL);
    gl.depthMask(true);
  }

  private drawWater(camera: CameraView, targets: Targets, shared: Record<string, UniformValue>) {
    const { gl, scene: { water, width, height }, ground, assets } = this;
    const texture = (path: string) => assets.texture(path)?.texture ?? this.nothing;
    const place = {
      ...shared,
      WaterElevation: water.elevation,
      TerrainScale: [1 / width, 1 / height],
      ViewPosition: camera.eye,
      normalRepeatRate: water.waves.map((wave) => wave.repeat),
      ...Object.fromEntries(water.waves.map((wave, i) => [`normal${i + 1}Movement`, wave.movement])),
    };
    gl.bindVertexArray(this.surface);
    gl.depthMask(false);

    gl.colorMask(false, false, false, true);
    gl.depthFunc(gl.LESS);
    this.waterMaskProgram.use(place);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.colorMask(true, true, true, true);
    gl.depthFunc(gl.LEQUAL);
    this.settle(targets);

    gl.colorMask(true, true, true, false);
    this.waterProgram.use({
      ...place,
      SkySampler: assets.texture(water.cube)?.texture ?? this.noCube,
      ...Object.fromEntries(water.waves.map((wave, i) => [`NormalSampler${i}`, texture(wave.texture)])),
      RefractionSampler: targets.settled.colour,
      UtilitySamplerC: ground.waterMap,
      waterColor: water.surfaceColour,
      waterLerp: water.colourLerp,
      refractionScale: water.refractionScale,
      skyreflectionAmount: water.skyReflection,
      waveCrestThreshold: 1,
      waveCrestColor: [1, 1, 1],
      SunShininess: water.sunShininess,
      SunDirection: water.sunDirection,
      SunColor: water.sunColour.map((part) => part * water.sunReflection),
    });
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.colorMask(true, true, true, true);
    gl.depthMask(true);
    gl.bindVertexArray(null);
  }

  /** One value for each pixel, out of its samples. The frame stays bound. */
  private settle({ frame, settled }: Targets) {
    const { gl } = this;
    const { width, height } = settled;
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, frame);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, settled.frame);
    gl.blitFramebuffer(0, 0, width, height, 0, 0, width, height, gl.COLOR_BUFFER_BIT, gl.NEAREST);
    gl.bindFramebuffer(gl.FRAMEBUFFER, frame);
  }

  private finish(targets: Targets, glowOn: boolean) {
    const { gl } = this;
    const { settled, glow: [first, second] } = targets;
    this.settle(targets);
    gl.disable(gl.DEPTH_TEST);
    const into = (target: Target | null, program: Program, values: Record<string, UniformValue>) => {
      gl.bindFramebuffer(gl.FRAMEBUFFER, target?.frame ?? null);
      gl.viewport(0, 0, target?.width ?? settled.width, target?.height ?? settled.height);
      program.use(values);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    };
    if (glowOn) {
      into(first, this.copyGlow, { Frame: settled.colour, GlowCopyAdd: this.scene.light.bloom });
      for (let round = 0; round < 2; round++) {
        into(second, this.blurGlow, { Frame: first.colour, Texel: [1 / first.width, 0] });
        into(first, this.blurGlow, { Frame: second.colour, Texel: [0, 1 / first.height] });
      }
    }
    into(null, this.addGlow, { Frame: settled.colour, Glow: first.colour, GlowOn: glowOn });
    gl.enable(gl.DEPTH_TEST);
  }

  private targetsFor(width: number, height: number): Targets {
    const known = this.targets;
    if (known && known.settled.width === width && known.settled.height === height) return known;
    known?.dispose();
    const { gl } = this;
    const frame = gl.createFramebuffer();
    const buffers = [gl.RGBA8, gl.DEPTH_COMPONENT24].map((format) => {
      const buffer = gl.createRenderbuffer();
      gl.bindRenderbuffer(gl.RENDERBUFFER, buffer);
      gl.renderbufferStorageMultisample(gl.RENDERBUFFER, SAMPLES, format, width, height);
      return buffer;
    });
    gl.bindFramebuffer(gl.FRAMEBUFFER, frame);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, buffers[0]);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, buffers[1]);
    const [halfWidth, halfHeight] = [Math.max(1, width >> 1), Math.max(1, height >> 1)];
    const settled = colourTarget(gl, width, height, false);
    const normals = colourTarget(gl, width, height, true);
    const glow: [Target, Target] = [colourTarget(gl, halfWidth, halfHeight, false), colourTarget(gl, halfWidth, halfHeight, false)];
    this.targets = {
      frame, settled, normals, glow,
      dispose() {
        gl.deleteFramebuffer(frame);
        buffers.forEach((buffer) => gl.deleteRenderbuffer(buffer));
        [settled, normals, ...glow].forEach((target) => target.dispose());
      },
    };
    return this.targets;
  }

  groundAt(x: number, y: number, aspect: number): [number, number] | null {
    const camera = this.camera.view(aspect);
    const [dx, dy] = [(x * 2 - 1) * camera.slopeX, (1 - y * 2) * camera.slopeY];
    const ray = [0, 1, 2].map((i) => camera.forward[i] + camera.right[i] * dx + camera.up[i] * dy);
    const level = this.camera.state.target[1];
    if (ray[1] >= -0.01) return null;
    const along = (level - camera.eye[1]) / ray[1];
    return [camera.eye[0] + ray[0] * along, camera.eye[2] + ray[2] * along];
  }
}
