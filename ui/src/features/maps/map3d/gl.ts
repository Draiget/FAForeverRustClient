// The few things every pass of the 3D view does with WebGL: compile a program
// and set its uniforms by name, put a DDS on the graphics card, make a target
// to draw into.

import { decodeDxt, levelSide, type DdsImage } from "./dds";

export type Gl = WebGL2RenderingContext;

export type UniformValue = number | boolean | ArrayLike<number> | WebGLTexture | null;

interface Uniform {
  location: WebGLUniformLocation;
  type: number;
  /** The texture unit of a sampler. */
  unit: number;
}

/** A compiled program. Uniforms the compiler dropped are ignored when set. */
export class Program {
  private readonly program: WebGLProgram;
  private readonly uniforms = new Map<string, Uniform>();

  constructor(private readonly gl: Gl, name: string, vertex: string, fragment: string, defines: readonly string[] = []) {
    const head = `#version 300 es\n${defines.map((define) => `#define ${define}\n`).join("")}
precision highp float;\nprecision highp int;\nprecision highp sampler2D;
precision highp sampler2DArray;\nprecision highp samplerCube;\nprecision highp usampler2D;\n`;
    const program = gl.createProgram();
    const shaders = ([[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]] as const).map(([type, source]) => {
      const shader = gl.createShader(type);
      if (!shader) throw new Error("createShader");
      gl.shaderSource(shader, head + source);
      gl.compileShader(shader);
      gl.attachShader(program, shader);
      return shader;
    });
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      const reasons = [...shaders.map((shader) => gl.getShaderInfoLog(shader)), gl.getProgramInfoLog(program)];
      gl.deleteProgram(program);
      throw new Error(`the ${name} shader does not compile: ${reasons.filter(Boolean).join("\n")}`);
    }
    shaders.forEach((shader) => gl.deleteShader(shader));
    this.program = program;

    gl.useProgram(program);
    let units = 0;
    const count = gl.getProgramParameter(program, gl.ACTIVE_UNIFORMS) as number;
    for (let i = 0; i < count; i++) {
      const info = gl.getActiveUniform(program, i);
      const location = info && gl.getUniformLocation(program, info.name);
      if (!info || !location) continue;
      const sampler = isSampler(gl, info.type);
      if (sampler) gl.uniform1i(location, units);
      this.uniforms.set(info.name.replace(/\[0\]$/, ""), { location, type: info.type, unit: sampler ? units++ : -1 });
    }
  }

  use(values: Record<string, UniformValue> = {}): this {
    this.gl.useProgram(this.program);
    return this.set(values);
  }

  /** For the program in use. */
  set(values: Record<string, UniformValue>): this {
    const { gl } = this;
    for (const name in values) {
      const uniform = this.uniforms.get(name);
      if (!uniform) continue;
      const value = values[name];
      const { location, type, unit } = uniform;
      if (unit >= 0) {
        gl.activeTexture(gl.TEXTURE0 + unit);
        gl.bindTexture(samplerTarget(gl, type), value);
      } else if (typeof value === "number") {
        if (type === gl.INT) gl.uniform1i(location, value);
        else gl.uniform1f(location, value);
      } else if (typeof value === "boolean") {
        gl.uniform1i(location, value ? 1 : 0);
      } else {
        const list = value as Float32Array;
        if (type === gl.FLOAT_MAT4) gl.uniformMatrix4fv(location, false, list);
        else if (type === gl.FLOAT_VEC4) gl.uniform4fv(location, list);
        else if (type === gl.FLOAT_VEC3) gl.uniform3fv(location, list);
        else if (type === gl.FLOAT_VEC2) gl.uniform2fv(location, list);
        else gl.uniform1fv(location, list);
      }
    }
    return this;
  }
}

function samplerTarget(gl: Gl, type: number): number {
  if (type === gl.SAMPLER_CUBE) return gl.TEXTURE_CUBE_MAP;
  if (type === gl.SAMPLER_2D_ARRAY) return gl.TEXTURE_2D_ARRAY;
  return gl.TEXTURE_2D;
}

function isSampler(gl: Gl, type: number): boolean {
  const samplers: number[] = [gl.SAMPLER_2D, gl.SAMPLER_CUBE, gl.SAMPLER_2D_ARRAY, gl.UNSIGNED_INT_SAMPLER_2D];
  return samplers.includes(type);
}

export interface Texture {
  texture: WebGLTexture;
  width: number;
  height: number;
  levels: number;
}

/** A DDS on the graphics card, with smaller copies made where it has none. */
export function uploadDds(gl: Gl, image: DdsImage, wrap: "repeat" | "clamp"): Texture {
  const cube = image.faces.length === 6;
  const target = cube ? gl.TEXTURE_CUBE_MAP : gl.TEXTURE_2D;
  const texture = gl.createTexture();
  gl.bindTexture(target, texture);
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
  const full = Math.floor(Math.log2(Math.max(image.width, image.height))) + 1;
  const given = image.faces[0].length;
  const s3tc = gl.getExtension("WEBGL_compressed_texture_s3tc");
  // The card takes blocks only as whole ones, and cannot shrink them itself.
  const native = image.format !== "rgba" && s3tc !== null
    && image.width % 4 === 0 && image.height % 4 === 0 && (given > 1 || full === 1);
  image.faces.forEach((levels, face) => {
    const to = cube ? gl.TEXTURE_CUBE_MAP_POSITIVE_X + face : gl.TEXTURE_2D;
    levels.forEach((data, level) => {
      const [w, h] = [levelSide(image.width, level), levelSide(image.height, level)];
      if (native) {
        const format = image.format === "dxt1"
          ? s3tc.COMPRESSED_RGBA_S3TC_DXT1_EXT
          : image.format === "dxt3" ? s3tc.COMPRESSED_RGBA_S3TC_DXT3_EXT : s3tc.COMPRESSED_RGBA_S3TC_DXT5_EXT;
        gl.compressedTexImage2D(to, level, format, w, h, 0, data);
      } else {
        const pixels = image.format === "rgba" ? data : decodeDxt(data, w, h, image.format);
        gl.texImage2D(to, level, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
      }
    });
  });
  let levels = given;
  if (given === 1 && full > 1) {
    gl.generateMipmap(target);
    levels = full;
  }
  gl.texParameteri(target, gl.TEXTURE_MAX_LEVEL, levels - 1);
  sample(gl, target, levels > 1 ? gl.LINEAR_MIPMAP_LINEAR : gl.LINEAR, cube ? "clamp" : wrap);
  return { texture, width: image.width, height: image.height, levels };
}

/** How the bound texture is read. */
export function sample(gl: Gl, target: number, filter: number, wrap: "repeat" | "clamp") {
  gl.texParameteri(target, gl.TEXTURE_MIN_FILTER, filter);
  gl.texParameteri(target, gl.TEXTURE_MAG_FILTER, filter === gl.NEAREST ? gl.NEAREST : gl.LINEAR);
  const edge = wrap === "repeat" ? gl.REPEAT : gl.CLAMP_TO_EDGE;
  gl.texParameteri(target, gl.TEXTURE_WRAP_S, edge);
  gl.texParameteri(target, gl.TEXTURE_WRAP_T, edge);
}

/** One pixel, for a texture that is missing. */
export function plainTexture(gl: Gl, rgba: readonly [number, number, number, number], cube = false): Texture {
  const pixel = new Uint8Array(rgba);
  return uploadDds(gl, { width: 1, height: 1, format: "rgba", faces: Array.from({ length: cube ? 6 : 1 }, () => [pixel]) }, "repeat");
}

/** A texture without data, to draw into or to fill later. */
export function emptyTexture(gl: Gl, format: number, width: number, height: number, filter: number): WebGLTexture {
  const texture = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, texture);
  gl.texStorage2D(gl.TEXTURE_2D, 1, format, width, height);
  sample(gl, gl.TEXTURE_2D, filter, "clamp");
  return texture;
}

/** A colour texture and, if asked, a depth buffer to draw into. */
export interface Target {
  frame: WebGLFramebuffer;
  colour: WebGLTexture;
  width: number;
  height: number;
  dispose: () => void;
}

export function colourTarget(gl: Gl, width: number, height: number, depth: boolean): Target {
  const colour = emptyTexture(gl, gl.RGBA8, width, height, gl.LINEAR);
  const frame = gl.createFramebuffer();
  gl.bindFramebuffer(gl.FRAMEBUFFER, frame);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, colour, 0);
  const buffer = depth ? gl.createRenderbuffer() : null;
  if (buffer) {
    gl.bindRenderbuffer(gl.RENDERBUFFER, buffer);
    gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, width, height);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, buffer);
  }
  return {
    frame, colour, width, height,
    dispose() {
      gl.deleteFramebuffer(frame);
      gl.deleteTexture(colour);
      gl.deleteRenderbuffer(buffer);
    },
  };
}
