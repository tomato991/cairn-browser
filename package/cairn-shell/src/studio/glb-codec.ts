// Pure zero-dependency GLB 2.0 codec, matrix math, and semantic rig classification.

export type Vec3 = [number, number, number];
export type Quat = [number, number, number, number];
export type Mat4 = Float32Array;
export type ExportFormat = "glb" | "obj" | "stl";

export type RigGroupName =
  | "pelvis"
  | "torso"
  | "head"
  | "arm_l"
  | "arm_r"
  | "leg_l"
  | "leg_r"
  | "wings"
  | "weapon_l"
  | "weapon_r";

export interface MaterialState {
  uuid: string;
  name: string;
  type: "MeshStandardMaterial" | "LineBasicMaterial";
  color: string;
  emissive: string;
  metalness: number;
  roughness: number;
  opacity: number;
  transparent: boolean;
  wireframe: boolean;
}

export interface MeshGeometryData {
  type: string;
  positions: Float32Array;
  normals: Float32Array;
  indices: Uint32Array;
  vertices: number;
  triangles: number;
  boundsMin?: Vec3;
  boundsMax?: Vec3;
}

export interface ExportableMeshNode {
  uuid: string;
  name: string;
  type: "Mesh" | "LineSegments";
  visible: boolean;
  position: Vec3;
  rotation: Vec3;
  scale: Vec3;
  material: MaterialState;
  geometry: MeshGeometryData;
}

export interface ParsedGlbNodeEntry {
  nodeIndex: number;
  parentIndex: number | null;
  name: string;
  rigGroup: RigGroupName | null;
  translation: Vec3;
  rotationQuat: Quat;
  rotationEuler: Vec3;
  scale: Vec3;
  worldMatrix: Mat4;
  worldPosition: Vec3;
  worldRotationEuler: Vec3;
  worldScale: Vec3;
  meshName: string | null;
  primitiveIndex: number;
  geometry: MeshGeometryData;
  material: MaterialState;
}

export interface ParsedGlbHierarchyNode {
  index: number;
  parentIndex: number | null;
  children: number[];
  name: string;
  rigGroup: RigGroupName | null;
  translation: Vec3;
  rotationQuat: Quat;
  scale: Vec3;
  hasMatrix: boolean;
  localMatrix: Mat4;
}

export interface ParsedGlbScene {
  ok: true;
  generator: string;
  nodes: ParsedGlbNodeEntry[];
  hierarchy: ParsedGlbHierarchyNode[];
  rootIndices: number[];
  rigGroups: RigGroupName[];
  totalVertices: number;
  totalTriangles: number;
  boundsMin: Vec3;
  boundsMax: Vec3;
}

export const MAX_GLB_BYTES = 32 * 1024 * 1024;
const GLB_MAGIC = 0x46546c67;
const GLB_CHUNK_JSON = 0x4e4f534a;
const GLB_CHUNK_BIN = 0x004e4942;

const HEX_6_RE = /^#[0-9a-fA-F]{6}$/;
const HEX_3_RE = /^#[0-9a-fA-F]{3}$/;

export function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

export function normalizeHexColor(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (HEX_6_RE.test(trimmed)) return trimmed.toLowerCase();
  if (HEX_3_RE.test(trimmed)) {
    const r = trimmed[1];
    const g = trimmed[2];
    const b = trimmed[3];
    return `#${r}${r}${g}${g}${b}${b}`.toLowerCase();
  }
  return null;
}

export function hexToSrgb01(hex: string): Vec3 {
  const norm = normalizeHexColor(hex) ?? "#ffffff";
  return [
    parseInt(norm.slice(1, 3), 16) / 255,
    parseInt(norm.slice(3, 5), 16) / 255,
    parseInt(norm.slice(5, 7), 16) / 255,
  ];
}

export function hexToLinearRgb(hex: string): Vec3 {
  const [r, g, b] = hexToSrgb01(hex);
  return [Math.pow(r, 2.2), Math.pow(g, 2.2), Math.pow(b, 2.2)];
}

export function linearRgbToHex(rgb: readonly number[]): string {
  const toByte = (v: number): string => {
    const srgb = Math.pow(clamp(Number.isFinite(v) ? v : 0, 0, 1), 1 / 2.2);
    return Math.round(clamp(srgb * 255, 0, 255))
      .toString(16)
      .padStart(2, "0");
  };
  return `#${toByte(rgb[0] ?? 0)}${toByte(rgb[1] ?? 0)}${toByte(rgb[2] ?? 0)}`;
}

export function isFiniteVec3(v: unknown): v is Vec3 {
  return (
    Array.isArray(v) &&
    v.length === 3 &&
    typeof v[0] === "number" &&
    typeof v[1] === "number" &&
    typeof v[2] === "number" &&
    Number.isFinite(v[0]) &&
    Number.isFinite(v[1]) &&
    Number.isFinite(v[2])
  );
}

export function m4Identity(): Mat4 {
  return new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
}

export function m4Multiply(a: Mat4, b: Mat4): Mat4 {
  const out = new Float32Array(16);
  for (let c = 0; c < 4; c += 1) {
    const b0 = b[c * 4];
    const b1 = b[c * 4 + 1];
    const b2 = b[c * 4 + 2];
    const b3 = b[c * 4 + 3];
    out[c * 4] = a[0] * b0 + a[4] * b1 + a[8] * b2 + a[12] * b3;
    out[c * 4 + 1] = a[1] * b0 + a[5] * b1 + a[9] * b2 + a[13] * b3;
    out[c * 4 + 2] = a[2] * b0 + a[6] * b1 + a[10] * b2 + a[14] * b3;
    out[c * 4 + 3] = a[3] * b0 + a[7] * b1 + a[11] * b2 + a[15] * b3;
  }
  return out;
}

