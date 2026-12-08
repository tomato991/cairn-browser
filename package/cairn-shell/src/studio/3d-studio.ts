// Offline WebGL2 Cook-Torrance GGX PBR Studio + window.__cairnThreeDevTools v1 contract.

type Vec3 = [number, number, number];
type Mat4 = Float32Array;
type ExportFormat = "glb" | "obj" | "stl";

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

interface MeshGeometryData {
  type: string;
  positions: Float32Array;
  normals: Float32Array;
  indices: Uint32Array;
  vertices: number;
  triangles: number;
}

interface StudioMeshNode {
  uuid: string;
  name: string;
  type: "Mesh" | "LineSegments";
  visible: boolean;
  position: Vec3;
  rotation: Vec3;
  scale: Vec3;
  material: MaterialState;
  geometry: MeshGeometryData;
  gpu?: {
    vao: WebGLVertexArrayObject;
    posBuf: WebGLBuffer;
    normBuf: WebGLBuffer;
    idxBuf: WebGLBuffer;
    wireVao: WebGLVertexArrayObject;
    wirePosBuf: WebGLBuffer;
    wireVertexCount: number;
  };
}

interface StudioLight {
  uuid: string;
  name: string;
  type: "DirectionalLight" | "PointLight";
  color: string;
  intensity: number;
  position: Vec3;
  castShadow: boolean;
}

interface StudioCamera {
  uuid: string;
  name: string;
  type: "PerspectiveCamera";
  position: Vec3;
  lookAt: Vec3;
  fov: number;
  near: number;
  far: number;
  yaw: number;
  pitch: number;
  distance: number;
}

export interface CairnThreeDevToolsV1 {
  readonly version: "1.0.0";
  readonly adapter: "cairn-studio";
  detect(): {
    detected: true;
    adapter: "cairn-studio";
    threeRevision: string | null;
    renderer: "webgl2-native" | "webgl2" | "webgl1" | "webgpu";
    hasScene: true;
    hasRenderer: true;
    hasCamera: true;
    capabilities: string[];
  };
  inspect(opts?: { maxNodes?: number; maxDepth?: number }): {
    truncated: boolean;
    totalVisited: number;
    nodes: Array<{
      uuid: string;
      name: string;
      type: string;
      depth: number;
      parentUuid: string | null;
      visible: boolean;
      position: Vec3;
      rotation: Vec3;
      scale: Vec3;
      material?: {
        uuid: string;
        name: string;
        type: string;
        color: string | null;
        emissive: string | null;
        metalness: number | null;
        roughness: number | null;
        opacity: number | null;
        transparent: boolean;
        wireframe: boolean;
      };
      geometry?: {
        type: string;
        vertices: number;
        triangles: number;
      };
    }>;
    lights: Array<{
      uuid: string;
      name: string;
      type: string;
      color: string;
      intensity: number;
      position: Vec3;
      castShadow: boolean;
    }>;
    cameras: Array<{
      uuid: string;
      name: string;
      type: string;
      position: Vec3;
      lookAt: Vec3;
      fov: number | null;
      near: number;
      far: number;
    }>;
  };
  patchMaterial(req: {
    targetUuid?: string;
    targetName?: string;
    material: {
      color?: string;
      emissive?: string;
      metalness?: number;
      roughness?: number;
      opacity?: number;
      transparent?: boolean;
      wireframe?: boolean;
    };
  }): {
    ok: boolean;
    targetUuid: string;
    targetName: string;
    before: Record<string, unknown>;
    after: Record<string, unknown>;
    error?: string;
  };
  tuneLight(req: {
    targetUuid?: string;
    targetName?: string;
    light: {
      color?: string;
      intensity?: number;
      position?: Vec3;
      castShadow?: boolean;
    };
  }): {
    ok: boolean;
    targetUuid: string;
    targetName: string;
    before: Record<string, unknown>;
    after: Record<string, unknown>;
    error?: string;
  };
  setCameraPose(req: {
    position?: Vec3;
    lookAt?: Vec3;
    fov?: number;
    near?: number;
    far?: number;
  }): {
    ok: boolean;
    position: Vec3;
    lookAt: Vec3;
    fov: number;
    near: number;
    far: number;
    matrixWorld: number[];
    projectionMatrix: number[];
  };
  getPerfStats(): {
    calls: number;
    triangles: number;
    points: number;
    lines: number;
    geometries: number;
    textures: number;
    programs: number;
    drawCountTotal: number;
    viewport: { width: number; height: number; dpr: number };
  };
  requestRender(): void;
  exportModel(format: ExportFormat): {
    format: ExportFormat;
    filename: string;
    bytes: number;
    data: Uint8Array;
  };
}

const SCENE_ROOT_UUID = "scene-root";
const HEX_6_RE = /^#[0-9a-fA-F]{6}$/;
const HEX_3_RE = /^#[0-9a-fA-F]{3}$/;

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

