// The dome around the map, its planets and its thin clouds. A map file older
// than version 58 has no sky; the engine then makes this one from the map's
// size and its water.

import type { Assets } from "./assets";
import type { CameraView } from "./camera";
import { Program, type Gl } from "./gl";
import type { MapScene, MapSky } from "./scene";
import { ATMOSPHERE_FRAGMENT, CIRRUS_FRAGMENT, DOME_VERTEX, PLANET_FRAGMENT, PLANET_VERTEX } from "./shaders/sky";

export const HORIZON_LOOKUP = "/textures/environment/horizonLookup.dds";
const DEFAULT_START_ANGLE = 1.2566371;

/**
 * `CWldTerrainRes::LoadOrDeriveSkyDome` of the engine, for a map without a sky
 * of its own. The radius really is measured over the map's width and height
 * above the ground, not over its two sides.
 */
export function skyOf(scene: MapScene, low: number, high: number): MapSky {
  if (scene.sky) return scene.sky;
  const [x, y, z] = [scene.width / 2, (low + high) / 2, scene.height / 2];
  const radius = Math.hypot(x, low - y) / Math.cos(DEFAULT_START_ANGLE);
  return {
    position: [x, y, z],
    horizonHeight: scene.water.present ? scene.water.elevation : low,
    scale: radius,
    startAngle: DEFAULT_START_ANGLE,
    segmentsAround: 16,
    segmentsUp: 6,
    zenithHeight: radius * 0.1536,
    horizonColour: [0.81, 0.74, 0.64],
    zenithColour: [0.26, 0.46, 0.59],
    glowMultiplier: 0,
    albedo: "",
    glow: "",
    planets: [],
    cirrusMultiplier: 1.8,
    cirrusColour: [1.39, 0.76, 0.49],
    cirrus: "/textures/environment/cirrus001_512.dds",
    cirrusLayers: [
      { frequency: [0.00428, 0.00301], speed: 0.55, direction: [0.53288, -0.84619] },
      { frequency: [0.00191, 0.00164], speed: 0.09, direction: [0.96638, 0.25713] },
      { frequency: [0.00119, 0.006], speed: 0.15, direction: [0.15816, 0.98741] },
      { frequency: [0.00264, 0.0011], speed: 0.3, direction: [-0.59482, -0.80386] },
    ],
  };
}

export class Sky {
  private readonly dome: { vertices: WebGLVertexArrayObject; count: number };
  private readonly planets: WebGLVertexArrayObject;
  private readonly atmosphere: Program;
  private readonly cirrus: Program;
  private readonly planet: Program;
  private readonly glow: Program;

  constructor(private readonly gl: Gl, private readonly sky: MapSky) {
    this.atmosphere = new Program(gl, "sky", DOME_VERTEX, ATMOSPHERE_FRAGMENT);
    this.cirrus = new Program(gl, "clouds", DOME_VERTEX, CIRRUS_FRAGMENT);
    this.planet = new Program(gl, "planet", PLANET_VERTEX, PLANET_FRAGMENT);
    this.glow = new Program(gl, "planet-glow", PLANET_VERTEX, PLANET_FRAGMENT, ["GLOW"]);
    this.dome = this.makeDome();
    this.planets = this.makePlanets();
  }

  static texturePaths(sky: MapSky): { clamped: string[]; repeated: string[] } {
    return { clamped: [HORIZON_LOOKUP, sky.albedo, sky.glow], repeated: [sky.cirrus] };
  }