export function m4Perspective(
  fovDeg: number,
  aspect: number,
  near: number,
  far: number,
): Mat4 {
  const fovyRad = (fovDeg * Math.PI) / 180;
  const f = 1 / Math.tan(fovyRad * 0.5);
  const nf = 1 / (near - far);
  const out = new Float32Array(16);
  out[0] = f / Math.max(aspect, 0.01);
  out[5] = f;
  out[10] = (far + near) * nf;
  out[11] = -1;
  out[14] = 2 * far * near * nf;
  return out;
}

export function computeCameraBasis(
  eye: Vec3,
  target: Vec3,
): { xAxis: Vec3; yAxis: Vec3; zAxis: Vec3 } {
  let zx = eye[0] - target[0];
  let zy = eye[1] - target[1];
  let zz = eye[2] - target[2];
  const zl = Math.hypot(zx, zy, zz) || 1;
  zx /= zl;
  zy /= zl;
  zz /= zl;

  const up: Vec3 = Math.abs(zy) > 0.995 ? [0, 0, -1] : [0, 1, 0];
  let xx = up[1] * zz - up[2] * zy;
  let xy = up[2] * zx - up[0] * zz;
  let xz = up[0] * zy - up[1] * zx;
  const xl = Math.hypot(xx, xy, xz) || 1;
  xx /= xl;
  xy /= xl;
  xz /= xl;

  const yx = zy * xz - zz * xy;
  const yy = zz * xx - zx * xz;
  const yz = zx * xy - zy * xx;
  return { xAxis: [xx, xy, xz], yAxis: [yx, yy, yz], zAxis: [zx, zy, zz] };
}

export function m4LookAt(eye: Vec3, target: Vec3): Mat4 {
  const { xAxis, yAxis, zAxis } = computeCameraBasis(eye, target);
  return new Float32Array([
    xAxis[0],
    yAxis[0],
    zAxis[0],
    0,
    xAxis[1],
    yAxis[1],
    zAxis[1],
    0,
    xAxis[2],
    yAxis[2],
    zAxis[2],
    0,
    -(xAxis[0] * eye[0] + xAxis[1] * eye[1] + xAxis[2] * eye[2]),
    -(yAxis[0] * eye[0] + yAxis[1] * eye[1] + yAxis[2] * eye[2]),
    -(zAxis[0] * eye[0] + zAxis[1] * eye[1] + zAxis[2] * eye[2]),
    1,
  ]);
}

export function m4CameraWorld(eye: Vec3, target: Vec3): Mat4 {
  const { xAxis, yAxis, zAxis } = computeCameraBasis(eye, target);
  return new Float32Array([
    xAxis[0],
    xAxis[1],
    xAxis[2],
    0,
    yAxis[0],
    yAxis[1],
    yAxis[2],
    0,
    zAxis[0],
    zAxis[1],
    zAxis[2],
    0,
    eye[0],
    eye[1],
    eye[2],
    1,
  ]);
}

export function eulerXyzToQuat(rot: Vec3): Quat {
  const c1 = Math.cos(rot[0] * 0.5);
  const c2 = Math.cos(rot[1] * 0.5);
  const c3 = Math.cos(rot[2] * 0.5);
  const s1 = Math.sin(rot[0] * 0.5);
  const s2 = Math.sin(rot[1] * 0.5);
  const s3 = Math.sin(rot[2] * 0.5);
  return [
    s1 * c2 * c3 + c1 * s2 * s3,
    c1 * s2 * c3 - s1 * c2 * s3,
    c1 * c2 * s3 + s1 * s2 * c3,
    c1 * c2 * c3 - s1 * s2 * s3,
  ];
}

export function m4FromQuatTRS(pos: Vec3, quat: Quat, scale: Vec3): Mat4 {
  const len = Math.hypot(quat[0], quat[1], quat[2], quat[3]) || 1;
  const qx = quat[0] / len;
  const qy = quat[1] / len;
  const qz = quat[2] / len;
  const qw = quat[3] / len;
  const x2 = qx + qx;
  const y2 = qy + qy;
  const z2 = qz + qz;
  const xx = qx * x2;
  const xy = qx * y2;
  const xz = qx * z2;
  const yy = qy * y2;
  const yz = qy * z2;
  const zz = qz * z2;
  const wx = qw * x2;
  const wy = qw * y2;
  const wz = qw * z2;

  return new Float32Array([
    (1 - (yy + zz)) * scale[0],
    (xy + wz) * scale[0],
    (xz - wy) * scale[0],
    0,
    (xy - wz) * scale[1],
    (1 - (xx + zz)) * scale[1],
    (yz + wx) * scale[1],
    0,
    (xz + wy) * scale[2],
    (yz - wx) * scale[2],
    (1 - (xx + yy)) * scale[2],
    0,
    pos[0],
    pos[1],
    pos[2],
    1,
  ]);
}

export function m4FromEulerTRS(pos: Vec3, rot: Vec3, scale: Vec3): Mat4 {
  return m4FromQuatTRS(pos, eulerXyzToQuat(rot), scale);
}

export function decomposeMatrixTRS(m: Mat4): {
  translation: Vec3;
  rotationEuler: Vec3;
  scale: Vec3;
} {
  const sx = Math.hypot(m[0], m[1], m[2]) || 1;
  const sy = Math.hypot(m[4], m[5], m[6]) || 1;
  const sz = Math.hypot(m[8], m[9], m[10]) || 1;

  const r00 = m[0] / sx;
  const r01 = m[4] / sy;
  const r02 = m[8] / sz;
  const r10 = m[1] / sx;
  const r11 = m[5] / sy;
  const r12 = m[9] / sz;
  const r20 = m[2] / sx;
  const r21 = m[6] / sy;
  const r22 = m[10] / sz;

  const ry = Math.asin(clamp(r02, -1, 1));
  let rx = 0;
  let rz = 0;
  if (Math.abs(r02) < 0.99999) {
    rx = Math.atan2(-r12, r22);
    rz = Math.atan2(-r01, r00);
  } else {
    rx = Math.atan2(r21, r11);
    rz = 0;
  }

  return {
    translation: [m[12], m[13], m[14]],
    rotationEuler: [rx, ry, rz],
    scale: [sx, sy, sz],
  };
}

