// The ground: its heights as a texture, the squares of it that are in view,
// and the textures of its layers. Every pass over the ground goes through
// `Ground.draw`, with the program that pass uses.

import type { Assets } from "./assets";
import { parseDds } from "./dds";
import { emptyTexture, plainTexture, Program, sample, uploadDds, type Gl, type Texture, type UniformValue } from "./gl";
import { boxVisible, type Plane } from "./math";
import type { MapScene, SceneData } from "./scene";
import { HEIGHT_NORMALS, SCREEN_VERTEX, WATER_MAP } from "./shaders/ground";

/** Quads along the side of one square. */
export const SQUARE = 16;
const COARSEST_STEP = 8;
/** An ogrid narrower than this many pixels does not need corners of its own. */
const PIXELS_PER_QUAD = 1.5;
const LARGEST_LAYER = 2048;

/** The lowest and highest point of each square, for one step. */
interface Extents {
  across: number;
  down: number;
  low: Float32Array;
  high: Float32Array;
}

export class Ground {
  readonly heights: WebGLTexture;
  readonly low: number;
  readonly high: number;
  /** Where the water ends up in the shaders: far below where there is none. */
  readonly waterElevation: number;
  readonly abyssElevation: number;
  private readonly extents = new Map<number, Extents>();
  private readonly vertices: WebGLVertexArrayObject;
  private readonly origins: WebGLBuffer;
  private readonly corners: WebGLBuffer;
  private readonly indices: WebGLBuffer;
  private readonly skirt: { vertices: WebGLVertexArrayObject; count: number };
  private readonly heightNormals: WebGLTexture;
  readonly waterMap: WebGLTexture;
  private layers: Record<string, UniformValue> = {};
  private squares = 0;
  step = 1;

