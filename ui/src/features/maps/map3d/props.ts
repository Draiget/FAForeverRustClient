// The trees, rocks and wrecks. Every kind of prop has a few meshes, finest
// first, and which one is drawn depends on how much of the world fits across
// the screen where the prop stands. All props with the same mesh go to the
// graphics card in one call.

import type { Assets } from "./assets";
import { widthAt, type CameraView } from "./camera";
import { plainTexture, Program, type Gl, type Texture, type UniformValue } from "./gl";
import { boxVisible, type Plane, type Vec3 } from "./math";
import { PROP_WORDS, type MapScene, type PropLod, type PropModel, type SceneData } from "./scene";
import { parseScm, SCM_VERTEX_BYTES } from "./scm";
import {
  MESH_FRAGMENT, MESH_SHADOW_FRAGMENT, MESH_SHADOW_VERTEX, MESH_VERTEX, meshTechniqueFor, type MeshTechnique,
} from "./shaders/mesh";

export const BRDF_LOOKUP = "/textures/engine/anisotropiclookup.dds";
/** FAF's first army colour; the props of a map belong to nobody. */
const TEAM_COLOUR = [0x43 / 255, 0x6e / 255, 0xee / 255];
/** Three rows of a matrix, then how solid it is. */
const FLOATS = 13;
/** Past its last mesh a prop fades out over this distance, and is gone below 0.2. */
const FADE = 20;
const FAINTEST = 0.2;

interface Mesh {
  vertices: WebGLVertexArrayObject;
  indexCount: number;
  radius: number;
}

interface Kind {
  lod: PropLod;
  technique: MeshTechnique;
  mesh: Mesh | null | undefined;
  /** What the camera sees, and what throws a shadow into its view. */
  seen: Instances;
  shading: Instances;
}

class Instances {
  private room = new Float32Array(FLOATS * 16);
  private buffer: WebGLBuffer | null = null;
  count = 0;

  add(matrix: Float32Array, at: number, fade: number) {
    if ((this.count + 1) * FLOATS > this.room.length) {
      const larger = new Float32Array(this.room.length * 2);
      larger.set(this.room);
      this.room = larger;
    }
    const to = this.count++ * FLOATS;
    for (let i = 0; i < 12; i++) this.room[to + i] = matrix[at + i];
    this.room[to + 12] = fade;
  }

  send(gl: Gl) {
    if (this.count === 0) return;
    this.buffer ??= gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buffer);
    gl.bufferData(gl.ARRAY_BUFFER, this.room.subarray(0, this.count * FLOATS), gl.DYNAMIC_DRAW);
  }

  /** For the vertex array that is bound. */
  bind(gl: Gl) {
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buffer);
    for (let row = 0; row < 3; row++) gl.vertexAttribPointer(6 + row, 4, gl.FLOAT, false, FLOATS * 4, row * 16);
    gl.vertexAttribPointer(9, 1, gl.FLOAT, false, FLOATS * 4, 48);
  }
}

export class Props {
  /** Per model, its levels of detail. */
  private readonly kinds: Kind[][];
  private readonly models: Uint32Array;
  private readonly matrices: Float32Array;
  private readonly sizes: Float32Array;
  private readonly programs = new Map<string, Program>();
  private readonly meshes = new Map<string, Mesh | null>();
  private readonly fallback: { albedo: Texture; normals: Texture; none: Texture; cube: Texture };

  constructor(private readonly gl: Gl, private readonly scene: MapScene, data: SceneData) {
    this.kinds = scene.props.map((model) => model.lods.flatMap((lod) => {
      const technique = meshTechniqueFor(lod.shader);
      return technique ? [{ lod, technique, mesh: undefined, seen: new Instances(), shading: new Instances() }] : [];
    }));
    this.models = new Uint32Array(data.propCount);
    this.matrices = new Float32Array(data.propCount * 12);
    this.sizes = new Float32Array(data.propCount);
    for (let i = 0; i < data.propCount; i++) this.readProp(data, i, scene.props);
    this.fallback = {
      albedo: plainTexture(gl, [128, 128, 128, 255]),
      normals: plainTexture(gl, [128, 128, 128, 128]),
      none: plainTexture(gl, [0, 0, 0, 0]),
      cube: plainTexture(gl, [0, 0, 0, 255], true),
    };
  }