export function m4Normal3(m: Mat4): Float32Array {
  const a00 = m[0];
  const a01 = m[4];
  const a02 = m[8];
  const a10 = m[1];
  const a11 = m[5];
  const a12 = m[9];
  const a20 = m[2];
  const a21 = m[6];
  const a22 = m[10];
  const c00 = a11 * a22 - a12 * a21;
  const c01 = -(a10 * a22 - a12 * a20);
  const c02 = a10 * a21 - a11 * a20;
  const c10 = -(a01 * a22 - a02 * a21);
  const c11 = a00 * a22 - a02 * a20;
  const c12 = -(a00 * a21 - a01 * a20);
  const c20 = a01 * a12 - a02 * a11;
  const c21 = -(a00 * a12 - a02 * a10);
  const c22 = a00 * a11 - a01 * a10;
  const det = a00 * c00 + a01 * c01 + a02 * c02 || 1;
  const inv = 1 / det;
  return new Float32Array([
    c00 * inv,
    c10 * inv,
    c20 * inv,
    c01 * inv,
    c11 * inv,
    c21 * inv,
    c02 * inv,
    c12 * inv,
    c22 * inv,
  ]);
}

export function transformPos(m: Mat4, x: number, y: number, z: number): Vec3 {
  return [
    m[0] * x + m[4] * y + m[8] * z + m[12],
    m[1] * x + m[5] * y + m[9] * z + m[13],
    m[2] * x + m[6] * y + m[10] * z + m[14],
  ];
}

export function transformNormal(
  nm: Float32Array,
  nx: number,
  ny: number,
  nz: number,
): Vec3 {
  const tx = nm[0] * nx + nm[3] * ny + nm[6] * nz;
  const ty = nm[1] * nx + nm[4] * ny + nm[7] * nz;
  const tz = nm[2] * nx + nm[5] * ny + nm[8] * nz;
  const len = Math.hypot(tx, ty, tz) || 1;
  return [tx / len, ty / len, tz / len];
}

export function computeGeometryBounds(positions: Float32Array): {
  min: Vec3;
  max: Vec3;
} {
  if (positions.length < 3) {
    return { min: [0, 0, 0], max: [0, 0, 0] };
  }
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  for (let i = 0; i + 2 < positions.length; i += 3) {
    const x = positions[i];
    const y = positions[i + 1];
    const z = positions[i + 2];
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
  }
  if (!Number.isFinite(minX)) {
    return { min: [0, 0, 0], max: [0, 0, 0] };
  }
  return { min: [minX, minY, minZ], max: [maxX, maxY, maxZ] };
}

export function encodeUtf8(text: string): Uint8Array {
  if (typeof TextEncoder !== "undefined") {
    return new TextEncoder().encode(text);
  }
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i += 1) {
    out[i] = text.charCodeAt(i) & 0xff;
  }
  return out;
}

export function decodeUtf8(bytes: Uint8Array): string {
  if (typeof TextDecoder !== "undefined") {
    return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  }
  let out = "";
  let i = 0;
  while (i < bytes.length) {
    const b0 = bytes[i++];
    if (b0 < 0x80) {
      out += String.fromCharCode(b0);
    } else if ((b0 & 0xe0) === 0xc0 && i < bytes.length) {
      const b1 = bytes[i++] & 0x3f;
      out += String.fromCharCode(((b0 & 0x1f) << 6) | b1);
    } else if ((b0 & 0xf0) === 0xe0 && i + 1 < bytes.length) {
      const b1 = bytes[i++] & 0x3f;
      const b2 = bytes[i++] & 0x3f;
      out += String.fromCharCode(((b0 & 0x0f) << 12) | (b1 << 6) | b2);
    } else if ((b0 & 0xf8) === 0xf0 && i + 2 < bytes.length) {
      const b1 = bytes[i++] & 0x3f;
      const b2 = bytes[i++] & 0x3f;
      const b3 = bytes[i++] & 0x3f;
      const cp =
        (((b0 & 0x07) << 18) | (b1 << 12) | (b2 << 6) | b3) - 0x10000;
      out += String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 0x3ff));
    } else {
      out += "\ufffd";
    }
  }
  return out;
}

export function classifyRigGroup(name: string): RigGroupName | null {
  const n = name.toLowerCase();
  if (/(weapon_l|left_weapon|sword_l|shield_l)/.test(n)) return "weapon_l";
  if (/(weapon_r|right_weapon|railgun|cannon|blade|sword_r|gun)/.test(n))
    return "weapon_r";
  if (/(arm_l|left_arm|shoulder_l|forearm_l|hand_l)/.test(n)) return "arm_l";
  if (/(arm_r|right_arm|shoulder_r|forearm_r|hand_r)/.test(n)) return "arm_r";
  if (/(leg_l|left_leg|thigh_l|shin_l|foot_l)/.test(n)) return "leg_l";
  if (/(leg_r|right_leg|thigh_r|shin_r|foot_r)/.test(n)) return "leg_r";
  if (/wings?|thruster|jetpack|fin/.test(n)) return "wings";
  if (/head|helmet|visor|crest/.test(n)) return "head";
  if (/torso|chest|core|cockpit/.test(n)) return "torso";
  if (/pelvis|waist|hip|root/.test(n)) return "pelvis";
  return null;
}