  constructor(private readonly gl: Gl, private readonly scene: MapScene, private readonly data: SceneData) {
    const { width, height, water } = scene;
    this.waterElevation = water.present ? water.elevation : -10000;
    this.abyssElevation = water.present ? water.elevationAbyss : -10000;

    this.heights = emptyTexture(gl, gl.R16UI, width + 1, height + 1, gl.NEAREST);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 2);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, width + 1, height + 1, gl.RED_INTEGER, gl.UNSIGNED_SHORT, data.heights);
    const finest = this.extentsAt(1);
    this.low = finest.low.reduce((a, b) => Math.min(a, b), Infinity);
    this.high = finest.high.reduce((a, b) => Math.max(a, b), -Infinity);

    this.corners = gl.createBuffer();
    this.indices = gl.createBuffer();
    this.origins = gl.createBuffer();
    this.vertices = gl.createVertexArray();
    gl.bindVertexArray(this.vertices);
    this.fillSquare();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.origins);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 0, 0);
    gl.vertexAttribDivisor(1, 1);
    gl.bindVertexArray(null);
    this.skirt = this.makeSkirt();

    this.heightNormals = this.compute(HEIGHT_NORMALS, "height-normals", width, height, {});
    const bytes = (block: Uint8Array) => {
      const texture = emptyTexture(gl, gl.R8, width / 2, height / 2, gl.NEAREST);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, width / 2, height / 2, gl.RED, gl.UNSIGNED_BYTE, block);
      return texture;
    };
    const [foam, flatness] = [bytes(data.foam), bytes(data.flatness)];
    this.waterMap = this.compute(WATER_MAP, "water-map", width / 2, height / 2, {
      Foam: foam,
      Flatness: flatness,
      WaterElevation: this.waterElevation,
      AbyssElevation: this.abyssElevation,
      HasWater: water.present,
    });
    gl.deleteTexture(foam);
    gl.deleteTexture(flatness);
  }

  /** The corners and triangles of a square, for the vertex array that is bound. */
  fillSquare() {
    const { gl } = this;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.corners);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.indices);
    if (gl.getBufferParameter(gl.ARRAY_BUFFER, gl.BUFFER_SIZE) === 0) {
      const side = SQUARE + 1;
      const corners = new Float32Array(side * side * 2);
      for (let i = 0; i < side * side; i++) corners.set([i % side, Math.floor(i / side)], i * 2);
      gl.bufferData(gl.ARRAY_BUFFER, corners, gl.STATIC_DRAW);
      const indices: number[] = [];
      for (let z = 0; z < SQUARE; z++) {
        for (let x = 0; x < SQUARE; x++) {
          const at = z * side + x;
          indices.push(at, at + side, at + 1, at + 1, at + side, at + side + 1);
        }
      }
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array(indices), gl.STATIC_DRAW);
    }
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  }

  /** One of the pictures the engine works out from the heights. */
  private compute(shader: string, name: string, width: number, height: number, values: Record<string, UniformValue>): WebGLTexture {
    const { gl } = this;
    const texture = emptyTexture(gl, gl.RGBA8, width, height, gl.LINEAR);
    const frame = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, frame);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
    gl.viewport(0, 0, width, height);
    new Program(gl, name, SCREEN_VERTEX, shader).use({ ...values, Heights: this.heights, HeightScale: this.scene.heightScale });
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.deleteFramebuffer(frame);
    return texture;
  }

  heightAt(x: number, z: number): number {
    const { width, height, heightScale } = this.scene;
    const cx = Math.min(width, Math.max(0, Math.round(x)));
    const cz = Math.min(height, Math.max(0, Math.round(z)));
    return this.data.heights[cz * (width + 1) + cx] * heightScale;
  }

  /** Coarser where an ogrid is hardly wider than a pixel. */
  chooseStep(ogridsAcross: number, pixelsAcross: number) {
    let step = 1;
    while (step < COARSEST_STEP && (pixelsAcross / ogridsAcross) * step < PIXELS_PER_QUAD) step *= 2;
    this.step = step;
  }

  extentsAt(step: number): Extents {
    const known = this.extents.get(step);
    if (known) return known;
    const { width, height, heightScale } = this.scene;
    const span = SQUARE * step;
    const [across, down] = [Math.ceil(width / span), Math.ceil(height / span)];
    const low = new Float32Array(across * down).fill(Infinity);
    const high = new Float32Array(across * down).fill(-Infinity);
    for (let square = 0; square < across * down; square++) {
      const [x0, z0] = [(square % across) * span, Math.floor(square / across) * span];
      for (let z = z0; z <= Math.min(height, z0 + span); z++) {
        for (let x = x0; x <= Math.min(width, x0 + span); x++) {
          const y = this.data.heights[z * (width + 1) + x] * heightScale;
          if (y < low[square]) low[square] = y;
          if (y > high[square]) high[square] = y;
        }
      }
    }
    const extents = { across, down, low, high };
    this.extents.set(step, extents);
    return extents;
  }

  /** Decide which squares `draw` draws. */
  look(planes: Plane[]) {
    const { gl, step } = this;
    const { across, down, low, high } = this.extentsAt(step);
    const span = SQUARE * step;
    const origins: number[] = [];
    for (let square = 0; square < across * down; square++) {
      const [x, z] = [(square % across) * span, Math.floor(square / across) * span];
      if (boxVisible(planes, [x, low[square], z], [x + span, high[square], z + span])) origins.push(x, z);
    }
    this.squares = origins.length / 2;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.origins);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(origins), gl.DYNAMIC_DRAW);
  }

  /** With the program in use. */
  draw(program: Program) {
    const { gl } = this;
    program.set({ Heights: this.heights, HeightScale: this.scene.heightScale, Step: this.step });
    gl.bindVertexArray(this.vertices);
    gl.drawElementsInstanced(gl.TRIANGLES, SQUARE * SQUARE * 6, gl.UNSIGNED_SHORT, 0, this.squares);
    gl.bindVertexArray(null);
  }

  drawSkirt() {
    const { gl } = this;
    gl.bindVertexArray(this.skirt.vertices);
    gl.drawArrays(gl.TRIANGLES, 0, this.skirt.count);
    gl.bindVertexArray(null);
  }

  /** From the map's edge straight down to its lowest point. */
  private makeSkirt() {
    const { gl } = this;
    const { width, height } = this.scene;
    const edge: [number, number][] = [];
    for (let x = 0; x < width; x++) edge.push([x, 0]);
    for (let z = 0; z < height; z++) edge.push([width, z]);
    for (let x = width; x > 0; x--) edge.push([x, height]);
    for (let z = height; z > 0; z--) edge.push([0, z]);
    const corners = edge.flatMap(([x, z], i) => {
      const [nx, nz] = edge[(i + 1) % edge.length];
      const [y, ny] = [this.heightAt(x, z), this.heightAt(nx, nz)];
      return [x, y, z, nx, ny, nz, x, this.low, z, nx, ny, nz, nx, this.low, nz, x, this.low, z];
    });
    const vertices = gl.createVertexArray();
    gl.bindVertexArray(vertices);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(corners), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);
    gl.bindVertexArray(null);
    return { vertices, count: corners.length / 3 };
  }

  /** Every texture the layers need. */
  static texturePaths(scene: MapScene): string[] {
    return [...scene.albedo, ...scene.normals].map((layer) => layer.texture);
  }

  /** Put the layers together, once their textures are there. */
  takeLayers(assets: Assets) {
    const { gl, scene, data } = this;
    const { width, height, albedo, normals } = scene;
    const black = plainTexture(gl, [0, 0, 0, 255]);
    const clear = plainTexture(gl, [0, 0, 0, 0]);
    const flat = plainTexture(gl, [128, 128, 255, 128]);
    const mask = (file: Uint8Array) => {
      const image = parseDds(file);
      return (image ? uploadDds(gl, image, "clamp") : clear).texture;
    };
    const tiles = (layers: typeof albedo) => layers.flatMap(({ scale }) => {
      const size = scale || 1;
      return [width / size, height / size];
    });
    this.layers = {
      AlbedoArray: this.stack(albedo.slice(1, 8).map((layer) => assets.texture(layer.texture) ?? black)),
      NormalArray: this.stack(normals.slice(0, 8).map((layer) => assets.texture(layer.texture) ?? flat)),
      AlbedoLower: (assets.texture(albedo[0].texture) ?? black).texture,
      AlbedoInfo: (assets.texture(albedo[8].texture) ?? black).texture,
      AlbedoUpper: (assets.texture(albedo[9].texture) ?? clear).texture,
      NormalInfo: (assets.texture(normals[8].texture) ?? flat).texture,
      UtilitySamplerA: mask(data.maskLow),
      UtilitySamplerB: mask(data.maskHigh),
      UtilitySamplerC: this.waterMap,
      HeightNormals: this.heightNormals,
      HeightNormalsSpan: [width, height],
      AlbedoTile: new Float32Array(tiles(albedo)),
      NormalTile: new Float32Array(tiles(normals)),
      TerrainScale: [1 / width, 1 / height],
      WaterElevation: this.waterElevation,
    };
  }

  get uniforms(): Record<string, UniformValue> {
    return this.layers;
  }

  /**
   * One array out of several textures, because a shader may read only sixteen
   * and a map has more. Each level is filled from the same level of the
   * texture itself, so the smaller copies stay the ones its author made.
   */
  private stack(textures: Texture[]): WebGLTexture {
    const { gl } = this;
    const side = Math.min(LARGEST_LAYER, Math.max(4, ...textures.map((t) => Math.max(t.width, t.height))));
    const levels = Math.floor(Math.log2(side)) + 1;
    const array = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, array);
    gl.texStorage3D(gl.TEXTURE_2D_ARRAY, levels, gl.RGBA8, side, side, textures.length);
    sample(gl, gl.TEXTURE_2D_ARRAY, gl.LINEAR_MIPMAP_LINEAR, "repeat");
    const copy = new Program(gl, "layer-copy", SCREEN_VERTEX, `
      uniform sampler2D Source;
      uniform float Level;
      in vec2 vUv;
      out vec4 outColor;
      void main() { outColor = textureLod(Source, vUv, Level); }
    `).use();
    const frame = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, frame);
    textures.forEach((texture, layer) => {
      const difference = Math.log2(side / Math.max(texture.width, texture.height));
      for (let level = 0; level < levels; level++) {
        gl.framebufferTextureLayer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, array, level, layer);
        gl.viewport(0, 0, Math.max(1, side >> level), Math.max(1, side >> level));
        copy.set({ Source: texture.texture, Level: Math.max(0, level - difference) });
        gl.drawArrays(gl.TRIANGLES, 0, 3);
      }
    });
    gl.deleteFramebuffer(frame);
    return array;
  }
}