  private readProp(data: SceneData, i: number, models: PropModel[]) {
    const word = (at: number) => data.props.getFloat32((i * PROP_WORDS + at) * 4, true);
    this.models[i] = data.props.getUint32(i * PROP_WORDS * 4, true);
    const scale = models[this.models[i]]?.scale ?? 0;
    const sizes = [0, 1, 2].map((axis) => word(13 + axis) * scale);
    this.sizes[i] = Math.max(...sizes.map(Math.abs));
    for (let row = 0; row < 3; row++) {
      for (let axis = 0; axis < 3; axis++) this.matrices[i * 12 + row * 4 + axis] = word(4 + axis * 3 + row) * sizes[axis];
      this.matrices[i * 12 + row * 4 + 3] = word(1 + row);
    }
  }

  /** The files of every mesh and its textures. */
  static texturePaths(scene: MapScene): string[] {
    return scene.props.flatMap((model) => model.lods)
      .filter((lod) => meshTechniqueFor(lod.shader))
      .flatMap((lod) => [lod.mesh, lod.albedo, lod.normals, lod.specular]);
  }

  /** Decide what `draw` draws; `lightPlanes` bound what can throw a shadow. */
  look(camera: CameraView, lightPlanes: Plane[] | null, assets: Assets) {
    const all = this.kinds.flat();
    for (const kind of all) {
      kind.mesh ??= this.meshOf(kind.lod.mesh, assets);
      kind.seen.count = 0;
      kind.shading.count = 0;
    }
    for (let i = 0; i < this.models.length; i++) {
      const kinds = this.kinds[this.models[i]];
      if (!kinds || kinds.length === 0 || this.sizes[i] === 0) continue;
      const [x, y, z] = [this.matrices[i * 12 + 3], this.matrices[i * 12 + 7], this.matrices[i * 12 + 11]];
      const distance = widthAt(camera, x, y, z);
      const kind = kinds.find(({ lod }) => lod.cutOff <= 0 || lod.cutOff >= distance) ?? kinds[kinds.length - 1];
      if (!kind.mesh) continue;
      const fade = kind.lod.cutOff <= 0 ? 1 : Math.min(1, 1 - (distance - kind.lod.cutOff) / FADE);
      if (fade < FAINTEST) continue;
      const reach = kind.mesh.radius * this.sizes[i];
      const min: Vec3 = [x - reach, y - reach, z - reach];
      const max: Vec3 = [x + reach, y + reach, z + reach];
      if (boxVisible(camera.planes, min, max)) kind.seen.add(this.matrices, i * 12, fade);
      if (lightPlanes && kind.technique.shadow !== "none" && boxVisible(lightPlanes, min, max)) {
        kind.shading.add(this.matrices, i * 12, fade);
      }
    }
    for (const kind of all) {
      kind.seen.send(this.gl);
      kind.shading.send(this.gl);
    }
  }

  /** The props before the water, or those the game draws after it. */
  draw(late: boolean, uniforms: Record<string, UniformValue>, assets: Assets) {
    const { gl } = this;
    gl.enable(gl.CULL_FACE);
    const brdf = assets.texture(BRDF_LOOKUP) ?? this.fallback.none;
    for (const kind of this.kinds.flat()) {
      const { lod, technique, mesh, seen } = kind;
      if (!mesh || seen.count === 0 || technique.late !== late) continue;
      const environment = this.environmentFor(technique, assets);
      gl.colorMask(true, true, true, technique.glows);
      if (technique.blend) {
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      } else {
        gl.disable(gl.BLEND);
      }
      this.program(false, technique).use({
        ...uniforms,
        albedoSampler: (assets.texture(lod.albedo) ?? this.fallback.albedo).texture,
        normalsSampler: (assets.texture(lod.normals) ?? this.fallback.normals).texture,
        specularSampler: (assets.texture(lod.specular) ?? this.fallback.none).texture,
        environmentSampler: environment.texture,
        anisotropicSampler: brdf.texture,
        envLodBias: Math.log2(environment.width / 512),
        alphaRef: technique.alphaRef,
        teamColor: TEAM_COLOUR,
      });
      gl.bindVertexArray(mesh.vertices);
      seen.bind(gl);
      gl.drawElementsInstanced(gl.TRIANGLES, mesh.indexCount, gl.UNSIGNED_SHORT, 0, seen.count);
    }
    gl.bindVertexArray(null);
    gl.colorMask(true, true, true, true);
    gl.disable(gl.BLEND);
    gl.disable(gl.CULL_FACE);
  }