export function buildGlbBytes(meshes: ExportableMeshNode[]): Uint8Array {
  const exportable = meshes.filter((m) => m.geometry.triangles > 0);
  const binChunks: Uint8Array[] = [];
  let binOffset = 0;

  const bufferViews: Array<Record<string, unknown>> = [];
  const accessors: Array<Record<string, unknown>> = [];
  const materials: Array<Record<string, unknown>> = [];
  const gltfMeshes: Array<Record<string, unknown>> = [];
  const nodes: Array<Record<string, unknown>> = [];

  const appendAlignedChunk = (
    bytes: Uint8Array,
  ): { offset: number; byteLength: number } => {
    const start = binOffset;
    binChunks.push(bytes);
    binOffset += bytes.byteLength;
    const pad = (4 - (binOffset % 4)) % 4;
    if (pad > 0) {
      binChunks.push(new Uint8Array(pad));
      binOffset += pad;
    }
    return { offset: start, byteLength: bytes.byteLength };
  };

  for (let i = 0; i < exportable.length; i += 1) {
    const item = exportable[i];
    const pos = item.geometry.positions;
    const norm = item.geometry.normals;
    const idx = item.geometry.indices;

    const bounds = computeGeometryBounds(pos);

    const posView = appendAlignedChunk(
      new Uint8Array(pos.buffer, pos.byteOffset, pos.byteLength),
    );
    const normView = appendAlignedChunk(
      new Uint8Array(norm.buffer, norm.byteOffset, norm.byteLength),
    );
    const idxView = appendAlignedChunk(
      new Uint8Array(idx.buffer, idx.byteOffset, idx.byteLength),
    );

    const posBvIdx = bufferViews.length;
    bufferViews.push({
      buffer: 0,
      byteOffset: posView.offset,
      byteLength: posView.byteLength,
      target: 34962,
    });
    const normBvIdx = bufferViews.length;
    bufferViews.push({
      buffer: 0,
      byteOffset: normView.offset,
      byteLength: normView.byteLength,
      target: 34962,
    });
    const idxBvIdx = bufferViews.length;
    bufferViews.push({
      buffer: 0,
      byteOffset: idxView.offset,
      byteLength: idxView.byteLength,
      target: 34963,
    });

    const posAccIdx = accessors.length;
    accessors.push({
      bufferView: posBvIdx,
      componentType: 5126,
      count: pos.length / 3,
      type: "VEC3",
      min: bounds.min,
      max: bounds.max,
    });
    const normAccIdx = accessors.length;
    accessors.push({
      bufferView: normBvIdx,
      componentType: 5126,
      count: norm.length / 3,
      type: "VEC3",
    });
    const idxAccIdx = accessors.length;
    accessors.push({
      bufferView: idxBvIdx,
      componentType: 5125,
      count: idx.length,
      type: "SCALAR",
    });

    const baseRgb = hexToLinearRgb(item.material.color);
    const emissiveRgb = hexToLinearRgb(item.material.emissive);
    const matIdx = materials.length;
    materials.push({
      name: item.material.name,
      pbrMetallicRoughness: {
        baseColorFactor: [
          baseRgb[0],
          baseRgb[1],
          baseRgb[2],
          item.material.opacity,
        ],
        metallicFactor: item.material.metalness,
        roughnessFactor: item.material.roughness,
      },
      emissiveFactor: emissiveRgb,
      alphaMode:
        item.material.transparent || item.material.opacity < 1
          ? "BLEND"
          : "OPAQUE",
    });

    const meshIdx = gltfMeshes.length;
    gltfMeshes.push({
      name: item.name,
      primitives: [
        {
          attributes: { POSITION: posAccIdx, NORMAL: normAccIdx },
          indices: idxAccIdx,
          material: matIdx,
        },
      ],
    });

    nodes.push({
      name: item.name,
      mesh: meshIdx,
      translation: [...item.position],
      rotation: eulerXyzToQuat(item.rotation),
      scale: [...item.scale],
    });
  }

  const jsonPayload = {
    asset: { version: "2.0", generator: "cairn-studio" },
    scene: 0,
    scenes: [{ name: "studio-scene", nodes: nodes.map((_, idx) => idx) }],
    nodes,
    meshes: gltfMeshes,
    materials,
    buffers: [{ byteLength: binOffset }],
    bufferViews,
    accessors,
  };

  const jsonRaw = encodeUtf8(JSON.stringify(jsonPayload));
  const jsonPad = (4 - (jsonRaw.byteLength % 4)) % 4;
  const jsonChunkLen = jsonRaw.byteLength + jsonPad;
  const totalLen = 12 + 8 + jsonChunkLen + 8 + binOffset;

  const glb = new Uint8Array(totalLen);
  const view = new DataView(glb.buffer);

  view.setUint32(0, GLB_MAGIC, true);
  view.setUint32(4, 2, true);
  view.setUint32(8, totalLen, true);

  view.setUint32(12, jsonChunkLen, true);
  view.setUint32(16, GLB_CHUNK_JSON, true);
  glb.set(jsonRaw, 20);
  for (let p = 0; p < jsonPad; p += 1) {
    glb[20 + jsonRaw.byteLength + p] = 0x20;
  }

  const binHeaderOffset = 20 + jsonChunkLen;
  view.setUint32(binHeaderOffset, binOffset, true);
  view.setUint32(binHeaderOffset + 4, GLB_CHUNK_BIN, true);
  let writeCursor = binHeaderOffset + 8;
  for (const chunk of binChunks) {
    glb.set(chunk, writeCursor);
    writeCursor += chunk.byteLength;
  }

  return glb;
}