  draw(camera: CameraView, time: number, assets: Assets) {
    const { gl, sky } = this;
    const lookup = assets.texture(HORIZON_LOOKUP);
    if (!lookup) return;
    gl.disable(gl.DEPTH_TEST);
    gl.depthMask(false);

    gl.colorMask(true, true, true, false);
    gl.bindVertexArray(this.dome.vertices);
    this.atmosphere.use({
      ViewProjection: camera.viewProjection,
      HorizonLookup: lookup.texture,
      HorizonBegin: sky.horizonHeight,
      HorizonEnd: sky.horizonHeight + sky.zenithHeight,
      HorizonColor: sky.horizonColour,
      SkyColor: sky.zenithColour,
    });
    gl.bindTexture(gl.TEXTURE_2D, lookup.texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.drawElements(gl.TRIANGLES, this.dome.count, gl.UNSIGNED_SHORT, 0);

    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    const [albedo, glow] = [assets.texture(sky.albedo), assets.texture(sky.glow)];
    if (sky.planets.length > 0 && albedo && glow) {
      const place = { ViewProjection: camera.viewProjection, ViewRight: camera.right, ViewUp: camera.up };
      gl.bindVertexArray(this.planets);
      this.planet.use({ ...place, PlanetSampler: albedo.texture });
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, sky.planets.length);
      gl.disable(gl.BLEND);
      gl.colorMask(false, false, false, true);
      this.glow.use({ ...place, PlanetSampler: glow.texture, GlowMultiplier: sky.glowMultiplier });
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, sky.planets.length);
      gl.colorMask(true, true, true, false);
      gl.enable(gl.BLEND);
    }

    const clouds = assets.texture(sky.cirrus);
    if (clouds) {
      const directions = sky.cirrusLayers.map(({ direction: [x, z] }) => {
        const length = Math.hypot(x, z) || 1;
        return [x / length, z / length];
      });
      gl.bindVertexArray(this.dome.vertices);
      this.cirrus.use({
        ViewProjection: camera.viewProjection,
        Time: time,
        Cirrus: sky.cirrusLayers.flatMap(({ frequency, speed }, i) =>
          [...frequency, speed * directions[i][0], speed * directions[i][1]]),
        CirrusDirection: directions.flat(),
        CirrusSampler: clouds.texture,
        CirrusMultiplier: sky.cirrusMultiplier,
        CirrusColor: sky.cirrusColour,
      });
      gl.drawElements(gl.TRIANGLES, this.dome.count, gl.UNSIGNED_SHORT, 0);
    }

    gl.bindVertexArray(null);
    gl.disable(gl.BLEND);
    gl.colorMask(true, true, true, true);
    gl.depthMask(true);
    gl.enable(gl.DEPTH_TEST);
  }

  private makeDome() {
    const { gl, sky } = this;
    const around = Math.min(250, Math.max(3, sky.segmentsAround));
    const rows = Math.min(250, Math.max(1, sky.segmentsUp));
    const step = (Math.PI / 2 - sky.startAngle) / rows;
    const radius = sky.scale / Math.cos(sky.startAngle);
    const base = radius * Math.sin(sky.startAngle);
    const [x, y, z] = sky.position;
    const corners: number[] = [];
    for (let row = 0; row < rows; row++) {
      const angle = sky.startAngle + row * step;
      for (let column = 0; column <= around; column++) {
        const theta = (column / around) * 2 * Math.PI;
        const ring = Math.cos(angle) * radius;
        corners.push(
          x + Math.cos(theta) * ring,
          Math.sin(angle) * radius - base + y + sky.horizonHeight,
          z + Math.sin(theta) * ring,
          theta,
        );
      }
    }
    const top = corners.length / 4;
    corners.push(x, radius - base + y + sky.horizonHeight, z, 0);
    const indices: number[] = [];
    for (let row = 0; row < rows; row++) {
      for (let column = 0; column < around; column++) {
        const at = row * (around + 1) + column;
        const above = at + around + 1;
        if (row === rows - 1) indices.push(at, at + 1, top);
        else indices.push(at, at + 1, above, above, at + 1, above + 1);
      }
    }
    const vertices = gl.createVertexArray();
    gl.bindVertexArray(vertices);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(corners), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 16, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 1, gl.FLOAT, false, 16, 12);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array(indices), gl.STATIC_DRAW);
    gl.bindVertexArray(null);
    return { vertices, count: indices.length };
  }

  private makePlanets() {
    const { gl } = this;
    const vertices = gl.createVertexArray();
    gl.bindVertexArray(vertices);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    const values = this.sky.planets.flatMap(({ position, rotation, scale, uv }) => [...position, rotation, ...scale, ...uv]);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(values), gl.STATIC_DRAW);
    [[4, 0], [2, 16], [4, 24]].forEach(([size, offset], location) => {
      gl.enableVertexAttribArray(location);
      gl.vertexAttribPointer(location, size, gl.FLOAT, false, 40, offset);
      gl.vertexAttribDivisor(location, 1);
    });
    gl.bindVertexArray(null);
    return vertices;
  }
}