  drawShadows(uniforms: Record<string, UniformValue>, assets: Assets) {
    const { gl } = this;
    for (const { lod, technique, mesh, shading } of this.kinds.flat()) {
      if (!mesh || shading.count === 0) continue;
      this.program(true, technique).use({
        ...uniforms,
        albedoSampler: (assets.texture(lod.albedo) ?? this.fallback.albedo).texture,
      });
      gl.bindVertexArray(mesh.vertices);
      shading.bind(gl);
      gl.drawElementsInstanced(gl.TRIANGLES, mesh.indexCount, gl.UNSIGNED_SHORT, 0, shading.count);
    }
    gl.bindVertexArray(null);
  }

  /** The map can give each faction's things a reflection of their own. */
  private environmentFor(technique: MeshTechnique, assets: Assets): Texture {
    const faction = { UNIT_AEON: "<aeon>", UNIT_AEON_CZAR: "<aeon>", UNIT_INSECT: "<cybran>", UNIT_SERAPHIM: "<seraphim>", UNIT_UEF: "<uef>" }[technique.defines[0]];
    const cubes = this.scene.environmentCubes;
    const cube = cubes.find(({ name }) => name.toLowerCase() === faction)
      ?? cubes.find(({ name }) => name.toLowerCase() === "<default>")
      ?? cubes[0];
    return assets.texture(cube?.texture) ?? this.fallback.cube;
  }

  private program(shadow: boolean, technique: MeshTechnique): Program {
    const defines = shadow && technique.shadow === "clip" ? [...technique.defines, "CLIP"] : technique.defines;
    const key = `${shadow} ${defines.join()}`;
    let program = this.programs.get(key);
    if (!program) {
      program = shadow
        ? new Program(this.gl, "prop-shadow", MESH_SHADOW_VERTEX, MESH_SHADOW_FRAGMENT, defines)
        : new Program(this.gl, `prop ${technique.defines[0]}`, MESH_VERTEX, MESH_FRAGMENT, defines);
      this.programs.set(key, program);
    }
    return program;
  }

  /** `undefined` while its file is still on the way. */
  private meshOf(path: string, assets: Assets): Mesh | null | undefined {
    const key = path.toLowerCase();
    if (this.meshes.has(key)) return this.meshes.get(key);
    const bytes = assets.takeMesh(path);
    if (!bytes) return undefined;
    const parsed = parseScm(bytes);
    const mesh = parsed && this.send(parsed.vertices, parsed.indices, parsed.indexCount, parsed.radius);
    this.meshes.set(key, mesh);
    return mesh;
  }

  private send(vertexBytes: Uint8Array, indexBytes: Uint8Array, indexCount: number, radius: number): Mesh {
    const { gl } = this;
    const vertices = gl.createVertexArray();
    gl.bindVertexArray(vertices);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, vertexBytes, gl.STATIC_DRAW);
    // position, normal, tangent, binormal, then two texture coordinates
    [[3, 0], [3, 12], [3, 24], [3, 36], [2, 48], [2, 56]].forEach(([size, offset], location) => {
      gl.enableVertexAttribArray(location);
      gl.vertexAttribPointer(location, size, gl.FLOAT, false, SCM_VERTEX_BYTES, offset);
    });
    for (let location = 6; location <= 9; location++) {
      gl.enableVertexAttribArray(location);
      gl.vertexAttribDivisor(location, 1);
    }
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indexBytes, gl.STATIC_DRAW);
    gl.bindVertexArray(null);
    return { vertices, indexCount, radius };
  }
}