interface GltfJson {
  asset?: { version?: string; generator?: string };
  scene?: number;
  scenes?: Array<{ name?: string; nodes?: number[] }>;
  nodes?: Array<{
    name?: string;
    mesh?: number;
    children?: number[];
    translation?: number[];
    rotation?: number[];
    scale?: number[];
    matrix?: number[];
  }>;
  meshes?: Array<{
    name?: string;
    primitives?: Array<{
      attributes?: Record<string, number>;
      indices?: number;
      material?: number;
      mode?: number;
    }>;
  }>;
  materials?: Array<{
    name?: string;
    pbrMetallicRoughness?: {
      baseColorFactor?: number[];
      metallicFactor?: number;
      roughnessFactor?: number;
    };
    emissiveFactor?: number[];
    alphaMode?: string;
  }>;
  bufferViews?: Array<{
    buffer?: number;
    byteOffset?: number;
    byteLength?: number;
    byteStride?: number;
  }>;
  accessors?: Array<{
    bufferView?: number;
    byteOffset?: number;
    componentType?: number;
    count?: number;
    type?: string;
  }>;
}

function componentCountForType(typeStr: string | undefined): number {
  switch (typeStr) {
    case "SCALAR":
      return 1;
    case "VEC2":
      return 2;
    case "VEC3":
      return 3;
    case "VEC4":
    case "MAT2":
      return 4;
    case "MAT3":
      return 9;
    case "MAT4":
      return 16;
    default:
      throw new Error(`Unsupported glTF accessor type: ${String(typeStr)}`);
  }
}

function componentSizeBytes(componentType: number | undefined): number {
  switch (componentType) {
    case 5120: // BYTE
    case 5121: // UNSIGNED_BYTE
      return 1;
    case 5122: // SHORT
    case 5123: // UNSIGNED_SHORT
      return 2;
    case 5125: // UNSIGNED_INT
    case 5126: // FLOAT
      return 4;
    default:
      throw new Error(
        `Unsupported glTF accessor componentType: ${String(componentType)}`,
      );
  }
}

function resolveAccessorLayout(
  gltf: GltfJson,
  binLength: number,
  accessorIdx: number,
  elemBytes: number,
  expectedType?: string,
): {
  accessor: NonNullable<GltfJson["accessors"]>[number];
  count: number;
  bvOffset: number;
  accOffset: number;
  stride: number;
  bvLimit: number;
} {
  const accessor = gltf.accessors?.[accessorIdx];
  if (
    !accessor ||
    typeof accessor.count !== "number" ||
    !Number.isInteger(accessor.count) ||
    accessor.count < 0
  ) {
    throw new Error(`Invalid or missing glTF accessor ${accessorIdx}`);
  }
  if (expectedType && accessor.type !== expectedType) {
    throw new Error(`Expected ${expectedType} accessor at ${accessorIdx}`);
  }
  if (
    typeof accessor.bufferView !== "number" ||
    !Number.isInteger(accessor.bufferView) ||
    accessor.bufferView < 0
  ) {
    throw new Error(`Accessor ${accessorIdx} missing valid bufferView`);
  }
  const bv = gltf.bufferViews?.[accessor.bufferView];
  if (
    !bv ||
    typeof bv.byteLength !== "number" ||
    !Number.isInteger(bv.byteLength) ||
    bv.byteLength < 0
  ) {
    throw new Error(`Invalid or missing bufferView ${accessor.bufferView}`);
  }
  const bvOffset = bv.byteOffset ?? 0;
  const accOffset = accessor.byteOffset ?? 0;
  if (
    typeof bvOffset !== "number" ||
    !Number.isInteger(bvOffset) ||
    bvOffset < 0
  ) {
    throw new Error(`Invalid bufferView.byteOffset at ${accessor.bufferView}`);
  }
  if (
    typeof accOffset !== "number" ||
    !Number.isInteger(accOffset) ||
    accOffset < 0
  ) {
    throw new Error(`Invalid accessor.byteOffset at ${accessorIdx}`);
  }
  const stride = bv.byteStride ?? elemBytes;
  if (
    typeof stride !== "number" ||
    !Number.isInteger(stride) ||
    stride < elemBytes
  ) {
    throw new Error(`Invalid bufferView.byteStride at ${accessor.bufferView}`);
  }
  const bvEnd = bvOffset + bv.byteLength;
  if (bvEnd > binLength) {
    throw new Error(`bufferView ${accessor.bufferView} exceeds BIN bounds`);
  }
  const count = accessor.count;
  const neededEnd =
    bvOffset + accOffset + (count > 0 ? (count - 1) * stride + elemBytes : 0);
  if (neededEnd > bvEnd) {
    throw new Error(`Accessor ${accessorIdx} exceeds bufferView/BIN bounds`);
  }
  return { accessor, count, bvOffset, accOffset, stride, bvLimit: bvEnd };
}

function readAccessorFloat3(
  gltf: GltfJson,
  binView: DataView,
  binLength: number,
  accessorIdx: number,
): Float32Array {
  const pre = gltf.accessors?.[accessorIdx];
  const compCount = componentCountForType(pre?.type);
  if (compCount < 3) {
    throw new Error(`Expected VEC3 accessor at ${accessorIdx}`);
  }
  const compSize = componentSizeBytes(pre?.componentType);
  if (pre?.componentType !== 5126) {
    throw new Error(
      `Expected FLOAT (5126) accessor for VEC3 at ${accessorIdx}, got ${pre?.componentType}`,
    );
  }
  const { count, bvOffset, accOffset, stride } = resolveAccessorLayout(
    gltf,
    binLength,
    accessorIdx,
    3 * compSize,
  );

  const out = new Float32Array(count * 3);
  for (let i = 0; i < count; i += 1) {
    const base = bvOffset + accOffset + i * stride;
    const x = binView.getFloat32(base, true);
    const y = binView.getFloat32(base + 4, true);
    const z = binView.getFloat32(base + 8, true);
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
      throw new Error(`Non-finite float in accessor ${accessorIdx} at vertex ${i}`);
    }
    out[i * 3] = x;
    out[i * 3 + 1] = y;
    out[i * 3 + 2] = z;
  }
  return out;
}

