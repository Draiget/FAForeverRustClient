// The game's meshes. A vertex of an SCM file already has the layout a graphics
// card reads, so its bytes go there as they are.

export const SCM_VERTEX_BYTES = 68;

export interface ScmMesh {
  vertices: Uint8Array;
  indices: Uint8Array;
  indexCount: number;
  /** From the mesh's origin to its farthest corner. */
  radius: number;
}

const MAGIC = 0x4c444f4d; // "MODL"

/** `null` for a file that is damaged. */
export function parseScm(bytes: Uint8Array): ScmMesh | null {
  if (bytes.length < 48) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const word = (at: number) => view.getUint32(at, true);
  if (word(0) !== MAGIC) return null;
  const [vertexAt, vertexCount, indexAt, indexCount] = [word(16), word(24), word(28), word(32)];
  const vertexEnd = vertexAt + vertexCount * SCM_VERTEX_BYTES;
  const indexEnd = indexAt + indexCount * 2;
  if (vertexCount === 0 || indexCount === 0 || vertexEnd > bytes.length || indexEnd > bytes.length) return null;
  for (let at = indexAt; at < indexEnd; at += 2) {
    if (view.getUint16(at, true) >= vertexCount) return null;
  }
  let radius = 0;
  for (let at = vertexAt; at < vertexEnd; at += SCM_VERTEX_BYTES) {
    const corner = [0, 4, 8].map((part) => view.getFloat32(at + part, true));
    radius = Math.max(radius, Math.hypot(corner[0], corner[1], corner[2]));
  }
  return {
    vertices: bytes.subarray(vertexAt, vertexEnd),
    indices: bytes.subarray(indexAt, indexEnd),
    indexCount,
    radius,
  };
}