function normalizeHexColor(raw: unknown): string | null {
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

function hexToSrgb01(hex: string): Vec3 {
  const norm = normalizeHexColor(hex) ?? "#ffffff";
  return [
    parseInt(norm.slice(1, 3), 16) / 255,
    parseInt(norm.slice(3, 5), 16) / 255,
    parseInt(norm.slice(5, 7), 16) / 255,
  ];
}

function hexToLinearRgb(hex: string): Vec3 {
  const [r, g, b] = hexToSrgb01(hex);
  return [Math.pow(r, 2.2), Math.pow(g, 2.2), Math.pow(b, 2.2)];
}

function isFiniteVec3(v: unknown): v is Vec3 {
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

// --- Column-Major Matrix & Euler Math ---

function m4Multiply(a: Mat4, b: Mat4): Mat4 {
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

function m4Perspective(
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

function computeCameraBasis(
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

function m4LookAt(eye: Vec3, target: Vec3): Mat4 {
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

function m4CameraWorld(eye: Vec3, target: Vec3): Mat4 {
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

function eulerXyzToQuat(rot: Vec3): [number, number, number, number] {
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

function m4FromEulerTRS(pos: Vec3, rot: Vec3, scale: Vec3): Mat4 {
  const [qx, qy, qz, qw] = eulerXyzToQuat(rot);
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

function m4Normal3(m: Mat4): Float32Array {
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

function transformPos(m: Mat4, x: number, y: number, z: number): Vec3 {
  return [
    m[0] * x + m[4] * y + m[8] * z + m[12],
    m[1] * x + m[5] * y + m[9] * z + m[13],
    m[2] * x + m[6] * y + m[10] * z + m[14],
  ];
}

function transformNormal(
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

// --- Procedural 3D Geometry Builders ---

function finalizeIndexedGeometry(
  type: string,
  pos: number[],
  norm: number[],
  idx: number[],
): MeshGeometryData {
  return {
    type,
    positions: new Float32Array(pos),
    normals: new Float32Array(norm),
    indices: new Uint32Array(idx),
    vertices: pos.length / 3,
    triangles: idx.length / 3,
  };
}

function pushQuad(
  pos: number[],
  norm: number[],
  idx: number[],
  p0: Vec3,
  p1: Vec3,
  p2: Vec3,
  p3: Vec3,
): void {
  const ax = p1[0] - p0[0];
  const ay = p1[1] - p0[1];
  const az = p1[2] - p0[2];
  const bx = p2[0] - p0[0];
  const by = p2[1] - p0[1];
  const bz = p2[2] - p0[2];
  let nx = ay * bz - az * by;
  let ny = az * bx - ax * bz;
  let nz = ax * by - ay * bx;
  const len = Math.hypot(nx, ny, nz) || 1;
  nx /= len;
  ny /= len;
  nz /= len;

  const base = pos.length / 3;
  pos.push(...p0, ...p1, ...p2, ...p3);
  norm.push(nx, ny, nz, nx, ny, nz, nx, ny, nz, nx, ny, nz);
  idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
}

function buildChamferedPrism(
  sides: number,
  outerR: number,
  innerR: number,
  halfH: number,
  bevelH: number,
): MeshGeometryData {
  const pos: number[] = [];
  const norm: number[] = [];
  const idx: number[] = [];
  const bodyH = halfH - bevelH;

  const ring = (r: number, y: number): Vec3[] => {
    const pts: Vec3[] = [];
    for (let i = 0; i < sides; i += 1) {
      const a = (i / sides) * Math.PI * 2;
      pts.push([Math.cos(a) * r, y, Math.sin(a) * r]);
    }
    return pts;
  };

  const topCap = ring(innerR, halfH);
  const topShoulder = ring(outerR, bodyH);
  const botShoulder = ring(outerR, -bodyH);
  const botCap = ring(innerR, -halfH);

  for (let i = 0; i < sides; i += 1) {
    const next = (i + 1) % sides;
    // Top bevel (CCW outward)
    pushQuad(
      pos,
      norm,
      idx,
      topShoulder[next],
      topShoulder[i],
      topCap[i],
      topCap[next],
    );
    // Main side wall (CCW outward)
    pushQuad(
      pos,
      norm,
      idx,
      botShoulder[next],
      botShoulder[i],
      topShoulder[i],
      topShoulder[next],
    );
    // Bottom bevel (CCW outward)
    pushQuad(
      pos,
      norm,
      idx,
      botCap[next],
      botCap[i],
      botShoulder[i],
      botShoulder[next],
    );
  }

  // Top cap fan (+Y normal)
  const topCenterIdx = pos.length / 3;
  pos.push(0, halfH, 0);
  norm.push(0, 1, 0);
  const topRingStart = pos.length / 3;
  for (let i = 0; i < sides; i += 1) {
    pos.push(...topCap[i]);
    norm.push(0, 1, 0);
  }
  for (let i = 0; i < sides; i += 1) {
    const next = (i + 1) % sides;
    idx.push(topCenterIdx, topRingStart + next, topRingStart + i);
  }

  // Bottom cap fan (-Y normal)
  const botCenterIdx = pos.length / 3;
  pos.push(0, -halfH, 0);
  norm.push(0, -1, 0);
  const botRingStart = pos.length / 3;
  for (let i = 0; i < sides; i += 1) {
    pos.push(...botCap[i]);
    norm.push(0, -1, 0);
  }
  for (let i = 0; i < sides; i += 1) {
    const next = (i + 1) % sides;
    idx.push(botCenterIdx, botRingStart + i, botRingStart + next);
  }

  return finalizeIndexedGeometry("ChamferedPrismGeometry", pos, norm, idx);
}

function buildTorus(
  majorR: number,
  minorR: number,
  radialSegs: number,
  tubularSegs: number,
): MeshGeometryData {
  const pos: number[] = [];
  const norm: number[] = [];
  const idx: number[] = [];

  for (let j = 0; j <= radialSegs; j += 1) {
    const v = (j / radialSegs) * Math.PI * 2;
    const cv = Math.cos(v);
    const sv = Math.sin(v);
    for (let i = 0; i <= tubularSegs; i += 1) {
      const u = (i / tubularSegs) * Math.PI * 2;
      const cu = Math.cos(u);
      const su = Math.sin(u);
      const x = (majorR + minorR * cv) * cu;
      const y = minorR * sv;
      const z = (majorR + minorR * cv) * su;
      pos.push(x, y, z);
      norm.push(cv * cu, sv, cv * su);
    }
  }

  const stride = tubularSegs + 1;
  for (let j = 1; j <= radialSegs; j += 1) {
    for (let i = 1; i <= tubularSegs; i += 1) {
      const a = stride * j + i - 1;
      const b = stride * (j - 1) + i - 1;
      const c = stride * (j - 1) + i;
      const d = stride * j + i;
      idx.push(a, b, d, b, c, d);
    }
  }

  return finalizeIndexedGeometry("TorusGeometry", pos, norm, idx);
}

function buildSphere(
  radius: number,
  widthSegs: number,
  heightSegs: number,
): MeshGeometryData {
  const pos: number[] = [];
  const norm: number[] = [];
  const idx: number[] = [];

  for (let y = 0; y <= heightSegs; y += 1) {
    const v = y / heightSegs;
    const phi = v * Math.PI;
    const sinPhi = Math.sin(phi);
    const cosPhi = Math.cos(phi);
    for (let x = 0; x <= widthSegs; x += 1) {
      const u = x / widthSegs;
      const theta = u * Math.PI * 2;
      const nx = -Math.cos(theta) * sinPhi;
      const ny = cosPhi;
      const nz = Math.sin(theta) * sinPhi;
      pos.push(radius * nx, radius * ny, radius * nz);
      norm.push(nx, ny, nz);
    }
  }

  const stride = widthSegs + 1;
  for (let y = 0; y < heightSegs; y += 1) {
    for (let x = 0; x < widthSegs; x += 1) {
      const a = y * stride + x + 1;
      const b = y * stride + x;
      const c = (y + 1) * stride + x;
      const d = (y + 1) * stride + x + 1;
      if (y !== 0) idx.push(a, b, d);
      if (y !== heightSegs - 1) idx.push(b, c, d);
    }
  }

  return finalizeIndexedGeometry("SphereGeometry", pos, norm, idx);
}

function buildCylinder(
  radius: number,
  height: number,
  radialSegs: number,
): MeshGeometryData {
  const pos: number[] = [];
  const norm: number[] = [];
  const idx: number[] = [];
  const halfH = height * 0.5;

  // Side walls
  for (let y = 0; y <= 1; y += 1) {
    const py = y === 0 ? halfH : -halfH;
    for (let x = 0; x <= radialSegs; x += 1) {
      const theta = (x / radialSegs) * Math.PI * 2;
      const nx = Math.sin(theta);
      const nz = Math.cos(theta);
      pos.push(radius * nx, py, radius * nz);
      norm.push(nx, 0, nz);
    }
  }

  const stride = radialSegs + 1;
  for (let x = 0; x < radialSegs; x += 1) {
    const a = x;
    const b = stride + x;
    const c = stride + x + 1;
    const d = x + 1;
    idx.push(a, b, d, b, c, d);
  }

  // Caps
  const addCap = (top: boolean) => {
    const cy = top ? halfH : -halfH;
    const ny = top ? 1 : -1;
    const center = pos.length / 3;
    pos.push(0, cy, 0);
    norm.push(0, ny, 0);
    const ringStart = pos.length / 3;
    for (let x = 0; x <= radialSegs; x += 1) {
      const theta = (x / radialSegs) * Math.PI * 2;
      pos.push(radius * Math.sin(theta), cy, radius * Math.cos(theta));
      norm.push(0, ny, 0);
    }
    for (let x = 0; x < radialSegs; x += 1) {
      if (top) idx.push(center, ringStart + x, ringStart + x + 1);
      else idx.push(center, ringStart + x + 1, ringStart + x);
    }
  };

  addCap(true);
  addCap(false);
  return finalizeIndexedGeometry("CylinderGeometry", pos, norm, idx);
}

function buildGridGeometry(halfExtent: number, step: number): MeshGeometryData {
  const pos: number[] = [];
  const norm: number[] = [];
  const idx: number[] = [];
  for (let v = -halfExtent; v <= halfExtent + 1e-4; v += step) {
    const p0 = pos.length / 3;
    pos.push(v, 0, -halfExtent, v, 0, halfExtent);
    norm.push(0, 1, 0, 0, 1, 0);
    idx.push(p0, p0 + 1);

    const p1 = pos.length / 3;
    pos.push(-halfExtent, 0, v, halfExtent, 0, v);
    norm.push(0, 1, 0, 0, 1, 0);
    idx.push(p1, p1 + 1);
  }
  return {
    type: "GridGeometry",
    positions: new Float32Array(pos),
    normals: new Float32Array(norm),
    indices: new Uint32Array(idx),
    vertices: pos.length / 3,
    triangles: 0,
  };
}

// --- WebGL2 PBR Shaders ---

const MESH_VS = `#version 300 es
precision highp float;
layout(location = 0) in vec3 aPosition;
layout(location = 1) in vec3 aNormal;

uniform mat4 uMVP;
uniform mat4 uModel;
uniform mat3 uNormalMat;

out vec3 vWorldPos;
out vec3 vNormal;

void main() {
  vec4 wp = uModel * vec4(aPosition, 1.0);
  vWorldPos = wp.xyz;
  vNormal = normalize(uNormalMat * aNormal);
  gl_Position = uMVP * vec4(aPosition, 1.0);
}
`;

const MESH_FS = `#version 300 es
precision highp float;

in vec3 vWorldPos;
in vec3 vNormal;

uniform vec3 uCameraPos;
uniform vec4 uBaseColor;
uniform vec3 uEmissive;
uniform float uMetallic;
uniform float uRoughness;

uniform int uLightCount;
uniform vec3 uLightPos[4];
uniform vec3 uLightColor[4];
uniform float uLightIntensity[4];
uniform int uLightType[4];

out vec4 fragColor;

const float PI = 3.14159265359;

float distributionGGX(vec3 N, vec3 H, float roughness) {
  float a = roughness * roughness;
  float a2 = a * a;
  float NdotH = max(dot(N, H), 0.0);
  float NdotH2 = NdotH * NdotH;
  float denom = NdotH2 * (a2 - 1.0) + 1.0;
  return a2 / max(PI * denom * denom, 0.0001);
}

float geometrySchlickGGX(float NdotV, float roughness) {
  float r = roughness + 1.0;
  float k = (r * r) / 8.0;
  return NdotV / max(NdotV * (1.0 - k) + k, 0.0001);
}

float geometrySmith(vec3 N, vec3 V, vec3 L, float roughness) {
  float NdotV = max(dot(N, V), 0.0);
  float NdotL = max(dot(N, L), 0.0);
  return geometrySchlickGGX(NdotV, roughness) * geometrySchlickGGX(NdotL, roughness);
}

vec3 fresnelSchlick(float cosTheta, vec3 F0) {
  return F0 + (1.0 - F0) * pow(clamp(1.0 - cosTheta, 0.0, 1.0), 5.0);
}

vec3 fresnelSchlickRoughness(float cosTheta, vec3 F0, float roughness) {
  return F0 + (max(vec3(1.0 - roughness), F0) - F0) * pow(clamp(1.0 - cosTheta, 0.0, 1.0), 5.0);
}

void main() {
  vec3 N = normalize(vNormal);
  vec3 V = normalize(uCameraPos - vWorldPos);
  vec3 albedo = uBaseColor.rgb;
  float metallic = clamp(uMetallic, 0.0, 1.0);
  float roughness = clamp(uRoughness, 0.04, 1.0);

  vec3 F0 = mix(vec3(0.04), albedo, metallic);
  vec3 Lo = vec3(0.0);

  for (int i = 0; i < 4; i++) {
    if (i >= uLightCount) break;
    vec3 L;
    float attenuation = 1.0;
    if (uLightType[i] == 0) {
      L = normalize(uLightPos[i]);
    } else {
      vec3 delta = uLightPos[i] - vWorldPos;
      float dist = length(delta);
      L = delta / max(dist, 0.0001);
      attenuation = 1.0 / (1.0 + 0.045 * dist * dist);
    }

    vec3 H = normalize(V + L);
    float NdotL = max(dot(N, L), 0.0);
    if (NdotL > 0.0) {
      float NDF = distributionGGX(N, H, roughness);
      float G = geometrySmith(N, V, L, roughness);
      vec3 F = fresnelSchlick(max(dot(H, V), 0.0), F0);

      vec3 num = NDF * G * F;
      float denom = 4.0 * max(dot(N, V), 0.0) * NdotL + 0.0001;
      vec3 specular = num / denom;

      vec3 kD = (vec3(1.0) - F) * (1.0 - metallic);
      vec3 radiance = uLightColor[i] * uLightIntensity[i] * attenuation;
      Lo += (kD * albedo / PI + specular) * radiance * NdotL;
    }
  }

  // Procedural studio hemisphere IBL approximation
  vec3 R = reflect(-V, N);
  float hemiT = N.y * 0.5 + 0.5;
  vec3 skyEnv = vec3(0.16, 0.23, 0.36);
  vec3 groundEnv = vec3(0.04, 0.05, 0.07);
  vec3 ambientIrradiance = mix(groundEnv, skyEnv, hemiT);
  vec3 Fenv = fresnelSchlickRoughness(max(dot(N, V), 0.0), F0, roughness);
  vec3 kDEnv = (vec3(1.0) - Fenv) * (1.0 - metallic);
  vec3 refEnv = mix(groundEnv, skyEnv * 1.45, R.y * 0.5 + 0.5) * (1.0 - 0.65 * roughness);
  vec3 ambient = kDEnv * albedo * ambientIrradiance + Fenv * refEnv;

  vec3 color = ambient + Lo + uEmissive;
  // ACES Filmic tone mapping
  color = (color * (2.51 * color + 0.03)) / (color * (2.43 * color + 0.59) + 0.14);
  color = pow(max(color, vec3(0.0)), vec3(1.0 / 2.2));
  fragColor = vec4(color, uBaseColor.a);
}
`;

const LINE_VS = `#version 300 es
precision highp float;
layout(location = 0) in vec3 aPosition;
uniform mat4 uVP;
void main() {
  gl_Position = uVP * vec4(aPosition, 1.0);
}
`;

const LINE_FS = `#version 300 es
precision highp float;
uniform vec4 uLineColor;
out vec4 fragColor;
void main() {
  fragColor = uLineColor;
}
`;

// --- Binary GLB / ASCII OBJ / Binary STL Exporters ---

function encodeUtf8(text: string): Uint8Array {
  if (typeof TextEncoder !== "undefined") {
    return new TextEncoder().encode(text);
  }
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i += 1) {
    out[i] = text.charCodeAt(i) & 0xff;
  }
  return out;
}

function buildGlbBytes(meshes: StudioMeshNode[]): Uint8Array {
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

    const minPos: Vec3 = [Infinity, Infinity, Infinity];
    const maxPos: Vec3 = [-Infinity, -Infinity, -Infinity];
    for (let k = 0; k < pos.length; k += 3) {
      minPos[0] = Math.min(minPos[0], pos[k]);
      minPos[1] = Math.min(minPos[1], pos[k + 1]);
      minPos[2] = Math.min(minPos[2], pos[k + 2]);
      maxPos[0] = Math.max(maxPos[0], pos[k]);
      maxPos[1] = Math.max(maxPos[1], pos[k + 1]);
      maxPos[2] = Math.max(maxPos[2], pos[k + 2]);
    }
    if (!Number.isFinite(minPos[0])) {
      minPos.splice(0, 3, 0, 0, 0);
      maxPos.splice(0, 3, 0, 0, 0);
    }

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
      min: minPos,
      max: maxPos,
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

  // Header
  view.setUint32(0, 0x46546c67, true); // 'glTF'
  view.setUint32(4, 2, true);
  view.setUint32(8, totalLen, true);

  // JSON Chunk
  view.setUint32(12, jsonChunkLen, true);
  view.setUint32(16, 0x4e4f534a, true); // 'JSON'
  glb.set(jsonRaw, 20);
  for (let p = 0; p < jsonPad; p += 1) {
    glb[20 + jsonRaw.byteLength + p] = 0x20;
  }

  // BIN Chunk
  const binHeaderOffset = 20 + jsonChunkLen;
  view.setUint32(binHeaderOffset, binOffset, true);
  view.setUint32(binHeaderOffset + 4, 0x004e4942, true); // 'BIN\0'
  let writeCursor = binHeaderOffset + 8;
  for (const chunk of binChunks) {
    glb.set(chunk, writeCursor);
    writeCursor += chunk.byteLength;
  }

  return glb;
}

function buildObjBytes(meshes: StudioMeshNode[]): Uint8Array {
  const lines: string[] = ["# Cairn 3D Studio OBJ Export"];
  let vertexBase = 1;

  for (const item of meshes) {
    if (item.geometry.triangles <= 0) continue;
    lines.push(`o ${item.name}`);
    const model = m4FromEulerTRS(item.position, item.rotation, item.scale);
    const nMat = m4Normal3(model);
    const pos = item.geometry.positions;
    const norm = item.geometry.normals;
    const idx = item.geometry.indices;
    const vCount = pos.length / 3;

    for (let i = 0; i < vCount; i += 1) {
      const wp = transformPos(
        model,
        pos[i * 3],
        pos[i * 3 + 1],
        pos[i * 3 + 2],
      );
      lines.push(
        `v ${wp[0].toFixed(6)} ${wp[1].toFixed(6)} ${wp[2].toFixed(6)}`,
      );
    }
    for (let i = 0; i < vCount; i += 1) {
      const wn = transformNormal(
        nMat,
        norm[i * 3],
        norm[i * 3 + 1],
        norm[i * 3 + 2],
      );
      lines.push(
        `vn ${wn[0].toFixed(6)} ${wn[1].toFixed(6)} ${wn[2].toFixed(6)}`,
      );
    }
    for (let i = 0; i + 2 < idx.length; i += 3) {
      const a = vertexBase + idx[i];
      const b = vertexBase + idx[i + 1];
      const c = vertexBase + idx[i + 2];
      lines.push(`f ${a}//${a} ${b}//${b} ${c}//${c}`);
    }
    vertexBase += vCount;
  }

  return encodeUtf8(`${lines.join("\n")}\n`);
}

function buildStlBytes(meshes: StudioMeshNode[]): Uint8Array {
  const exportable = meshes.filter((m) => m.geometry.triangles > 0);
  let totalTriangles = 0;
  for (const item of exportable) {
    totalTriangles += item.geometry.triangles;
  }

  const out = new Uint8Array(84 + totalTriangles * 50);
  const header = encodeUtf8("Cairn 3D Studio Binary STL");
  out.set(header.slice(0, 80), 0);

  const view = new DataView(out.buffer);
  view.setUint32(80, totalTriangles, true);

  let offset = 84;
  for (const item of exportable) {
    const model = m4FromEulerTRS(item.position, item.rotation, item.scale);
    const pos = item.geometry.positions;
    const idx = item.geometry.indices;

    for (let i = 0; i + 2 < idx.length; i += 3) {
      const ia = idx[i] * 3;
      const ib = idx[i + 1] * 3;
      const ic = idx[i + 2] * 3;
      const v0 = transformPos(model, pos[ia], pos[ia + 1], pos[ia + 2]);
      const v1 = transformPos(model, pos[ib], pos[ib + 1], pos[ib + 2]);
      const v2 = transformPos(model, pos[ic], pos[ic + 1], pos[ic + 2]);

      const ux = v1[0] - v0[0];
      const uy = v1[1] - v0[1];
      const uz = v1[2] - v0[2];
      const vx = v2[0] - v0[0];
      const vy = v2[1] - v0[1];
      const vz = v2[2] - v0[2];
      let nx = uy * vz - uz * vy;
      let ny = uz * vx - ux * vz;
      let nz = ux * vy - uy * vx;
      const len = Math.hypot(nx, ny, nz) || 1;
      nx /= len;
      ny /= len;
      nz /= len;

      view.setFloat32(offset, nx, true);
      view.setFloat32(offset + 4, ny, true);
      view.setFloat32(offset + 8, nz, true);
      view.setFloat32(offset + 12, v0[0], true);
      view.setFloat32(offset + 16, v0[1], true);
      view.setFloat32(offset + 20, v0[2], true);
      view.setFloat32(offset + 24, v1[0], true);
      view.setFloat32(offset + 28, v1[1], true);
      view.setFloat32(offset + 32, v1[2], true);
      view.setFloat32(offset + 36, v2[0], true);
      view.setFloat32(offset + 40, v2[1], true);
      view.setFloat32(offset + 44, v2[2], true);
      view.setUint16(offset + 48, 0, true);
      offset += 50;
    }
  }

  return out;
}

// --- Scene Initialization & Controller ---

function createDefaultScene(): {
  meshes: StudioMeshNode[];
  lights: StudioLight[];
  camera: StudioCamera;
} {
  const meshes: StudioMeshNode[] = [
    {
      uuid: "node-hero-prism",
      name: "hero-prism",
      type: "Mesh",
      visible: true,
      position: [0, 0.95, 0],
      rotation: [0, 0.35, 0],
      scale: [1, 1, 1],
      material: {
        uuid: "mat-hero-prism",
        name: "titanium-cyan",
        type: "MeshStandardMaterial",
        color: "#64d2ff",
        emissive: "#081a24",
        metalness: 0.72,
        roughness: 0.24,
        opacity: 1,
        transparent: false,
        wireframe: false,
      },
      geometry: buildChamferedPrism(8, 0.72, 0.56, 0.95, 0.18),
    },
    {
      uuid: "node-torus-ring",
      name: "torus-ring",
      type: "Mesh",
      visible: true,
      position: [0, 0.98, 0],
      rotation: [0.52, 0.22, 0.18],
      scale: [1, 1, 1],
      material: {
        uuid: "mat-torus-ring",
        name: "brushed-gold",
        type: "MeshStandardMaterial",
        color: "#f5b041",
        emissive: "#000000",
        metalness: 0.88,
        roughness: 0.2,
        opacity: 1,
        transparent: false,
        wireframe: false,
      },
      geometry: buildTorus(1.18, 0.14, 40, 24),
    },
    {
      uuid: "node-calibration-sphere",
      name: "calibration-sphere",
      type: "Mesh",
      visible: true,
      position: [-1.75, 0.52, 0.75],
      rotation: [0, 0, 0],
      scale: [1, 1, 1],
      material: {
        uuid: "mat-calibration-sphere",
        name: "ceramic-white",
        type: "MeshStandardMaterial",
        color: "#e2e8f0",
        emissive: "#000000",
        metalness: 0.08,
        roughness: 0.15,
        opacity: 1,
        transparent: false,
        wireframe: false,
      },
      geometry: buildSphere(0.52, 36, 24),
    },
    {
      uuid: "node-brushed-cylinder",
      name: "brushed-cylinder",
      type: "Mesh",
      visible: true,
      position: [1.75, 0.62, -0.65],
      rotation: [0, 0, 0],
      scale: [1, 1, 1],
      material: {
        uuid: "mat-brushed-cylinder",
        name: "emerald-alloy",
        type: "MeshStandardMaterial",
        color: "#34d399",
        emissive: "#000000",
        metalness: 0.65,
        roughness: 0.32,
        opacity: 1,
        transparent: false,
        wireframe: false,
      },
      geometry: buildCylinder(0.42, 1.24, 36),
    },
    {
      uuid: "node-pedestal-disc",
      name: "pedestal-disc",
      type: "Mesh",
      visible: true,
      position: [0, -0.08, 0],
      rotation: [0, 0, 0],
      scale: [1, 1, 1],
      material: {
        uuid: "mat-pedestal-disc",
        name: "obsidian-plinth",
        type: "MeshStandardMaterial",
        color: "#222b3a",
        emissive: "#000000",
        metalness: 0.15,
        roughness: 0.78,
        opacity: 1,
        transparent: false,
        wireframe: false,
      },
      geometry: buildCylinder(2.55, 0.16, 48),
    },
    {
      uuid: "node-ground-grid",
      name: "ground-grid",
      type: "LineSegments",
      visible: true,
      position: [0, -0.165, 0],
      rotation: [0, 0, 0],
      scale: [1, 1, 1],
      material: {
        uuid: "mat-ground-grid",
        name: "grid-lines",
        type: "LineBasicMaterial",
        color: "#283548",
        emissive: "#000000",
        metalness: 0,
        roughness: 1,
        opacity: 0.85,
        transparent: true,
        wireframe: false,
      },
      geometry: buildGridGeometry(6, 0.5),
    },
  ];

  const lights: StudioLight[] = [
    {
      uuid: "light-key",
      name: "key-light",
      type: "DirectionalLight",
      color: "#fff5e6",
      intensity: 2.8,
      position: [4.5, 6.5, 5.0],
      castShadow: true,
    },
    {
      uuid: "light-rim",
      name: "rim-light",
      type: "DirectionalLight",
      color: "#64d2ff",
      intensity: 1.9,
      position: [-5.0, 3.8, -4.5],
      castShadow: false,
    },
    {
      uuid: "light-fill",
      name: "fill-light",
      type: "PointLight",
      color: "#a78bfa",
      intensity: 1.4,
      position: [0.0, 2.5, -5.0],
      castShadow: false,
    },
  ];

  const camera: StudioCamera = {
    uuid: "cam-main",
    name: "studio-camera",
    type: "PerspectiveCamera",
    position: [4.6, 3.1, 5.2],
    lookAt: [0, 0.7, 0],
    fov: 42,
    near: 0.05,
    far: 200,
    yaw: 0,
    pitch: 0,
    distance: 7,
  };
  syncSphericalFromPosition(camera);

  return { meshes, lights, camera };
}

function syncSphericalFromPosition(cam: StudioCamera): void {
  const dx = cam.position[0] - cam.lookAt[0];
  const dy = cam.position[1] - cam.lookAt[1];
  const dz = cam.position[2] - cam.lookAt[2];
  const dist = Math.max(0.25, Math.hypot(dx, dy, dz));
  cam.distance = dist;
  cam.pitch = clamp(Math.asin(clamp(dy / dist, -1, 1)), -1.48, 1.48);
  cam.yaw = Math.atan2(dx, dz);
}

function syncPositionFromSpherical(cam: StudioCamera): void {
  const cp = Math.cos(cam.pitch);
  cam.position = [
    cam.lookAt[0] + cam.distance * cp * Math.sin(cam.yaw),
    cam.lookAt[1] + cam.distance * Math.sin(cam.pitch),
    cam.lookAt[2] + cam.distance * cp * Math.cos(cam.yaw),
  ];
}

function createStudioController() {
  const scene = createDefaultScene();
  const canvas = document.getElementById(
    "studio-viewport",
  ) as HTMLCanvasElement | null;
  const fallbackBanner = document.getElementById("webgl-fallback");
  const rendererBadge = document.getElementById("renderer-badge");

  let gl: WebGL2RenderingContext | null = null;
  if (canvas && typeof canvas.getContext === "function") {
    try {
      gl = canvas.getContext("webgl2", {
        antialias: true,
        preserveDrawingBuffer: true,
      });
    } catch {
      gl = null;
    }
  }

  let globalWireframe = false;
  let dirty = false;
  let rafId = 0;
  let drawCountTotal = 0;
  let lastFrameCalls = 0;
  let lastFrameTriangles = 0;
  let lastFrameLines = 0;
  let selectedNodeUuid = scene.meshes[0].uuid;
  let selectedLightUuid = scene.lights[0].uuid;

  // WebGL2 program state
  let meshProgram: WebGLProgram | null = null;
  let lineProgram: WebGLProgram | null = null;
  const meshUniforms: Record<string, WebGLUniformLocation | null> = {};
  let lineVpLoc: WebGLUniformLocation | null = null;
  let lineColorLoc: WebGLUniformLocation | null = null;

  const compileShader = (
    ctx: WebGL2RenderingContext,
    type: number,
    src: string,
  ): WebGLShader => {
    const sh = ctx.createShader(type);
    if (!sh) throw new Error("Failed to allocate WebGL2 shader");
    ctx.shaderSource(sh, src);
    ctx.compileShader(sh);
    if (!ctx.getShaderParameter(sh, ctx.COMPILE_STATUS)) {
      const log = ctx.getShaderInfoLog(sh) || "Shader compile error";
      ctx.deleteShader(sh);
      throw new Error(log);
    }
    return sh;
  };

  const linkProgram = (
    ctx: WebGL2RenderingContext,
    vsSrc: string,
    fsSrc: string,
  ): WebGLProgram => {
    const vs = compileShader(ctx, ctx.VERTEX_SHADER, vsSrc);
    const fs = compileShader(ctx, ctx.FRAGMENT_SHADER, fsSrc);
    const prog = ctx.createProgram();
    if (!prog) throw new Error("Failed to allocate WebGL2 program");
    ctx.attachShader(prog, vs);
    ctx.attachShader(prog, fs);
    ctx.linkProgram(prog);
    ctx.deleteShader(vs);
    ctx.deleteShader(fs);
    if (!ctx.getProgramParameter(prog, ctx.LINK_STATUS)) {
      const log = ctx.getProgramInfoLog(prog) || "Program link error";
      ctx.deleteProgram(prog);
      throw new Error(log);
    }
    return prog;
  };

  const initWebGL = (ctx: WebGL2RenderingContext): boolean => {
    try {
      meshProgram = linkProgram(ctx, MESH_VS, MESH_FS);
      lineProgram = linkProgram(ctx, LINE_VS, LINE_FS);
      for (const name of [
        "uMVP",
        "uModel",
        "uNormalMat",
        "uCameraPos",
        "uBaseColor",
        "uEmissive",
        "uMetallic",
        "uRoughness",
        "uLightCount",
        "uLightPos",
        "uLightColor",
        "uLightIntensity",
        "uLightType",
      ]) {
        meshUniforms[name] = ctx.getUniformLocation(meshProgram, name);
      }
      lineVpLoc = ctx.getUniformLocation(lineProgram, "uVP");
      lineColorLoc = ctx.getUniformLocation(lineProgram, "uLineColor");

      for (const node of scene.meshes) {
        const vao = ctx.createVertexArray();
        const posBuf = ctx.createBuffer();
        const normBuf = ctx.createBuffer();
        const idxBuf = ctx.createBuffer();
        const wireVao = ctx.createVertexArray();
        const wirePosBuf = ctx.createBuffer();
        if (!vao || !posBuf || !normBuf || !idxBuf || !wireVao || !wirePosBuf) {
          throw new Error("Failed to allocate WebGL2 buffers");
        }

        ctx.bindVertexArray(vao);
        ctx.bindBuffer(ctx.ARRAY_BUFFER, posBuf);
        ctx.bufferData(
          ctx.ARRAY_BUFFER,
          node.geometry.positions,
          ctx.STATIC_DRAW,
        );
        ctx.enableVertexAttribArray(0);
        ctx.vertexAttribPointer(0, 3, ctx.FLOAT, false, 0, 0);

        ctx.bindBuffer(ctx.ARRAY_BUFFER, normBuf);
        ctx.bufferData(
          ctx.ARRAY_BUFFER,
          node.geometry.normals,
          ctx.STATIC_DRAW,
        );
        ctx.enableVertexAttribArray(1);
        ctx.vertexAttribPointer(1, 3, ctx.FLOAT, false, 0, 0);

        ctx.bindBuffer(ctx.ELEMENT_ARRAY_BUFFER, idxBuf);
        ctx.bufferData(
          ctx.ELEMENT_ARRAY_BUFFER,
          node.geometry.indices,
          ctx.STATIC_DRAW,
        );
        ctx.bindVertexArray(null);

        let wireVertexCount = 0;
        if (node.geometry.triangles > 0) {
          const idx = node.geometry.indices;
          const pos = node.geometry.positions;
          const wireVerts = new Float32Array(idx.length * 2 * 3);
          let wi = 0;
          for (let i = 0; i + 2 < idx.length; i += 3) {
            const pairs: Array<[number, number]> = [
              [idx[i], idx[i + 1]],
              [idx[i + 1], idx[i + 2]],
              [idx[i + 2], idx[i]],
            ];
            for (const [a, b] of pairs) {
              wireVerts[wi++] = pos[a * 3];
              wireVerts[wi++] = pos[a * 3 + 1];
              wireVerts[wi++] = pos[a * 3 + 2];
              wireVerts[wi++] = pos[b * 3];
              wireVerts[wi++] = pos[b * 3 + 1];
              wireVerts[wi++] = pos[b * 3 + 2];
            }
          }
          wireVertexCount = idx.length * 2;
          ctx.bindVertexArray(wireVao);
          ctx.bindBuffer(ctx.ARRAY_BUFFER, wirePosBuf);
          ctx.bufferData(ctx.ARRAY_BUFFER, wireVerts, ctx.STATIC_DRAW);
          ctx.enableVertexAttribArray(0);
          ctx.vertexAttribPointer(0, 3, ctx.FLOAT, false, 0, 0);
          ctx.bindVertexArray(null);
        }

        node.gpu = {
          vao,
          posBuf,
          normBuf,
          idxBuf,
          wireVao,
          wirePosBuf,
          wireVertexCount,
        };
      }
      return true;
    } catch {
      return false;
    }
  };

  if (gl && !initWebGL(gl)) {
    gl = null;
  }

  if (!gl) {
    if (fallbackBanner) fallbackBanner.hidden = false;
    if (rendererBadge) {
      rendererBadge.textContent = "2D Fallback";
      rendererBadge.setAttribute("data-mode", "fallback");
    }
  }

  const getViewportMetrics = () => {
    const dpr =
      typeof window !== "undefined"
        ? clamp(window.devicePixelRatio || 1, 1, 2)
        : 1;
    const cssW = canvas?.clientWidth || canvas?.width || 1280;
    const cssH = canvas?.clientHeight || canvas?.height || 720;
    const width = Math.max(1, Math.floor(cssW * dpr));
    const height = Math.max(1, Math.floor(cssH * dpr));
    return { width, height, dpr };
  };

  const computeSceneStats = () => {
    let tris = 0;
    let lines = 0;
    let calls = 0;
    for (const node of scene.meshes) {
      if (!node.visible) continue;
      if (node.type === "LineSegments") {
        lines += node.geometry.indices.length / 2;
        calls += 1;
      } else {
        const useWire = node.material.wireframe || globalWireframe;
        if (!node.material.wireframe) {
          tris += node.geometry.triangles;
          calls += 1;
        }
        if (useWire) {
          lines += node.geometry.indices.length;
          calls += 1;
        }
      }
    }
    return { calls, tris, lines };
  };

  const renderFrame = (): void => {
    drawCountTotal += 1;
    const { width, height } = getViewportMetrics();
    if (canvas && (canvas.width !== width || canvas.height !== height)) {
      canvas.width = width;
      canvas.height = height;
    }

    const stats = computeSceneStats();
    lastFrameCalls = stats.calls;
    lastFrameTriangles = stats.tris;
    lastFrameLines = stats.lines;

    if (!gl || !meshProgram || !lineProgram) {
      syncTelemetryHud();
      return;
    }

    gl.viewport(0, 0, width, height);
    gl.clearColor(0.043, 0.051, 0.071, 1.0); // #0B0D12
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.enable(gl.DEPTH_TEST);

    const proj = m4Perspective(
      scene.camera.fov,
      width / height,
      scene.camera.near,
      scene.camera.far,
    );
    const view = m4LookAt(scene.camera.position, scene.camera.lookAt);
    const vp = m4Multiply(proj, view);

    // 1. Grid / LineSegments
    for (const node of scene.meshes) {
      if (!node.visible || node.type !== "LineSegments" || !node.gpu) continue;
      const model = m4FromEulerTRS(node.position, node.rotation, node.scale);
      const mvp = m4Multiply(vp, model);
      const lineRgb = hexToSrgb01(node.material.color);
      gl.useProgram(lineProgram);
      gl.uniformMatrix4fv(lineVpLoc, false, mvp);
      gl.uniform4f(
        lineColorLoc,
        lineRgb[0],
        lineRgb[1],
        lineRgb[2],
        node.material.opacity,
      );
      gl.bindVertexArray(node.gpu.vao);
      gl.drawElements(
        gl.LINES,
        node.geometry.indices.length,
        gl.UNSIGNED_INT,
        0,
      );
    }

    // 2. PBR Triangle Meshes (opaque first, then transparent)
    const uploadLights = (ctx: WebGL2RenderingContext) => {
      const count = Math.min(4, scene.lights.length);
      const posArr = new Float32Array(12);
      const colArr = new Float32Array(12);
      const intArr = new Float32Array(4);
      const typeArr = new Int32Array(4);
      for (let i = 0; i < count; i += 1) {
        const l = scene.lights[i];
        posArr[i * 3] = l.position[0];
        posArr[i * 3 + 1] = l.position[1];
        posArr[i * 3 + 2] = l.position[2];
        const rgb = hexToLinearRgb(l.color);
        colArr[i * 3] = rgb[0];
        colArr[i * 3 + 1] = rgb[1];
        colArr[i * 3 + 2] = rgb[2];
        intArr[i] = l.intensity;
        typeArr[i] = l.type === "DirectionalLight" ? 0 : 1;
      }
      ctx.uniform1i(meshUniforms.uLightCount, count);
      ctx.uniform3fv(meshUniforms.uLightPos, posArr);
      ctx.uniform3fv(meshUniforms.uLightColor, colArr);
      ctx.uniform1fv(meshUniforms.uLightIntensity, intArr);
      ctx.uniform1iv(meshUniforms.uLightType, typeArr);
    };

    const drawMeshPass = (transparentPass: boolean) => {
      if (!gl || !meshProgram) return;
      gl.useProgram(meshProgram);
      gl.uniform3fv(meshUniforms.uCameraPos, scene.camera.position);
      uploadLights(gl);

      if (transparentPass) {
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
        gl.depthMask(false);
      } else {
        gl.disable(gl.BLEND);
        gl.depthMask(true);
      }

      for (const node of scene.meshes) {
        if (
          !node.visible ||
          node.type !== "Mesh" ||
          !node.gpu ||
          node.material.wireframe
        )
          continue;
        const isTrans =
          node.material.transparent || node.material.opacity < 0.999;
        if (isTrans !== transparentPass) continue;

        const model = m4FromEulerTRS(node.position, node.rotation, node.scale);
        const mvp = m4Multiply(vp, model);
        const normalMat = m4Normal3(model);
        const baseRgb = hexToLinearRgb(node.material.color);
        const emissiveRgb = hexToLinearRgb(node.material.emissive);

        gl.uniformMatrix4fv(meshUniforms.uMVP, false, mvp);
        gl.uniformMatrix4fv(meshUniforms.uModel, false, model);
        gl.uniformMatrix3fv(meshUniforms.uNormalMat, false, normalMat);
        gl.uniform4f(
          meshUniforms.uBaseColor,
          baseRgb[0],
          baseRgb[1],
          baseRgb[2],
          node.material.opacity,
        );
        gl.uniform3fv(meshUniforms.uEmissive, emissiveRgb);
        gl.uniform1f(meshUniforms.uMetallic, node.material.metalness);
        gl.uniform1f(meshUniforms.uRoughness, node.material.roughness);

        gl.bindVertexArray(node.gpu.vao);
        gl.drawElements(
          gl.TRIANGLES,
          node.geometry.indices.length,
          gl.UNSIGNED_INT,
          0,
        );
      }
      gl.depthMask(true);
      gl.disable(gl.BLEND);
    };

    gl.enable(gl.POLYGON_OFFSET_FILL);
    gl.polygonOffset(1.0, 1.0);
    drawMeshPass(false);
    drawMeshPass(true);
    gl.disable(gl.POLYGON_OFFSET_FILL);

    // 3. Wireframe Edges (per-node or global)
    gl.useProgram(lineProgram);
    for (const node of scene.meshes) {
      if (
        !node.visible ||
        node.type !== "Mesh" ||
        !node.gpu ||
        node.gpu.wireVertexCount === 0
      )
        continue;
      if (!node.material.wireframe && !globalWireframe) continue;
      const model = m4FromEulerTRS(node.position, node.rotation, node.scale);
      const mvp = m4Multiply(vp, model);
      const wireRgb = node.material.wireframe
        ? hexToSrgb01(node.material.color)
        : [0.39, 0.82, 1.0];
      gl.uniformMatrix4fv(lineVpLoc, false, mvp);
      gl.uniform4f(lineColorLoc, wireRgb[0], wireRgb[1], wireRgb[2], 0.92);
      gl.bindVertexArray(node.gpu.wireVao);
      gl.drawArrays(gl.LINES, 0, node.gpu.wireVertexCount);
    }
    gl.bindVertexArray(null);
    syncTelemetryHud();
  };

  const scheduleFrame = (): void => {
    if (rafId !== 0) return;
    if (typeof globalThis.requestAnimationFrame === "function") {
      rafId = globalThis.requestAnimationFrame(frameTick);
    } else {
      dirty = false;
      renderFrame();
    }
  };

  const frameTick = (): void => {
    rafId = 0;
    if (!dirty) return;
    dirty = false;
    renderFrame();
    if (dirty) {
      scheduleFrame();
    }
  };

  const markDirty = (): void => {
    dirty = true;
    scheduleFrame();
  };

  // --- Inspector UI Synchronization ---

  const sceneTreeEl = document.getElementById("scene-tree-list");
  const nodeCountPill = document.getElementById("node-count-pill");
  const statCallsEl = document.getElementById("stat-calls");
  const statTrisEl = document.getElementById("stat-tris");
  const statDrawsEl = document.getElementById("stat-draws");
  const statViewportEl = document.getElementById("stat-viewport");

  const matTargetSelect = document.getElementById(
    "mat-target-select",
  ) as HTMLSelectElement | null;
  const matTargetBadge = document.getElementById("mat-target-badge");
  const matColorInput = document.getElementById(
    "mat-color",
  ) as HTMLInputElement | null;
  const matEmissiveInput = document.getElementById(
    "mat-emissive",
  ) as HTMLInputElement | null;
  const matMetalnessInput = document.getElementById(
    "mat-metalness",
  ) as HTMLInputElement | null;
  const matMetalnessVal = document.getElementById("mat-metalness-val");
  const matRoughnessInput = document.getElementById(
    "mat-roughness",
  ) as HTMLInputElement | null;
  const matRoughnessVal = document.getElementById("mat-roughness-val");
  const matOpacityInput = document.getElementById(
    "mat-opacity",
  ) as HTMLInputElement | null;
  const matOpacityVal = document.getElementById("mat-opacity-val");
  const matWireframeInput = document.getElementById(
    "mat-wireframe",
  ) as HTMLInputElement | null;
  const matVisibleInput = document.getElementById(
    "mat-visible",
  ) as HTMLInputElement | null;

  const lightTargetSelect = document.getElementById(
    "light-target-select",
  ) as HTMLSelectElement | null;
  const lightTargetBadge = document.getElementById("light-target-badge");
  const lightColorInput = document.getElementById(
    "light-color",
  ) as HTMLInputElement | null;
  const lightIntensityInput = document.getElementById(
    "light-intensity",
  ) as HTMLInputElement | null;
  const lightIntensityVal = document.getElementById("light-intensity-val");
  const lightCastShadowInput = document.getElementById(
    "light-cast-shadow",
  ) as HTMLInputElement | null;

  const camFovInput = document.getElementById(
    "cam-fov",
  ) as HTMLInputElement | null;
  const camFovVal = document.getElementById("cam-fov-val");
  const camPosReadout = document.getElementById("cam-pos-readout");
  const camLookReadout = document.getElementById("cam-look-readout");

  function syncTelemetryHud(): void {
    const vp = getViewportMetrics();
    if (statCallsEl) statCallsEl.textContent = String(lastFrameCalls);
    if (statTrisEl) statTrisEl.textContent = String(lastFrameTriangles);
    if (statDrawsEl) statDrawsEl.textContent = String(drawCountTotal);
    if (statViewportEl) statViewportEl.textContent = `${vp.width}x${vp.height}`;
  }

  function syncSceneTreeUi(): void {
    if (!sceneTreeEl) return;
    sceneTreeEl.textContent = "";
    if (nodeCountPill)
      nodeCountPill.textContent = `${scene.meshes.length} nodes`;

    for (const node of scene.meshes) {
      const li = document.createElement("li");
      li.className =
        node.uuid === selectedNodeUuid ? "tree-item is-selected" : "tree-item";
      li.setAttribute("role", "option");
      li.setAttribute("aria-selected", String(node.uuid === selectedNodeUuid));

      const left = document.createElement("span");
      left.className = "tree-item-main";
      const swatch = document.createElement("span");
      swatch.className = "tree-swatch";
      swatch.style.backgroundColor = node.material.color;
      const nameSpan = document.createElement("span");
      nameSpan.className = "tree-name";
      nameSpan.textContent = node.name;
      left.append(swatch, nameSpan);

      const kindSpan = document.createElement("span");
      kindSpan.className = "tree-kind";
      kindSpan.textContent =
        node.geometry.triangles > 0 ? `${node.geometry.triangles}t` : "grid";

      li.append(left, kindSpan);
      li.addEventListener("click", () => {
        selectedNodeUuid = node.uuid;
        syncInspectorUi();
      });
      sceneTreeEl.appendChild(li);
    }

    for (const light of scene.lights) {
      const li = document.createElement("li");
      li.className =
        light.uuid === selectedLightUuid
          ? "tree-item is-selected"
          : "tree-item";
      li.setAttribute("role", "option");
      li.setAttribute(
        "aria-selected",
        String(light.uuid === selectedLightUuid),
      );

      const left = document.createElement("span");
      left.className = "tree-item-main";
      const swatch = document.createElement("span");
      swatch.className = "tree-swatch";
      swatch.style.backgroundColor = light.color;
      const nameSpan = document.createElement("span");
      nameSpan.className = "tree-name";
      nameSpan.textContent = light.name;
      left.append(swatch, nameSpan);

      const kindSpan = document.createElement("span");
      kindSpan.className = "tree-kind";
      kindSpan.textContent = light.type === "DirectionalLight" ? "dir" : "pt";

      li.append(left, kindSpan);
      li.addEventListener("click", () => {
        selectedLightUuid = light.uuid;
        syncInspectorUi();
      });
      sceneTreeEl.appendChild(li);
    }
  }

  function syncInspectorUi(): void {
    syncSceneTreeUi();

    if (matTargetSelect && matTargetSelect.options.length === 0) {
      for (const node of scene.meshes) {
        const opt = document.createElement("option");
        opt.value = node.uuid;
        opt.textContent = node.name;
        matTargetSelect.appendChild(opt);
      }
    }
    const activeNode =
      scene.meshes.find((m) => m.uuid === selectedNodeUuid) ?? scene.meshes[0];
    if (activeNode) {
      if (matTargetSelect) matTargetSelect.value = activeNode.uuid;
      if (matTargetBadge) matTargetBadge.textContent = activeNode.name;
      if (matColorInput) matColorInput.value = activeNode.material.color;
      if (matEmissiveInput)
        matEmissiveInput.value = activeNode.material.emissive;
      if (matMetalnessInput)
        matMetalnessInput.value = String(activeNode.material.metalness);
      if (matMetalnessVal)
        matMetalnessVal.textContent = activeNode.material.metalness.toFixed(2);
      if (matRoughnessInput)
        matRoughnessInput.value = String(activeNode.material.roughness);
      if (matRoughnessVal)
        matRoughnessVal.textContent = activeNode.material.roughness.toFixed(2);
      if (matOpacityInput)
        matOpacityInput.value = String(activeNode.material.opacity);
      if (matOpacityVal)
        matOpacityVal.textContent = activeNode.material.opacity.toFixed(2);
      if (matWireframeInput)
        matWireframeInput.checked = activeNode.material.wireframe;
      if (matVisibleInput) matVisibleInput.checked = activeNode.visible;
    }

    if (lightTargetSelect && lightTargetSelect.options.length === 0) {
      for (const l of scene.lights) {
        const opt = document.createElement("option");
        opt.value = l.uuid;
        opt.textContent = l.name;
        lightTargetSelect.appendChild(opt);
      }
    }
    const activeLight =
      scene.lights.find((l) => l.uuid === selectedLightUuid) ?? scene.lights[0];
    if (activeLight) {
      if (lightTargetSelect) lightTargetSelect.value = activeLight.uuid;
      if (lightTargetBadge) lightTargetBadge.textContent = activeLight.name;
      if (lightColorInput) lightColorInput.value = activeLight.color;
      if (lightIntensityInput)
        lightIntensityInput.value = String(activeLight.intensity);
      if (lightIntensityVal)
        lightIntensityVal.textContent = activeLight.intensity.toFixed(2);
      if (lightCastShadowInput)
        lightCastShadowInput.checked = activeLight.castShadow;
    }

    if (camFovInput) camFovInput.value = String(Math.round(scene.camera.fov));
    if (camFovVal) camFovVal.textContent = String(Math.round(scene.camera.fov));
    if (camPosReadout) {
      camPosReadout.textContent = scene.camera.position
        .map((v) => v.toFixed(2))
        .join(", ");
    }
    if (camLookReadout) {
      camLookReadout.textContent = scene.camera.lookAt
        .map((v) => v.toFixed(2))
        .join(", ");
    }
  }

  // --- DevTools v1 Contract ---

  const snapshotMaterial = (m: MaterialState) => ({
    color: m.color,
    emissive: m.emissive,
    metalness: m.metalness,
    roughness: m.roughness,
    opacity: m.opacity,
    transparent: m.transparent,
    wireframe: m.wireframe,
  });

  const snapshotLight = (l: StudioLight) => ({
    color: l.color,
    intensity: l.intensity,
    position: [...l.position] as Vec3,
    castShadow: l.castShadow,
  });

  const devTools: CairnThreeDevToolsV1 = {
    version: "1.0.0",
    adapter: "cairn-studio",
    detect() {
      return {
        detected: true,
        adapter: "cairn-studio",
        threeRevision: null,
        renderer: gl ? "webgl2-native" : "webgl2",
        hasScene: true,
        hasRenderer: true,
        hasCamera: true,
        capabilities: [
          "inspect",
          "material_patch",
          "light_tune",
          "camera_pose",
          "perf_stats",
          "export_glb",
          "export_obj",
          "export_stl",
        ],
      };
    },
    inspect(opts) {
      const maxNodes =
        typeof opts?.maxNodes === "number" && Number.isFinite(opts.maxNodes)
          ? clamp(Math.floor(opts.maxNodes), 1, 500)
          : 200;
      const maxDepth =
        typeof opts?.maxDepth === "number" && Number.isFinite(opts.maxDepth)
          ? clamp(Math.floor(opts.maxDepth), 0, 24)
          : 12;

      const nodes: ReturnType<CairnThreeDevToolsV1["inspect"]>["nodes"] = [];
      let truncated = false;
      let totalVisited = 0;

      if (nodes.length < maxNodes) {
        totalVisited += 1;
        nodes.push({
          uuid: SCENE_ROOT_UUID,
          name: "studio-scene",
          type: "Scene",
          depth: 0,
          parentUuid: null,
          visible: true,
          position: [0, 0, 0],
          rotation: [0, 0, 0],
          scale: [1, 1, 1],
        });
      }

      for (const m of scene.meshes) {
        if (maxDepth < 1 || nodes.length >= maxNodes) {
          truncated = true;
          break;
        }
        totalVisited += 1;
        nodes.push({
          uuid: m.uuid,
          name: m.name,
          type: m.type,
          depth: 1,
          parentUuid: SCENE_ROOT_UUID,
          visible: m.visible,
          position: [...m.position],
          rotation: [...m.rotation],
          scale: [...m.scale],
          material: {
            uuid: m.material.uuid,
            name: m.material.name,
            type: m.material.type,
            color: m.material.color,
            emissive: m.material.emissive,
            metalness: m.material.metalness,
            roughness: m.material.roughness,
            opacity: m.material.opacity,
            transparent: m.material.transparent,
            wireframe: m.material.wireframe,
          },
          geometry: {
            type: m.geometry.type,
            vertices: m.geometry.vertices,
            triangles: m.geometry.triangles,
          },
        });
      }

      return {
        truncated,
        totalVisited,
        nodes,
        lights: scene.lights.map((l) => ({
          uuid: l.uuid,
          name: l.name,
          type: l.type,
          color: l.color,
          intensity: l.intensity,
          position: [...l.position],
          castShadow: l.castShadow,
        })),
        cameras: [
          {
            uuid: scene.camera.uuid,
            name: scene.camera.name,
            type: scene.camera.type,
            position: [...scene.camera.position],
            lookAt: [...scene.camera.lookAt],
            fov: scene.camera.fov,
            near: scene.camera.near,
            far: scene.camera.far,
          },
        ],
      };
    },
    patchMaterial(req) {
      const target =
        (req.targetUuid
          ? scene.meshes.find((m) => m.uuid === req.targetUuid)
          : undefined) ??
        (req.targetName
          ? scene.meshes.find((m) => m.name === req.targetName)
          : undefined);

      if (!target) {
        return {
          ok: false,
          targetUuid: req.targetUuid ?? "",
          targetName: req.targetName ?? "",
          before: {},
          after: {},
          error: "Target material node not found",
        };
      }

      const patch = req.material ?? {};
      const before = snapshotMaterial(target.material);

      if (patch.color !== undefined) {
        const hex = normalizeHexColor(patch.color);
        if (!hex) {
          return {
            ok: false,
            targetUuid: target.uuid,
            targetName: target.name,
            before,
            after: before,
            error: `Invalid color hex: ${String(patch.color)}`,
          };
        }
        target.material.color = hex;
      }
      if (patch.emissive !== undefined) {
        const hex = normalizeHexColor(patch.emissive);
        if (!hex) {
          return {
            ok: false,
            targetUuid: target.uuid,
            targetName: target.name,
            before,
            after: before,
            error: `Invalid emissive hex: ${String(patch.emissive)}`,
          };
        }
        target.material.emissive = hex;
      }
      if (patch.metalness !== undefined) {
        if (
          typeof patch.metalness !== "number" ||
          !Number.isFinite(patch.metalness)
        ) {
          return {
            ok: false,
            targetUuid: target.uuid,
            targetName: target.name,
            before,
            after: before,
            error: "Invalid metalness",
          };
        }
        target.material.metalness = clamp(patch.metalness, 0, 1);
      }
      if (patch.roughness !== undefined) {
        if (
          typeof patch.roughness !== "number" ||
          !Number.isFinite(patch.roughness)
        ) {
          return {
            ok: false,
            targetUuid: target.uuid,
            targetName: target.name,
            before,
            after: before,
            error: "Invalid roughness",
          };
        }
        target.material.roughness = clamp(patch.roughness, 0, 1);
      }
      if (patch.opacity !== undefined) {
        if (
          typeof patch.opacity !== "number" ||
          !Number.isFinite(patch.opacity)
        ) {
          return {
            ok: false,
            targetUuid: target.uuid,
            targetName: target.name,
            before,
            after: before,
            error: "Invalid opacity",
          };
        }
        target.material.opacity = clamp(patch.opacity, 0, 1);
        if (patch.transparent === undefined && target.material.opacity < 1) {
          target.material.transparent = true;
        }
      }
      if (patch.transparent !== undefined) {
        target.material.transparent = Boolean(patch.transparent);
      }
      if (patch.wireframe !== undefined) {
        target.material.wireframe = Boolean(patch.wireframe);
      }

      selectedNodeUuid = target.uuid;
      syncInspectorUi();
      markDirty();
      return {
        ok: true,
        targetUuid: target.uuid,
        targetName: target.name,
        before,
        after: snapshotMaterial(target.material),
      };
    },
    tuneLight(req) {
      const target =
        (req.targetUuid
          ? scene.lights.find((l) => l.uuid === req.targetUuid)
          : undefined) ??
        (req.targetName
          ? scene.lights.find((l) => l.name === req.targetName)
          : undefined);

      if (!target) {
        return {
          ok: false,
          targetUuid: req.targetUuid ?? "",
          targetName: req.targetName ?? "",
          before: {},
          after: {},
          error: "Target light not found",
        };
      }

      const patch = req.light ?? {};
      const before = snapshotLight(target);

      if (patch.color !== undefined) {
        const hex = normalizeHexColor(patch.color);
        if (!hex) {
          return {
            ok: false,
            targetUuid: target.uuid,
            targetName: target.name,
            before,
            after: before,
            error: `Invalid light color hex: ${String(patch.color)}`,
          };
        }
        target.color = hex;
      }
      if (patch.intensity !== undefined) {
        if (
          typeof patch.intensity !== "number" ||
          !Number.isFinite(patch.intensity)
        ) {
          return {
            ok: false,
            targetUuid: target.uuid,
            targetName: target.name,
            before,
            after: before,
            error: "Invalid light intensity",
          };
        }
        target.intensity = clamp(patch.intensity, 0, 100);
      }
      if (patch.position !== undefined) {
        if (!isFiniteVec3(patch.position)) {
          return {
            ok: false,
            targetUuid: target.uuid,
            targetName: target.name,
            before,
            after: before,
            error: "Invalid light position",
          };
        }
        target.position = [
          patch.position[0],
          patch.position[1],
          patch.position[2],
        ];
      }
      if (patch.castShadow !== undefined) {
        target.castShadow = Boolean(patch.castShadow);
      }

      selectedLightUuid = target.uuid;
      syncInspectorUi();
      markDirty();
      return {
        ok: true,
        targetUuid: target.uuid,
        targetName: target.name,
        before,
        after: snapshotLight(target),
      };
    },
    setCameraPose(req) {
      if (isFiniteVec3(req.position)) {
        scene.camera.position = [
          req.position[0],
          req.position[1],
          req.position[2],
        ];
      }
      if (isFiniteVec3(req.lookAt)) {
        scene.camera.lookAt = [req.lookAt[0], req.lookAt[1], req.lookAt[2]];
      }
      if (typeof req.fov === "number" && Number.isFinite(req.fov)) {
        scene.camera.fov = clamp(req.fov, 10, 120);
      }
      if (
        typeof req.near === "number" &&
        Number.isFinite(req.near) &&
        req.near > 0
      ) {
        scene.camera.near = req.near;
      }
      if (
        typeof req.far === "number" &&
        Number.isFinite(req.far) &&
        req.far > scene.camera.near
      ) {
        scene.camera.far = req.far;
      }
      syncSphericalFromPosition(scene.camera);

      const { width, height } = getViewportMetrics();
      const matrixWorld = Array.from(
        m4CameraWorld(scene.camera.position, scene.camera.lookAt),
      );
      const projectionMatrix = Array.from(
        m4Perspective(
          scene.camera.fov,
          width / height,
          scene.camera.near,
          scene.camera.far,
        ),
      );

      syncInspectorUi();
      markDirty();
      return {
        ok: true,
        position: [...scene.camera.position],
        lookAt: [...scene.camera.lookAt],
        fov: scene.camera.fov,
        near: scene.camera.near,
        far: scene.camera.far,
        matrixWorld,
        projectionMatrix,
      };
    },
    getPerfStats() {
      return {
        calls: lastFrameCalls,
        triangles: lastFrameTriangles,
        points: 0,
        lines: lastFrameLines,
        geometries: scene.meshes.length,
        textures: 0,
        programs: gl ? 2 : 0,
        drawCountTotal,
        viewport: getViewportMetrics(),
      };
    },
    requestRender() {
      markDirty();
    },
    exportModel(format) {
      let data: Uint8Array;
      if (format === "glb") {
        data = buildGlbBytes(scene.meshes);
      } else if (format === "obj") {
        data = buildObjBytes(scene.meshes);
      } else if (format === "stl") {
        data = buildStlBytes(scene.meshes);
      } else {
        throw new Error(`Unsupported export format: ${String(format)}`);
      }
      return {
        format,
        filename: `cairn-studio-scene.${format}`,
        bytes: data.byteLength,
        data,
      };
    },
  };

  // --- Wire Pointer, Keyboard, and UI Controls ---

  const triggerDownload = (format: ExportFormat): void => {
    const exported = devTools.exportModel(format);
    if (
      typeof Blob === "undefined" ||
      typeof URL === "undefined" ||
      typeof URL.createObjectURL !== "function"
    ) {
      return;
    }
    const mime =
      format === "glb"
        ? "model/gltf-binary"
        : format === "stl"
          ? "application/octet-stream"
          : "text/plain";
    const blobBytes = new Uint8Array(exported.data);
    const blob = new Blob([blobBytes.buffer], { type: mime });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = exported.filename;
    anchor.click();
    if (typeof URL.revokeObjectURL === "function") {
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
  };

  const applyCameraPreset = (preset: "iso" | "front" | "top"): void => {
    const poses: Record<
      "iso" | "front" | "top",
      { position: Vec3; lookAt: Vec3 }
    > = {
      iso: { position: [4.6, 3.1, 5.2], lookAt: [0, 0.7, 0] },
      front: { position: [0, 1.5, 6.8], lookAt: [0, 0.7, 0] },
      top: { position: [0.01, 7.8, 0.3], lookAt: [0, 0.5, 0] },
    };
    const next = poses[preset];
    devTools.setCameraPose({
      position: next.position,
      lookAt: next.lookAt,
      fov: 42,
    });
    for (const id of ["preset-iso", "preset-front", "preset-top"]) {
      document
        .getElementById(id)
        ?.classList.toggle("is-active", id === `preset-${preset}`);
    }
  };

  const toggleGrid = (): void => {
    const grid = scene.meshes.find((m) => m.name === "ground-grid");
    if (!grid) return;
    grid.visible = !grid.visible;
    const btn = document.getElementById("btn-grid");
    btn?.classList.toggle("is-active", grid.visible);
    btn?.setAttribute("aria-pressed", String(grid.visible));
    syncInspectorUi();
    markDirty();
  };

  const toggleWireframe = (): void => {
    globalWireframe = !globalWireframe;
    const btn = document.getElementById("btn-wireframe");
    btn?.classList.toggle("is-active", globalWireframe);
    btn?.setAttribute("aria-pressed", String(globalWireframe));
    markDirty();
  };

  if (canvas) {
    let dragging = false;
    let panning = false;
    let lastX = 0;
    let lastY = 0;

    canvas.addEventListener("pointerdown", (e) => {
      dragging = true;
      panning = e.shiftKey || e.button === 2;
      lastX = e.clientX;
      lastY = e.clientY;
      canvas.setPointerCapture?.(e.pointerId);
    });

    canvas.addEventListener("pointermove", (e) => {
      if (!dragging) return;
      const dx = e.clientX - lastX;
      const dy = e.clientY - lastY;
      lastX = e.clientX;
      lastY = e.clientY;

      if (panning) {
        const scale = scene.camera.distance * 0.002;
        const cy = Math.cos(scene.camera.yaw);
        const sy = Math.sin(scene.camera.yaw);
        scene.camera.lookAt[0] -= dx * scale * cy;
        scene.camera.lookAt[2] += dx * scale * sy;
        scene.camera.lookAt[1] += dy * scale;
      } else {
        scene.camera.yaw -= dx * 0.008;
        scene.camera.pitch = clamp(
          scene.camera.pitch + dy * 0.008,
          -1.48,
          1.48,
        );
      }
      syncPositionFromSpherical(scene.camera);
      syncInspectorUi();
      markDirty();
    });

    canvas.addEventListener("pointerup", (e) => {
      dragging = false;
      panning = false;
      if (canvas.hasPointerCapture?.(e.pointerId)) {
        canvas.releasePointerCapture(e.pointerId);
      }
    });

    canvas.addEventListener("contextmenu", (e) => e.preventDefault());

    canvas.addEventListener(
      "wheel",
      (e) => {
        e.preventDefault();
        const factor = Math.exp(e.deltaY * 0.0012);
        scene.camera.distance = clamp(scene.camera.distance * factor, 0.8, 45);
        syncPositionFromSpherical(scene.camera);
        syncInspectorUi();
        markDirty();
      },
      { passive: false },
    );
  }

  document
    .getElementById("preset-iso")
    ?.addEventListener("click", () => applyCameraPreset("iso"));
  document
    .getElementById("preset-front")
    ?.addEventListener("click", () => applyCameraPreset("front"));
  document
    .getElementById("preset-top")
    ?.addEventListener("click", () => applyCameraPreset("top"));
  document
    .getElementById("btn-reset-cam")
    ?.addEventListener("click", () => applyCameraPreset("iso"));
  document.getElementById("btn-grid")?.addEventListener("click", toggleGrid);
  document
    .getElementById("btn-wireframe")
    ?.addEventListener("click", toggleWireframe);
  document
    .getElementById("btn-export-glb")
    ?.addEventListener("click", () => triggerDownload("glb"));
  document
    .getElementById("btn-export-obj")
    ?.addEventListener("click", () => triggerDownload("obj"));
  document
    .getElementById("btn-export-stl")
    ?.addEventListener("click", () => triggerDownload("stl"));

  matTargetSelect?.addEventListener("change", () => {
    selectedNodeUuid = matTargetSelect.value;
    syncInspectorUi();
  });
  matColorInput?.addEventListener("input", () => {
    devTools.patchMaterial({
      targetUuid: selectedNodeUuid,
      material: { color: matColorInput.value },
    });
  });
  matEmissiveInput?.addEventListener("input", () => {
    devTools.patchMaterial({
      targetUuid: selectedNodeUuid,
      material: { emissive: matEmissiveInput.value },
    });
  });
  matMetalnessInput?.addEventListener("input", () => {
    devTools.patchMaterial({
      targetUuid: selectedNodeUuid,
      material: { metalness: Number(matMetalnessInput.value) },
    });
  });
  matRoughnessInput?.addEventListener("input", () => {
    devTools.patchMaterial({
      targetUuid: selectedNodeUuid,
      material: { roughness: Number(matRoughnessInput.value) },
    });
  });
  matOpacityInput?.addEventListener("input", () => {
    const opacity = Number(matOpacityInput.value);
    devTools.patchMaterial({
      targetUuid: selectedNodeUuid,
      material: { opacity, transparent: opacity < 1 },
    });
  });
  matWireframeInput?.addEventListener("change", () => {
    devTools.patchMaterial({
      targetUuid: selectedNodeUuid,
      material: { wireframe: matWireframeInput.checked },
    });
  });
  matVisibleInput?.addEventListener("change", () => {
    const target = scene.meshes.find((m) => m.uuid === selectedNodeUuid);
    if (target) {
      target.visible = matVisibleInput.checked;
      syncInspectorUi();
      markDirty();
    }
  });

  lightTargetSelect?.addEventListener("change", () => {
    selectedLightUuid = lightTargetSelect.value;
    syncInspectorUi();
  });
  lightColorInput?.addEventListener("input", () => {
    devTools.tuneLight({
      targetUuid: selectedLightUuid,
      light: { color: lightColorInput.value },
    });
  });
  lightIntensityInput?.addEventListener("input", () => {
    devTools.tuneLight({
      targetUuid: selectedLightUuid,
      light: { intensity: Number(lightIntensityInput.value) },
    });
  });
  lightCastShadowInput?.addEventListener("change", () => {
    devTools.tuneLight({
      targetUuid: selectedLightUuid,
      light: { castShadow: lightCastShadowInput.checked },
    });
  });

  camFovInput?.addEventListener("input", () => {
    devTools.setCameraPose({ fov: Number(camFovInput.value) });
  });

  if (typeof window !== "undefined") {
    window.addEventListener("resize", markDirty);
    window.addEventListener("keydown", (e) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA") return;
      const key = e.key.toLowerCase();
      if (key === "g") toggleGrid();
      else if (key === "w") toggleWireframe();
      else if (key === "r") applyCameraPreset("iso");
    });
  }

  // Render initial frame synchronously; remain stationary (0 idle draws) until mutated.
  syncInspectorUi();
  renderFrame();

  return devTools;
}

const studioDevTools = createStudioController();
if (typeof window !== "undefined") {
  (
    window as unknown as { __cairnThreeDevTools: CairnThreeDevToolsV1 }
  ).__cairnThreeDevTools = studioDevTools;
}