function readAccessorIndices(
  gltf: GltfJson,
  binView: DataView,
  binLength: number,
  accessorIdx: number,
): Uint32Array {
  const pre = gltf.accessors?.[accessorIdx];
  const compSize = componentSizeBytes(pre?.componentType);
  const { accessor, count, bvOffset, accOffset, stride } = resolveAccessorLayout(
    gltf,
    binLength,
    accessorIdx,
    compSize,
    "SCALAR",
  );

  const out = new Uint32Array(count);
  for (let i = 0; i < count; i += 1) {
    const base = bvOffset + accOffset + i * stride;
    if (accessor.componentType === 5125) {
      out[i] = binView.getUint32(base, true);
    } else if (accessor.componentType === 5123) {
      out[i] = binView.getUint16(base, true);
    } else if (accessor.componentType === 5121) {
      out[i] = binView.getUint8(base);
    } else {
      throw new Error(
        `Unsupported index componentType: ${String(accessor.componentType)}`,
      );
    }
  }
  return out;
}

function computeFlatNormals(
  positions: Float32Array,
  indices: Uint32Array,
): Float32Array {
  const normals = new Float32Array(positions.length);
  for (let i = 0; i + 2 < indices.length; i += 3) {
    const i0 = indices[i] * 3;
    const i1 = indices[i + 1] * 3;
    const i2 = indices[i + 2] * 3;
    if (
      i0 + 2 >= positions.length ||
      i1 + 2 >= positions.length ||
      i2 + 2 >= positions.length
    ) {
      continue;
    }
    const ax = positions[i1] - positions[i0];
    const ay = positions[i1 + 1] - positions[i0 + 1];
    const az = positions[i1 + 2] - positions[i0 + 2];
    const bx = positions[i2] - positions[i0];
    const by = positions[i2 + 1] - positions[i0 + 1];
    const bz = positions[i2 + 2] - positions[i0 + 2];
    const nx = ay * bz - az * by;
    const ny = az * bx - ax * bz;
    const nz = ax * by - ay * bx;
    for (const idx of [i0, i1, i2]) {
      normals[idx] += nx;
      normals[idx + 1] += ny;
      normals[idx + 2] += nz;
    }
  }
  for (let i = 0; i + 2 < normals.length; i += 3) {
    const len = Math.hypot(normals[i], normals[i + 1], normals[i + 2]);
    if (len > 1e-6) {
      normals[i] /= len;
      normals[i + 1] /= len;
      normals[i + 2] /= len;
    } else {
      normals[i] = 0;
      normals[i + 1] = 1;
      normals[i + 2] = 0;
    }
  }
  return normals;
}

