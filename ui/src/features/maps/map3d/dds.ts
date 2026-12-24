// DDS files, as the game's textures come: DXT1, DXT3 and DXT5 blocks, which
// WebGL takes as they are, or plain pixels whose channels a mask places.

export type DxtFormat = "dxt1" | "dxt3" | "dxt5";

export interface DdsImage {
  width: number;
  height: number;
  /** `rgba` holds plain pixels, a byte per channel. */
  format: DxtFormat | "rgba";
  /** One list of levels, largest first, per face: six for a cube, else one. */
  faces: Uint8Array[][];
}

const MAGIC = 0x20534444; // "DDS "
const HEADER_BYTES = 128;
const HAS_ALPHA = 0x1;
const HAS_FOUR_CC = 0x4;
const IS_CUBE = 0x200;
const MAX_SIDE = 8192;

const FOUR_CC: Record<number, DxtFormat> = {
  0x31545844: "dxt1",
  0x33545844: "dxt3",
  0x35545844: "dxt5",
};

/** `null` for a file that is damaged or in a format the game does not use. */
export function parseDds(bytes: Uint8Array): DdsImage | null {
  if (bytes.length < HEADER_BYTES) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const word = (at: number) => view.getUint32(at, true);
  if (word(0) !== MAGIC) return null;
  const [height, width] = [word(12), word(16)];
  if (width < 1 || height < 1 || width > MAX_SIDE || height > MAX_SIDE) return null;
  const largest = Math.floor(Math.log2(Math.max(width, height))) + 1;
  const levels = Math.min(largest, Math.max(1, word(28)));
  const flags = word(80);
  const bits = word(88);
  const format = flags & HAS_FOUR_CC ? FOUR_CC[word(84)] : "rgba";
  if (!format || (format === "rgba" && ![8, 16, 24, 32].includes(bits))) return null;
  const masks = [word(92), word(96), word(100), flags & HAS_ALPHA ? word(104) : 0];

  const faces: Uint8Array[][] = [];
  let at = HEADER_BYTES;
  for (let face = 0; face < (word(112) & IS_CUBE ? 6 : 1); face++) {
    const images: Uint8Array[] = [];
    for (let level = 0; level < levels; level++) {
      const [w, h] = [levelSide(width, level), levelSide(height, level)];
      const size = format === "rgba"
        ? w * h * (bits / 8)
        : Math.ceil(w / 4) * Math.ceil(h / 4) * (format === "dxt1" ? 8 : 16);
      if (at + size > bytes.length) break;
      const data = bytes.subarray(at, at + size);
      images.push(format === "rgba" ? toRgba(data, w * h, bits / 8, masks) : data);
      at += size;
    }
    if (images.length === 0) return null;
    faces.push(images);
  }
  // Faces cut short to different depths would not make one cube.
  const depth = Math.min(...faces.map((face) => face.length));
  return { width, height, format, faces: faces.map((face) => face.slice(0, depth)) };
}

export const levelSide = (side: number, level: number): number => Math.max(1, side >> level);

function toRgba(data: Uint8Array, pixels: number, step: number, masks: number[]): Uint8Array {
  const out = new Uint8Array(pixels * 4);
  const channels = masks.map((mask) => {
    if (mask === 0) return null;
    const shift = 31 - Math.clz32(mask & -mask);
    return { mask, shift, top: mask >>> shift };
  });
  const grey = channels[1] === null && channels[2] === null;
  for (let i = 0; i < pixels; i++) {
    let value = 0;
    for (let b = step - 1; b >= 0; b--) value = value * 256 + data[i * step + b];
    for (let c = 0; c < 4; c++) {
      const channel = channels[grey && c < 3 ? 0 : c];
      out[i * 4 + c] = channel
        ? Math.round((((value & channel.mask) >>> channel.shift) / channel.top) * 255)
        : c === 3 ? 255 : 0;
    }
  }
  return out;
}

/** The pixels of one level, for a graphics card without the DXT formats. */
export function decodeDxt(data: Uint8Array, width: number, height: number, format: DxtFormat): Uint8Array {
  const out = new Uint8Array(width * height * 4);
  const blockBytes = format === "dxt1" ? 8 : 16;
  const palette = new Uint8Array(16);
  const alphas = new Uint8Array(8);
  let at = 0;
  for (let by = 0; by < height; by += 4) {
    for (let bx = 0; bx < width; bx += 4, at += blockBytes) {
      const colour = at + blockBytes - 8;
      readPalette(data, colour, format === "dxt1", palette);
      if (format === "dxt5") readAlphas(data, at, alphas);
      for (let i = 0; i < 16; i++) {
        const [x, y] = [bx + (i & 3), by + (i >> 2)];
        if (x >= width || y >= height) continue;
        const entry = ((data[colour + 4 + (i >> 2)] >> ((i & 3) * 2)) & 3) * 4;
        const to = (y * width + x) * 4;
        out[to] = palette[entry];
        out[to + 1] = palette[entry + 1];
        out[to + 2] = palette[entry + 2];
        out[to + 3] = format === "dxt1"
          ? palette[entry + 3]
          : format === "dxt3"
            ? ((data[at + (i >> 1)] >> ((i & 1) * 4)) & 15) * 17
            : alphas[threeBits(data, at + 2, i)];
      }
    }
  }
  return out;
}

function threeBits(data: Uint8Array, at: number, index: number): number {
  const bit = index * 3;
  const byte = at + (bit >> 3);
  return ((data[byte] | ((data[byte + 1] ?? 0) << 8)) >> (bit & 7)) & 7;
}

function readAlphas(data: Uint8Array, at: number, out: Uint8Array) {
  const [a, b] = [data[at], data[at + 1]];
  out[0] = a;
  out[1] = b;
  const steps = a > b ? 7 : 5;
  for (let i = 1; i < steps; i++) out[i + 1] = Math.round(((steps - i) * a + i * b) / steps);
  if (steps === 5) {
    out[6] = 0;
    out[7] = 255;
  }
}

function readPalette(data: Uint8Array, at: number, mayBeClear: boolean, out: Uint8Array) {
  const [a, b] = [data[at] | (data[at + 1] << 8), data[at + 2] | (data[at + 3] << 8)];
  [a, b].forEach((packed, i) => {
    out[i * 4] = Math.round(((packed >> 11) * 255) / 31);
    out[i * 4 + 1] = Math.round((((packed >> 5) & 63) * 255) / 63);
    out[i * 4 + 2] = Math.round(((packed & 31) * 255) / 31);
  });
  const three = mayBeClear && a <= b;
  for (let c = 0; c < 3; c++) {
    out[8 + c] = three ? (out[c] + out[4 + c]) >> 1 : Math.round((2 * out[c] + out[4 + c]) / 3);
    out[12 + c] = three ? 0 : Math.round((out[c] + 2 * out[4 + c]) / 3);
  }
  out[3] = out[7] = out[11] = 255;
  out[15] = three ? 0 : 255;
}