export function parseGlbBytes(bytes: Uint8Array): ParsedGlbScene {
  if (!(bytes instanceof Uint8Array)) {
    throw new Error("GLB input must be a Uint8Array");
  }
  if (bytes.byteLength > MAX_GLB_BYTES) {
    throw new Error(
      `GLB exceeds ${MAX_GLB_BYTES} byte limit (${bytes.byteLength} bytes)`,
    );
  }
  if (bytes.byteLength < 20) {
    throw new Error("GLB buffer too short for header and JSON chunk");
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = view.getUint32(0, true);
  if (magic !== GLB_MAGIC) {
    throw new Error(`Invalid GLB magic: 0x${magic.toString(16)}`);
  }
  const version = view.getUint32(4, true);
  if (version !== 2) {
    throw new Error(`Unsupported GLB version: ${version}`);
  }
  const declaredLen = view.getUint32(8, true);
  if (declaredLen < 20 || declaredLen > bytes.byteLength) {
    throw new Error(
      `Invalid GLB length header: ${declaredLen} vs ${bytes.byteLength} bytes`,
    );
  }

  const jsonChunkLen = view.getUint32(12, true);
  const jsonChunkType = view.getUint32(16, true);
  if (jsonChunkType !== GLB_CHUNK_JSON) {
    throw new Error(`Expected JSON chunk first, got 0x${jsonChunkType.toString(16)}`);
  }
  if (20 + jsonChunkLen > declaredLen) {
    throw new Error("GLB JSON chunk exceeds declared length");
  }

  let binBytes: Uint8Array = new Uint8Array(0);
  let cursor = 20 + jsonChunkLen;
  while (cursor < declaredLen) {
    if (cursor + 8 > declaredLen) {
      throw new Error("Truncated GLB chunk header");
    }
    const chunkLen = view.getUint32(cursor, true);
    const chunkType = view.getUint32(cursor + 4, true);
    const dataStart = cursor + 8;
    const dataEnd = dataStart + chunkLen;
    if (dataEnd > declaredLen) {
      throw new Error("GLB chunk exceeds declared length");
    }
    if (chunkType === GLB_CHUNK_BIN && binBytes.byteLength === 0) {
      binBytes = bytes.subarray(dataStart, dataEnd);
    }
    cursor = dataEnd;
  }

  const jsonStr = decodeUtf8(bytes.subarray(20, 20 + jsonChunkLen));
  let gltf: GltfJson;
  try {
    gltf = JSON.parse(jsonStr) as GltfJson;
  } catch (err) {
    throw new Error(
      `Malformed GLB JSON chunk: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (!gltf || typeof gltf !== "object" || !gltf.asset?.version?.startsWith("2.")) {
    throw new Error("GLB asset.version must be 2.x");
  }

  const rawNodes = Array.isArray(gltf.nodes) ? gltf.nodes : [];
  const rawMeshes = Array.isArray(gltf.meshes) ? gltf.meshes : [];
  const rawMaterials = Array.isArray(gltf.materials) ? gltf.materials : [];
  const binView = new DataView(
    binBytes.buffer,
    binBytes.byteOffset,
    binBytes.byteLength,
  );
  const binLength = binBytes.byteLength;

  const parentByIndex = new Map<number, number>();
  for (let i = 0; i < rawNodes.length; i += 1) {
    const raw = rawNodes[i];
    if (!raw || typeof raw !== "object") {
      throw new Error(`Invalid glTF node at index ${i}`);
    }
    const children = raw.children;
    if (Array.isArray(children)) {
      for (const childIdx of children) {
        if (
          typeof childIdx === "number" &&
          Number.isInteger(childIdx) &&
          childIdx >= 0 &&
          childIdx < rawNodes.length
        ) {
          parentByIndex.set(childIdx, i);
        }
      }
    }
  }

  const hierarchy: ParsedGlbHierarchyNode[] = rawNodes.map((raw, idx) => {
    if (!raw || typeof raw !== "object") {
      throw new Error(`Invalid glTF node at index ${idx}`);
    }
    const name =
      typeof raw.name === "string" && raw.name.trim()
        ? raw.name.trim()
        : `node-${idx}`;
    const hasMatrix = Array.isArray(raw.matrix) && raw.matrix.length === 16;
    let translation: Vec3 = [0, 0, 0];
    let rotationQuat: Quat = [0, 0, 0, 1];
    let scale: Vec3 = [1, 1, 1];
    let localMatrix: Mat4;

    if (hasMatrix && raw.matrix) {
      localMatrix = new Float32Array(raw.matrix.map((v) => (Number.isFinite(v) ? v : 0)));
      const decomp = decomposeMatrixTRS(localMatrix);
      translation = decomp.translation;
      rotationQuat = eulerXyzToQuat(decomp.rotationEuler);
      scale = decomp.scale;
    } else {
      if (isFiniteVec3(raw.translation)) {
        translation = [raw.translation[0], raw.translation[1], raw.translation[2]];
      }
      if (
        Array.isArray(raw.rotation) &&
        raw.rotation.length === 4 &&
        raw.rotation.every((v) => typeof v === "number" && Number.isFinite(v))
      ) {
        rotationQuat = [
          raw.rotation[0],
          raw.rotation[1],
          raw.rotation[2],
          raw.rotation[3],
        ];
      }
      if (isFiniteVec3(raw.scale)) {
        scale = [raw.scale[0], raw.scale[1], raw.scale[2]];
      }
      localMatrix = m4FromQuatTRS(translation, rotationQuat, scale);
    }

    const children = Array.isArray(raw.children)
      ? raw.children.filter(
          (c): c is number =>
            typeof c === "number" && Number.isInteger(c) && c >= 0 && c < rawNodes.length,
        )
      : [];

    return {
      index: idx,
      parentIndex: parentByIndex.get(idx) ?? null,
      children,
      name,
      rigGroup: classifyRigGroup(name),
      translation,
      rotationQuat,
      scale,
      hasMatrix,
      localMatrix,
    };
  });

  const activeSceneIdx =
    typeof gltf.scene === "number" && gltf.scenes?.[gltf.scene] ? gltf.scene : 0;
  let rootIndices = gltf.scenes?.[activeSceneIdx]?.nodes;
  if (!Array.isArray(rootIndices) || rootIndices.length === 0) {
    rootIndices = hierarchy
      .filter((n) => n.parentIndex === null)
      .map((n) => n.index);
  }
  rootIndices = rootIndices.filter(
    (idx) => typeof idx === "number" && idx >= 0 && idx < hierarchy.length,
  );

  const parsedEntries: ParsedGlbNodeEntry[] = [];
  const rigSet = new Set<RigGroupName>();
  const visited = new Set<number>();

  let totalVertices = 0;
  let totalTriangles = 0;
  const sceneMin: Vec3 = [Infinity, Infinity, Infinity];
  const sceneMax: Vec3 = [-Infinity, -Infinity, -Infinity];

  const visitNode = (
    nodeIdx: number,
    parentWorld: Mat4,
    inheritedRig: RigGroupName | null,
  ): void => {
    if (visited.has(nodeIdx)) return;
    visited.add(nodeIdx);

    const hNode = hierarchy[nodeIdx];
    const rawNode = rawNodes[nodeIdx];
    if (!hNode || !rawNode) return;

    const rigGroup = hNode.rigGroup ?? inheritedRig;
    if (rigGroup) rigSet.add(rigGroup);

    const worldMatrix = m4Multiply(parentWorld, hNode.localMatrix);
    const localDecomp = decomposeMatrixTRS(hNode.localMatrix);
    const worldDecomp = decomposeMatrixTRS(worldMatrix);

    if (typeof rawNode.mesh === "number" && rawMeshes[rawNode.mesh]) {
      const gltfMesh = rawMeshes[rawNode.mesh];
      const meshName =
        typeof gltfMesh.name === "string" && gltfMesh.name.trim()
          ? gltfMesh.name.trim()
          : hNode.name;
      const primitives = Array.isArray(gltfMesh.primitives)
        ? gltfMesh.primitives
        : [];

      for (let pIdx = 0; pIdx < primitives.length; pIdx += 1) {
        const prim = primitives[pIdx];
        if (!prim || (prim.mode !== undefined && prim.mode !== 4)) continue;
        const posAccIdx = prim.attributes?.POSITION;
        if (typeof posAccIdx !== "number") continue;

        const positions = readAccessorFloat3(gltf, binView, binLength, posAccIdx);
        const vertexCount = positions.length / 3;
        if (vertexCount === 0) continue;

        let indices: Uint32Array;
        if (typeof prim.indices === "number") {
          indices = readAccessorIndices(gltf, binView, binLength, prim.indices);
        } else {
          indices = new Uint32Array(vertexCount);
          for (let k = 0; k < vertexCount; k += 1) indices[k] = k;
        }
        if (indices.length < 3) continue;
        for (let k = 0; k < indices.length; k += 1) {
          if (indices[k] >= vertexCount) {
            throw new Error(
              `Primitive index ${indices[k]} out of bounds (vertexCount=${vertexCount})`,
            );
          }
        }

        let normals: Float32Array;
        if (typeof prim.attributes?.NORMAL === "number") {
          normals = readAccessorFloat3(
            gltf,
            binView,
            binLength,
            prim.attributes.NORMAL,
          );
          if (normals.length !== positions.length) {
            normals = computeFlatNormals(positions, indices);
          }
        } else {
          normals = computeFlatNormals(positions, indices);
        }

        const bounds = computeGeometryBounds(positions);
        const triangles = Math.floor(indices.length / 3);
        totalVertices += vertexCount;
        totalTriangles += triangles;

        for (const cx of [bounds.min[0], bounds.max[0]]) {
          for (const cy of [bounds.min[1], bounds.max[1]]) {
            for (const cz of [bounds.min[2], bounds.max[2]]) {
              const wp = transformPos(worldMatrix, cx, cy, cz);
              sceneMin[0] = Math.min(sceneMin[0], wp[0]);
              sceneMin[1] = Math.min(sceneMin[1], wp[1]);
              sceneMin[2] = Math.min(sceneMin[2], wp[2]);
              sceneMax[0] = Math.max(sceneMax[0], wp[0]);
              sceneMax[1] = Math.max(sceneMax[1], wp[1]);
              sceneMax[2] = Math.max(sceneMax[2], wp[2]);
            }
          }
        }

        const rawMat =
          typeof prim.material === "number"
            ? rawMaterials[prim.material]
            : undefined;
        const pbr = rawMat?.pbrMetallicRoughness;
        const baseFactor =
          Array.isArray(pbr?.baseColorFactor) && pbr.baseColorFactor.length >= 3
            ? pbr.baseColorFactor
            : [1, 1, 1, 1];
        const emissiveFactor =
          Array.isArray(rawMat?.emissiveFactor) &&
          rawMat.emissiveFactor.length >= 3
            ? rawMat.emissiveFactor
            : [0, 0, 0];
        const opacity = clamp(
          typeof baseFactor[3] === "number" && Number.isFinite(baseFactor[3])
            ? baseFactor[3]
            : 1,
          0,
          1,
        );
        const transparent = rawMat?.alphaMode === "BLEND" || opacity < 0.999;

        const entryName =
          primitives.length > 1 ? `${hNode.name}#${pIdx}` : hNode.name;
        const matName =
          typeof rawMat?.name === "string" && rawMat.name.trim()
            ? rawMat.name.trim()
            : `mat-${entryName}`;

        parsedEntries.push({
          nodeIndex: nodeIdx,
          parentIndex: hNode.parentIndex,
          name: entryName,
          rigGroup,
          translation: hNode.translation,
          rotationQuat: hNode.rotationQuat,
          rotationEuler: localDecomp.rotationEuler,
          scale: hNode.scale,
          worldMatrix,
          worldPosition: worldDecomp.translation,
          worldRotationEuler: worldDecomp.rotationEuler,
          worldScale: worldDecomp.scale,
          meshName,
          primitiveIndex: pIdx,
          geometry: {
            type: "GlbMeshGeometry",
            positions,
            normals,
            indices,
            vertices: vertexCount,
            triangles,
            boundsMin: bounds.min,
            boundsMax: bounds.max,
          },
          material: {
            uuid: `glb-mat-${nodeIdx}-${pIdx}`,
            name: matName,
            type: "MeshStandardMaterial",
            color: linearRgbToHex(baseFactor),
            emissive: linearRgbToHex(emissiveFactor),
            metalness: clamp(
              typeof pbr?.metallicFactor === "number" &&
                Number.isFinite(pbr.metallicFactor)
                ? pbr.metallicFactor
                : 1,
              0,
              1,
            ),
            roughness: clamp(
              typeof pbr?.roughnessFactor === "number" &&
                Number.isFinite(pbr.roughnessFactor)
                ? pbr.roughnessFactor
                : 1,
              0,
              1,
            ),
            opacity,
            transparent,
            wireframe: false,
          },
        });
      }
    }

    for (const childIdx of hNode.children) {
      visitNode(childIdx, worldMatrix, rigGroup);
    }
  };

  const identity = m4Identity();
  for (const rootIdx of rootIndices) {
    visitNode(rootIdx, identity, null);
  }
  // Visit any unreferenced mesh nodes as well
  for (let i = 0; i < hierarchy.length; i += 1) {
    if (!visited.has(i)) {
      visitNode(i, identity, null);
    }
  }

  if (!Number.isFinite(sceneMin[0])) {
    sceneMin.splice(0, 3, 0, 0, 0);
    sceneMax.splice(0, 3, 0, 0, 0);
  }

  return {
    ok: true,
    generator:
      typeof gltf.asset?.generator === "string"
        ? gltf.asset.generator
        : "unknown",
    nodes: parsedEntries,
    hierarchy,
    rootIndices,
    rigGroups: Array.from(rigSet),
    totalVertices,
    totalTriangles,
    boundsMin: sceneMin,
    boundsMax: sceneMax,
  };
}
