// Offline WebGL2 Cook-Torrance GGX PBR Studio + window.__cairnThreeDevTools v2 contract.

import {
  buildGlbBytes,
  clamp,
  computeGeometryBounds,
  decomposeMatrixTRS,
  encodeUtf8,
  hexToLinearRgb,
  hexToSrgb01,
  isFiniteVec3,
  m4CameraWorld,
  m4FromEulerTRS,
  m4FromQuatTRS,
  m4LookAt,
  m4Multiply,
  m4Normal3,
  m4Perspective,
  normalizeHexColor,
  parseGlbBytes,
  transformNormal,
  transformPos,
  type ExportFormat,
  type MaterialState,
  type Mat4,
  type MeshGeometryData,
  type ParsedGlbHierarchyNode,
  type ParsedGlbScene,
  type RigGroupName,
  type Vec3,
} from "./glb-codec";

export type { ExportFormat, MaterialState };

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
  tag?: "scene" | "hero" | "enemy" | "vfx";
  worldMatrixOverride?: Mat4;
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

interface StudioSceneState {
  meshes: StudioMeshNode[];
  lights: StudioLight[];
  camera: StudioCamera;
  clearColor: [number, number, number, number];
}

export interface QaAuditIssue {
  code:
    | "BLANK_FRAME"
    | "LOW_EXPOSURE"
    | "HIGHLIGHT_CLIP"
    | "FRUSTUM_EDGE_CLIP"
    | "HUD_OVERLAP"
    | "GROUND_CLIP";
  severity: "error" | "warn";
  targetName: string;
  message: string;
  suggestedPatch?: Record<string, unknown>;
}

export interface QaAuditResult {
  ok: true;
  gpuRenderer: string;
  isSoftwareRenderer: boolean;
  canvasSize: [number, number];
  luminance: {
    meanLuma: number;
    p95: number;
    pctClippedGt245: number;
    isBlank: boolean;
    leftRightBalance: number;
  };
  nodes: Array<{
    uuid: string;
    name: string;
    ndcMin: [number, number];
    ndcMax: [number, number];
    minWorldY: number;
    edgeClipped: boolean;
    hudOverlap: boolean;
    groundClipped: boolean;
  }>;
  issues: QaAuditIssue[];
  passed: boolean;
}

export interface StudioActionParams {
  studioOp:
    | "set_layout"
    | "load_scene_preset"
    | "load_glb_base64"
    | "deploy_battle"
    | "seek_timeline"
    | "set_timers"
    | "get_status";
  layout?: "single" | "split-arena";
  preset?: "default" | "urban-cyberpunk";
  glbBase64?: string;
  label?: string;
  elapsedSec?: number;
  timeSec?: number;
  leftSec?: number;
  rightSec?: number;
  leftLabel?: string;
  rightLabel?: string;
}

export interface RecorderStopResult {
  ok: boolean;
  mimeType: string;
  durationMs: number;
  bytes: number;
  hasAudioTrack: boolean;
  dataBase64?: string;
  error?: string;
}

export interface RecorderContract {
  start(opts?: {
    fps?: number;
    maxDurationMs?: number;
    includeAudio?: boolean;
  }): Promise<{
    ok: boolean;
    mimeType: string;
    hasAudioTrack: boolean;
    error?: string;
  }>;
  stop(): Promise<RecorderStopResult>;
  recordTimeline(opts?: {
    durationMs?: number;
    fps?: number;
    includeAudio?: boolean;
  }): Promise<RecorderStopResult>;
  getStatus(): {
    recording: boolean;
    mimeType: string;
    elapsedMs: number;
    hasAudioTrack: boolean;
  };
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
  qaAudit(): QaAuditResult;
  studioAction(params: StudioActionParams): Record<string, unknown>;
  recorder: RecorderContract;
}

const SCENE_ROOT_UUID = "scene-root";
const BATTLE_DURATION_SEC = 6.0;
const ENV_GROUND_NODE_RE =
  /^(?:ground-grid|pedestal-disc|cyber-asphalt-road|cyber-crosswalk-\d+|cyber-curb-[ns]|cyber-holo-ring|turntable-disc)$/i;

function finalizeIndexedGeometry(
  type: string,
  pos: number[],
  norm: number[],
  idx: number[],
): MeshGeometryData {
  const positions = new Float32Array(pos);
  const bounds = computeGeometryBounds(positions);
  return {
    type,
    positions,
    normals: new Float32Array(norm),
    indices: new Uint32Array(idx),
    vertices: pos.length / 3,
    triangles: idx.length / 3,
    boundsMin: bounds.min,
    boundsMax: bounds.max,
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

function buildBoxGeometry(w: number, h: number, d: number): MeshGeometryData {
  const hw = w * 0.5;
  const hh = h * 0.5;
  const hd = d * 0.5;
  const pos: number[] = [];
  const norm: number[] = [];
  const idx: number[] = [];

  pushQuad(pos, norm, idx, [-hw, -hh, hd], [hw, -hh, hd], [hw, hh, hd], [-hw, hh, hd]);
  pushQuad(pos, norm, idx, [hw, -hh, -hd], [-hw, -hh, -hd], [-hw, hh, -hd], [hw, hh, -hd]);
  pushQuad(pos, norm, idx, [-hw, hh, hd], [hw, hh, hd], [hw, hh, -hd], [-hw, hh, -hd]);
  pushQuad(pos, norm, idx, [-hw, -hh, -hd], [hw, -hh, -hd], [hw, -hh, hd], [-hw, -hh, hd]);
  pushQuad(pos, norm, idx, [hw, -hh, hd], [hw, -hh, -hd], [hw, hh, -hd], [hw, hh, hd]);
  pushQuad(pos, norm, idx, [-hw, -hh, -hd], [-hw, -hh, hd], [-hw, hh, hd], [-hw, hh, -hd]);

  return finalizeIndexedGeometry("BoxGeometry", pos, norm, idx);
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
    pushQuad(pos, norm, idx, topShoulder[next], topShoulder[i], topCap[i], topCap[next]);
    pushQuad(pos, norm, idx, botShoulder[next], botShoulder[i], topShoulder[i], topShoulder[next]);
    pushQuad(pos, norm, idx, botCap[next], botCap[i], botShoulder[i], botShoulder[next]);
  }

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
      pos.push((majorR + minorR * cv) * cu, minorR * sv, (majorR + minorR * cv) * su);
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
    const phi = (y / heightSegs) * Math.PI;
    const sinPhi = Math.sin(phi);
    const cosPhi = Math.cos(phi);
    for (let x = 0; x <= widthSegs; x += 1) {
      const theta = (x / widthSegs) * Math.PI * 2;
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

function getNodeModelMatrix(node: StudioMeshNode): Mat4 {
  return node.worldMatrixOverride ?? m4FromEulerTRS(node.position, node.rotation, node.scale);
}

function buildObjBytes(meshes: StudioMeshNode[]): Uint8Array {
  const lines: string[] = ["# Cairn 3D Studio OBJ Export"];
  let vertexBase = 1;

  for (const item of meshes) {
    if (item.geometry.triangles <= 0) continue;
    lines.push(`o ${item.name}`);
    const model = getNodeModelMatrix(item);
    const nMat = m4Normal3(model);
    const pos = item.geometry.positions;
    const norm = item.geometry.normals;
    const idx = item.geometry.indices;
    const vCount = pos.length / 3;

    for (let i = 0; i < vCount; i += 1) {
      const wp = transformPos(model, pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]);
      lines.push(`v ${wp[0].toFixed(6)} ${wp[1].toFixed(6)} ${wp[2].toFixed(6)}`);
    }
    for (let i = 0; i < vCount; i += 1) {
      const wn = transformNormal(nMat, norm[i * 3], norm[i * 3 + 1], norm[i * 3 + 2]);
      lines.push(`vn ${wn[0].toFixed(6)} ${wn[1].toFixed(6)} ${wn[2].toFixed(6)}`);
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
    const model = getNodeModelMatrix(item);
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

function makeMaterial(
  uuid: string,
  name: string,
  color: string,
  opts?: Partial<Omit<MaterialState, "uuid" | "name" | "color">>,
): MaterialState {
  return {
    uuid,
    name,
    type: opts?.type ?? "MeshStandardMaterial",
    color,
    emissive: opts?.emissive ?? "#000000",
    metalness: opts?.metalness ?? 0.45,
    roughness: opts?.roughness ?? 0.35,
    opacity: opts?.opacity ?? 1,
    transparent: opts?.transparent ?? false,
    wireframe: opts?.wireframe ?? false,
  };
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

function createDefaultScene(): StudioSceneState {
  const meshes: StudioMeshNode[] = [
    {
      uuid: "node-hero-prism",
      name: "hero-prism",
      type: "Mesh",
      visible: true,
      position: [0, 0.95, 0],
      rotation: [0, 0.35, 0],
      scale: [1, 1, 1],
      material: makeMaterial("mat-hero-prism", "titanium-cyan", "#64d2ff", {
        emissive: "#081a24",
        metalness: 0.72,
        roughness: 0.24,
      }),
      geometry: buildChamferedPrism(8, 0.72, 0.56, 0.95, 0.18),
      tag: "scene",
    },
    {
      uuid: "node-torus-ring",
      name: "torus-ring",
      type: "Mesh",
      visible: true,
      position: [0, 0.98, 0],
      rotation: [0.52, 0.22, 0.18],
      scale: [1, 1, 1],
      material: makeMaterial("mat-torus-ring", "brushed-gold", "#f5b041", {
        metalness: 0.88,
        roughness: 0.2,
      }),
      geometry: buildTorus(1.18, 0.14, 40, 24),
      tag: "scene",
    },
    {
      uuid: "node-calibration-sphere",
      name: "calibration-sphere",
      type: "Mesh",
      visible: true,
      position: [-1.75, 0.52, 0.75],
      rotation: [0, 0, 0],
      scale: [1, 1, 1],
      material: makeMaterial("mat-calibration-sphere", "ceramic-white", "#e2e8f0", {
        metalness: 0.08,
        roughness: 0.15,
      }),
      geometry: buildSphere(0.52, 36, 24),
      tag: "scene",
    },
    {
      uuid: "node-brushed-cylinder",
      name: "brushed-cylinder",
      type: "Mesh",
      visible: true,
      position: [1.75, 0.62, -0.65],
      rotation: [0, 0, 0],
      scale: [1, 1, 1],
      material: makeMaterial("mat-brushed-cylinder", "emerald-alloy", "#34d399", {
        metalness: 0.65,
        roughness: 0.32,
      }),
      geometry: buildCylinder(0.42, 1.24, 36),
      tag: "scene",
    },
    {
      uuid: "node-pedestal-disc",
      name: "pedestal-disc",
      type: "Mesh",
      visible: true,
      position: [0, -0.08, 0],
      rotation: [0, 0, 0],
      scale: [1, 1, 1],
      material: makeMaterial("mat-pedestal-disc", "obsidian-plinth", "#222b3a", {
        metalness: 0.15,
        roughness: 0.78,
      }),
      geometry: buildCylinder(2.55, 0.16, 48),
      tag: "scene",
    },
    {
      uuid: "node-ground-grid",
      name: "ground-grid",
      type: "LineSegments",
      visible: true,
      position: [0, -0.165, 0],
      rotation: [0, 0, 0],
      scale: [1, 1, 1],
      material: makeMaterial("mat-ground-grid", "grid-lines", "#283548", {
        type: "LineBasicMaterial",
        metalness: 0,
        roughness: 1,
        opacity: 0.85,
        transparent: true,
      }),
      geometry: buildGridGeometry(6, 0.5),
      tag: "scene",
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

  return {
    meshes,
    lights,
    camera,
    clearColor: [0.043, 0.051, 0.071, 1.0],
  };
}

function createUrbanCyberpunkScene(): StudioSceneState {
  const meshes: StudioMeshNode[] = [
    {
      uuid: "node-cyber-asphalt",
      name: "cyber-asphalt-road",
      type: "Mesh",
      visible: true,
      position: [0, -0.08, 0],
      rotation: [0, 0, 0],
      scale: [1, 1, 1],
      material: makeMaterial("mat-cyber-asphalt", "wet-asphalt", "#151c29", {
        emissive: "#03060d",
        metalness: 0.32,
        roughness: 0.16,
      }),
      geometry: buildBoxGeometry(7.6, 0.16, 6.6),
      tag: "scene",
    },
    {
      uuid: "node-cyber-curb-n",
      name: "cyber-curb-n",
      type: "Mesh",
      visible: true,
      position: [0, 0.06, -3.05],
      rotation: [0, 0, 0],
      scale: [1, 1, 1],
      material: makeMaterial("mat-cyber-curb-n", "concrete-curb", "#263044", {
        metalness: 0.18,
        roughness: 0.58,
      }),
      geometry: buildBoxGeometry(7.6, 0.12, 0.42),
      tag: "scene",
    },
    {
      uuid: "node-cyber-curb-s",
      name: "cyber-curb-s",
      type: "Mesh",
      visible: true,
      position: [0, 0.06, 3.05],
      rotation: [0, 0, 0],
      scale: [1, 1, 1],
      material: makeMaterial("mat-cyber-curb-s", "concrete-curb-s", "#263044", {
        metalness: 0.18,
        roughness: 0.58,
      }),
      geometry: buildBoxGeometry(7.6, 0.12, 0.42),
      tag: "scene",
    },
    {
      uuid: "node-cyber-holo-ring",
      name: "cyber-holo-ring",
      type: "Mesh",
      visible: true,
      position: [0, 0.035, 0],
      rotation: [0, 0, 0],
      scale: [1, 1, 1],
      material: makeMaterial("mat-cyber-holo", "neon-cyan-ring", "#00f5d4", {
        emissive: "#00b59d",
        metalness: 0.72,
        roughness: 0.18,
      }),
      geometry: buildTorus(1.92, 0.035, 48, 14),
      tag: "scene",
    },
    {
      uuid: "node-cyber-tower-nw",
      name: "cyber-tower-nw",
      type: "Mesh",
      visible: true,
      position: [-2.2, 1.5, -2.55],
      rotation: [0, 0, 0],
      scale: [1, 1, 1],
      material: makeMaterial("mat-tower-nw", "slate-tower", "#182135", {
        metalness: 0.55,
        roughness: 0.34,
      }),
      geometry: buildBoxGeometry(0.95, 3.0, 0.95),
      tag: "scene",
    },
    {
      uuid: "node-cyber-neon-nw",
      name: "cyber-neon-nw",
      type: "Mesh",
      visible: true,
      position: [-2.2, 2.25, -2.05],
      rotation: [0, 0, 0],
      scale: [1, 1, 1],
      material: makeMaterial("mat-neon-nw", "neon-cyan", "#00f5d4", {
        emissive: "#00e5c8",
        metalness: 0.2,
        roughness: 0.2,
      }),
      geometry: buildBoxGeometry(0.82, 0.14, 0.06),
      tag: "scene",
    },
    {
      uuid: "node-cyber-tower-ne",
      name: "cyber-tower-ne",
      type: "Mesh",
      visible: true,
      position: [2.1, 1.65, -2.65],
      rotation: [0, 0, 0],
      scale: [1, 1, 1],
      material: makeMaterial("mat-tower-ne", "obsidian-tower", "#1a2034", {
        metalness: 0.58,
        roughness: 0.32,
      }),
      geometry: buildBoxGeometry(1.0, 3.3, 1.0),
      tag: "scene",
    },
    {
      uuid: "node-cyber-neon-ne",
      name: "cyber-neon-ne",
      type: "Mesh",
      visible: true,
      position: [2.1, 2.48, -2.13],
      rotation: [0, 0, 0],
      scale: [1, 1, 1],
      material: makeMaterial("mat-neon-ne", "neon-magenta", "#ff2a85", {
        emissive: "#e01b72",
        metalness: 0.2,
        roughness: 0.2,
      }),
      geometry: buildBoxGeometry(0.88, 0.16, 0.06),
      tag: "scene",
    },
    {
      uuid: "node-cyber-tower-c",
      name: "cyber-tower-c",
      type: "Mesh",
      visible: true,
      position: [-0.05, 1.35, -2.75],
      rotation: [0, 0, 0],
      scale: [1, 1, 1],
      material: makeMaterial("mat-tower-c", "center-monolith", "#161d2f", {
        metalness: 0.62,
        roughness: 0.28,
      }),
      geometry: buildBoxGeometry(1.25, 2.7, 0.9),
      tag: "scene",
    },
    {
      uuid: "node-cyber-neon-c",
      name: "cyber-neon-c",
      type: "Mesh",
      visible: true,
      position: [-0.05, 2.18, -2.28],
      rotation: [0, 0, 0],
      scale: [1, 1, 1],
      material: makeMaterial("mat-neon-c", "neon-amber", "#ffaa1a", {
        emissive: "#d9880f",
        metalness: 0.2,
        roughness: 0.2,
      }),
      geometry: buildBoxGeometry(1.06, 0.14, 0.06),
      tag: "scene",
    },
    {
      uuid: "node-cyber-pillar-l",
      name: "cyber-pillar-l",
      type: "Mesh",
      visible: true,
      position: [-2.45, 0.72, 0.8],
      rotation: [0, 0, 0],
      scale: [1, 1, 1],
      material: makeMaterial("mat-pillar-l", "street-pillar-l", "#28334a", {
        metalness: 0.78,
        roughness: 0.26,
      }),
      geometry: buildCylinder(0.11, 1.44, 20),
      tag: "scene",
    },
    {
      uuid: "node-cyber-beacon-l",
      name: "cyber-beacon-l",
      type: "Mesh",
      visible: true,
      position: [-2.45, 1.54, 0.8],
      rotation: [0, 0, 0],
      scale: [1, 1, 1],
      material: makeMaterial("mat-beacon-l", "beacon-cyan", "#00f5d4", {
        emissive: "#00d4b8",
        metalness: 0.3,
        roughness: 0.15,
      }),
      geometry: buildSphere(0.14, 20, 14),
      tag: "scene",
    },
    {
      uuid: "node-cyber-pillar-r",
      name: "cyber-pillar-r",
      type: "Mesh",
      visible: true,
      position: [2.45, 0.72, 0.8],
      rotation: [0, 0, 0],
      scale: [1, 1, 1],
      material: makeMaterial("mat-pillar-r", "street-pillar-r", "#28334a", {
        metalness: 0.78,
        roughness: 0.26,
      }),
      geometry: buildCylinder(0.11, 1.44, 20),
      tag: "scene",
    },
    {
      uuid: "node-cyber-beacon-r",
      name: "cyber-beacon-r",
      type: "Mesh",
      visible: true,
      position: [2.45, 1.54, 0.8],
      rotation: [0, 0, 0],
      scale: [1, 1, 1],
      material: makeMaterial("mat-beacon-r", "beacon-magenta", "#ff2a85", {
        emissive: "#df1c70",
        metalness: 0.3,
        roughness: 0.15,
      }),
      geometry: buildSphere(0.14, 20, 14),
      tag: "scene",
    },
  ];

  for (let i = 0; i < 4; i += 1) {
    const x = -1.2 + i * 0.8;
    meshes.push({
      uuid: `node-cyber-crosswalk-${i}`,
      name: `cyber-crosswalk-${i}`,
      type: "Mesh",
      visible: true,
      position: [x, 0.006, 1.72],
      rotation: [0, 0, 0],
      scale: [1, 1, 1],
      material: makeMaterial(`mat-crosswalk-${i}`, "road-paint", "#dce6f2", {
        metalness: 0.05,
        roughness: 0.45,
      }),
      geometry: buildBoxGeometry(0.42, 0.012, 1.05),
      tag: "scene",
    });
  }

  meshes.push({
    uuid: "node-ground-grid",
    name: "ground-grid",
    type: "LineSegments",
    visible: true,
    position: [0, -0.165, 0],
    rotation: [0, 0, 0],
    scale: [1, 1, 1],
    material: makeMaterial("mat-ground-grid", "cyber-grid", "#1e324c", {
      type: "LineBasicMaterial",
      metalness: 0,
      roughness: 1,
      opacity: 0.65,
      transparent: true,
    }),
    geometry: buildGridGeometry(6, 0.5),
    tag: "scene",
  });

  const lights: StudioLight[] = [
    {
      uuid: "light-key",
      name: "key-light",
      type: "DirectionalLight",
      color: "#e2f1ff",
      intensity: 2.9,
      position: [4.5, 7.0, 5.5],
      castShadow: true,
    },
    {
      uuid: "light-rim",
      name: "rim-light",
      type: "DirectionalLight",
      color: "#ff2a85",
      intensity: 2.4,
      position: [-5.5, 4.2, -4.5],
      castShadow: false,
    },
    {
      uuid: "light-fill",
      name: "fill-light",
      type: "PointLight",
      color: "#00f5d4",
      intensity: 2.2,
      position: [0.0, 2.8, 3.8],
      castShadow: false,
    },
  ];

  const camera: StudioCamera = {
    uuid: "cam-cyber",
    name: "studio-camera",
    type: "PerspectiveCamera",
    position: [5.4, 3.5, 7.4],
    lookAt: [0, 0.9, -0.2],
    fov: 44,
    near: 0.05,
    far: 200,
    yaw: 0,
    pitch: 0,
    distance: 8.5,
  };
  syncSphericalFromPosition(camera);

  return {
    meshes,
    lights,
    camera,
    clearColor: [0.031, 0.039, 0.078, 1.0],
  };
}

interface GlRendererInstance {
  gl: WebGL2RenderingContext;
  uploadNode(node: StudioMeshNode): void;
  disposeNode(node: StudioMeshNode): void;
  draw(
    scene: StudioSceneState,
    width: number,
    height: number,
    globalWireframe: boolean,
  ): { calls: number; tris: number; lines: number };
}

function createGlRenderer(
  ctx: WebGL2RenderingContext,
): GlRendererInstance | null {
  const compileShader = (type: number, src: string): WebGLShader => {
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

  const linkProgram = (vsSrc: string, fsSrc: string): WebGLProgram => {
    const vs = compileShader(ctx.VERTEX_SHADER, vsSrc);
    const fs = compileShader(ctx.FRAGMENT_SHADER, fsSrc);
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

  let meshProgram: WebGLProgram;
  let lineProgram: WebGLProgram;
  const meshUniforms: Record<string, WebGLUniformLocation | null> = {};
  let lineVpLoc: WebGLUniformLocation | null = null;
  let lineColorLoc: WebGLUniformLocation | null = null;

  try {
    meshProgram = linkProgram(MESH_VS, MESH_FS);
    lineProgram = linkProgram(LINE_VS, LINE_FS);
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
  } catch {
    return null;
  }

  const uploadNode = (node: StudioMeshNode): void => {
    if (node.gpu) return;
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
    ctx.bufferData(ctx.ARRAY_BUFFER, node.geometry.positions, ctx.STATIC_DRAW);
    ctx.enableVertexAttribArray(0);
    ctx.vertexAttribPointer(0, 3, ctx.FLOAT, false, 0, 0);

    ctx.bindBuffer(ctx.ARRAY_BUFFER, normBuf);
    ctx.bufferData(ctx.ARRAY_BUFFER, node.geometry.normals, ctx.STATIC_DRAW);
    ctx.enableVertexAttribArray(1);
    ctx.vertexAttribPointer(1, 3, ctx.FLOAT, false, 0, 0);

    ctx.bindBuffer(ctx.ELEMENT_ARRAY_BUFFER, idxBuf);
    ctx.bufferData(ctx.ELEMENT_ARRAY_BUFFER, node.geometry.indices, ctx.STATIC_DRAW);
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
  };

  const disposeNode = (node: StudioMeshNode): void => {
    if (!node.gpu) return;
    ctx.deleteVertexArray?.(node.gpu.vao);
    ctx.deleteVertexArray?.(node.gpu.wireVao);
    ctx.deleteBuffer?.(node.gpu.posBuf);
    ctx.deleteBuffer?.(node.gpu.normBuf);
    ctx.deleteBuffer?.(node.gpu.idxBuf);
    ctx.deleteBuffer?.(node.gpu.wirePosBuf);
    node.gpu = undefined;
  };

  const draw = (
    scene: StudioSceneState,
    width: number,
    height: number,
    globalWireframe: boolean,
  ): { calls: number; tris: number; lines: number } => {
    let calls = 0;
    let tris = 0;
    let lines = 0;

    ctx.viewport(0, 0, width, height);
    ctx.clearColor(
      scene.clearColor[0],
      scene.clearColor[1],
      scene.clearColor[2],
      scene.clearColor[3],
    );
    ctx.clear(ctx.COLOR_BUFFER_BIT | ctx.DEPTH_BUFFER_BIT);
    ctx.enable(ctx.DEPTH_TEST);

    const proj = m4Perspective(
      scene.camera.fov,
      width / Math.max(height, 1),
      scene.camera.near,
      scene.camera.far,
    );
    const view = m4LookAt(scene.camera.position, scene.camera.lookAt);
    const vp = m4Multiply(proj, view);

    for (const node of scene.meshes) {
      if (!node.visible || node.type !== "LineSegments") continue;
      if (!node.gpu) uploadNode(node);
      if (!node.gpu) continue;
      const model = getNodeModelMatrix(node);
      const mvp = m4Multiply(vp, model);
      const lineRgb = hexToSrgb01(node.material.color);
      ctx.useProgram(lineProgram);
      ctx.uniformMatrix4fv(lineVpLoc, false, mvp);
      ctx.uniform4f(lineColorLoc, lineRgb[0], lineRgb[1], lineRgb[2], node.material.opacity);
      ctx.bindVertexArray(node.gpu.vao);
      ctx.drawElements(ctx.LINES, node.geometry.indices.length, ctx.UNSIGNED_INT, 0);
      lines += node.geometry.indices.length / 2;
      calls += 1;
    }

    const uploadLights = () => {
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
      ctx.useProgram(meshProgram);
      ctx.uniform3fv(meshUniforms.uCameraPos, scene.camera.position);
      uploadLights();

      if (transparentPass) {
        ctx.enable(ctx.BLEND);
        ctx.blendFunc(ctx.SRC_ALPHA, ctx.ONE_MINUS_SRC_ALPHA);
        ctx.depthMask(false);
      } else {
        ctx.disable(ctx.BLEND);
        ctx.depthMask(true);
      }

      for (const node of scene.meshes) {
        if (!node.visible || node.type !== "Mesh" || node.material.wireframe) continue;
        const isTrans = node.material.transparent || node.material.opacity < 0.999;
        if (isTrans !== transparentPass) continue;
        if (!node.gpu) uploadNode(node);
        if (!node.gpu) continue;

        const model = getNodeModelMatrix(node);
        const mvp = m4Multiply(vp, model);
        const normalMat = m4Normal3(model);
        const baseRgb = hexToLinearRgb(node.material.color);
        const emissiveRgb = hexToLinearRgb(node.material.emissive);

        ctx.uniformMatrix4fv(meshUniforms.uMVP, false, mvp);
        ctx.uniformMatrix4fv(meshUniforms.uModel, false, model);
        ctx.uniformMatrix3fv(meshUniforms.uNormalMat, false, normalMat);
        ctx.uniform4f(
          meshUniforms.uBaseColor,
          baseRgb[0],
          baseRgb[1],
          baseRgb[2],
          node.material.opacity,
        );
        ctx.uniform3fv(meshUniforms.uEmissive, emissiveRgb);
        ctx.uniform1f(meshUniforms.uMetallic, node.material.metalness);
        ctx.uniform1f(meshUniforms.uRoughness, node.material.roughness);

        ctx.bindVertexArray(node.gpu.vao);
        ctx.drawElements(ctx.TRIANGLES, node.geometry.indices.length, ctx.UNSIGNED_INT, 0);
        tris += node.geometry.triangles;
        calls += 1;
      }
      ctx.depthMask(true);
      ctx.disable(ctx.BLEND);
    };

    ctx.enable(ctx.POLYGON_OFFSET_FILL);
    ctx.polygonOffset(1.0, 1.0);
    drawMeshPass(false);
    drawMeshPass(true);
    ctx.disable(ctx.POLYGON_OFFSET_FILL);

    ctx.useProgram(lineProgram);
    for (const node of scene.meshes) {
      if (!node.visible || node.type !== "Mesh") continue;
      if (!node.material.wireframe && !globalWireframe) continue;
      if (!node.gpu) uploadNode(node);
      if (!node.gpu || node.gpu.wireVertexCount === 0) continue;

      const model = getNodeModelMatrix(node);
      const mvp = m4Multiply(vp, model);
      const wireRgb = node.material.wireframe
        ? hexToSrgb01(node.material.color)
        : [0.39, 0.82, 1.0];
      ctx.uniformMatrix4fv(lineVpLoc, false, mvp);
      ctx.uniform4f(lineColorLoc, wireRgb[0], wireRgb[1], wireRgb[2], 0.92);
      ctx.bindVertexArray(node.gpu.wireVao);
      ctx.drawArrays(ctx.LINES, 0, node.gpu.wireVertexCount);
      lines += node.geometry.indices.length;
      calls += 1;
    }
    ctx.bindVertexArray(null);

    return { calls, tris, lines };
  };

  return { gl: ctx, uploadNode, disposeNode, draw };
}

function decodeBase64Bytes(raw: string): Uint8Array {
  const cleaned = raw.replace(/\s+/g, "");
  if (typeof atob === "function") {
    const binStr = atob(cleaned);
    const out = new Uint8Array(binStr.length);
    for (let i = 0; i < binStr.length; i += 1) {
      out[i] = binStr.charCodeAt(i) & 0xff;
    }
    return out;
  }
  const bufCtor = (globalThis as { Buffer?: { from(s: string, enc: string): Uint8Array } }).Buffer;
  if (bufCtor) {
    return new Uint8Array(bufCtor.from(cleaned, "base64"));
  }
  throw new Error("Base64 decoding unavailable in this runtime");
}

function encodeBase64Bytes(bytes: Uint8Array): string {
  const bufCtor = (
    globalThis as { Buffer?: { from(b: Uint8Array): { toString(enc: string): string } } }
  ).Buffer;
  if (bufCtor) {
    return bufCtor.from(bytes).toString("base64");
  }
  const chunkSize = 0x8000;
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += chunkSize) {
    parts.push(String.fromCharCode(...bytes.subarray(i, i + chunkSize)));
  }
  return btoa(parts.join(""));
}

interface DeployedRigBinding {
  parsed: ParsedGlbScene;
  rootTransform: Mat4;
  nodeMeshes: Map<number, StudioMeshNode[]>;
  enemyRootPos: Vec3;
  enemyNodes: StudioMeshNode[];
  vfxBeam: StudioMeshNode;
  vfxSlash: StudioMeshNode;
  vfxBurst: StudioMeshNode;
}

function buildEnemyKumoNodes(): StudioMeshNode[] {
  const baseX = 1.55;
  const baseZ = -0.05;
  const chassis: StudioMeshNode = {
    uuid: "enemy-kumo-chassis",
    name: "enemy-kumo-chassis",
    type: "Mesh",
    visible: true,
    position: [baseX, 0.56, baseZ],
    rotation: [0, -Math.PI * 0.5, 0],
    scale: [1, 1, 1],
    material: makeMaterial("mat-enemy-chassis", "kumo-armor", "#2a1f36", {
      metalness: 0.78,
      roughness: 0.28,
    }),
    geometry: buildChamferedPrism(6, 0.56, 0.42, 0.22, 0.06),
    tag: "enemy",
  };
  const core: StudioMeshNode = {
    uuid: "enemy-kumo-core",
    name: "enemy-kumo-core",
    type: "Mesh",
    visible: true,
    position: [baseX - 0.34, 0.62, baseZ],
    rotation: [0, 0, 0],
    scale: [1, 1, 1],
    material: makeMaterial("mat-enemy-core", "kumo-optic", "#ff2a85", {
      emissive: "#e6176d",
      metalness: 0.3,
      roughness: 0.15,
    }),
    geometry: buildSphere(0.18, 20, 14),
    tag: "enemy",
  };

  const legOffsets: Array<[string, number, number]> = [
    ["fl", -0.45, 0.46],
    ["fr", -0.45, -0.46],
    ["bl", 0.45, 0.46],
    ["br", 0.45, -0.46],
  ];
  const legs: StudioMeshNode[] = legOffsets.map(([tag, dx, dz]) => ({
    uuid: `enemy-kumo-leg-${tag}`,
    name: `enemy-kumo-leg-${tag}`,
    type: "Mesh",
    visible: true,
    position: [baseX + dx, 0.28, baseZ + dz],
    rotation: [dz > 0 ? -0.25 : 0.25, 0, dx > 0 ? -0.22 : 0.22],
    scale: [1, 1, 1],
    material: makeMaterial(`mat-enemy-leg-${tag}`, "kumo-leg", "#4b5568", {
      metalness: 0.85,
      roughness: 0.24,
    }),
    geometry: buildCylinder(0.07, 0.62, 14),
    tag: "enemy",
  }));

  return [chassis, core, ...legs];
}

function createStudioController(): CairnThreeDevToolsV1 {
  let activePreset: "default" | "urban-cyberpunk" = "default";
  let scene: StudioSceneState = createDefaultScene();

  const viewportStage = document.getElementById("viewport-stage");
  const canvas = document.getElementById("studio-viewport") as HTMLCanvasElement | null;
  const previewCanvas = document.getElementById(
    "arena-preview-viewport",
  ) as HTMLCanvasElement | null;
  const fallbackBanner = document.getElementById("webgl-fallback");
  const rendererBadge = document.getElementById("renderer-badge");
  const leftTimerEl = document.getElementById("arena-left-timer");
  const rightTimerEl = document.getElementById("arena-right-timer");
  const glbTelemetryEl = document.getElementById("arena-glb-telemetry");
  const statusBadgeEl = document.getElementById("studio-status-badge");
  const downloadVideoEl = document.getElementById(
    "studio-recording-download",
  ) as HTMLAnchorElement | null;

  const initContext = (target: HTMLCanvasElement | null): WebGL2RenderingContext | null => {
    if (!target || typeof target.getContext !== "function") return null;
    try {
      return target.getContext("webgl2", {
        antialias: true,
        preserveDrawingBuffer: true,
      });
    } catch {
      return null;
    }
  };

  const rawGl = initContext(canvas);
  let renderer: GlRendererInstance | null = rawGl ? createGlRenderer(rawGl) : null;
  let gl: WebGL2RenderingContext | null = renderer ? rawGl : null;

  const rawPreviewGl = initContext(previewCanvas);
  const previewRenderer: GlRendererInstance | null = rawPreviewGl
    ? createGlRenderer(rawPreviewGl)
    : null;

  if (!gl) {
    if (fallbackBanner) fallbackBanner.hidden = false;
    if (rendererBadge) {
      rendererBadge.textContent = "2D Fallback";
      rendererBadge.setAttribute("data-mode", "fallback");
    }
  }

  let layoutMode: "single" | "split-arena" = "single";
  let globalWireframe = false;
  let dirty = false;
  let rafId = 0;
  let drawCountTotal = 0;
  let lastFrameCalls = 0;
  let lastFrameTriangles = 0;
  let lastFrameLines = 0;
  let selectedNodeUuid = scene.meshes[0].uuid;
  let selectedLightUuid = scene.lights[0].uuid;

  // Imported GLB & battle timeline state
  let importedGlb: ParsedGlbScene | null = null;
  let importedLabel = "";
  let previewElapsedSec = 0;
  let previewScene: StudioSceneState | null = null;
  let previewTurntableYaw = 0;
  let deployedRig: DeployedRigBinding | null = null;
  let battleActive = false;
  let battleTimeSec = 0;
  let battleRafId = 0;
  let battleLastPerfMs = 0;
  let lastBattleCueStage = -1;

  // WebAudio synth & recording state
  type SfxCue = "deploy" | "railgun" | "slash" | "victory";
  let activeAudioCtx: AudioContext | null = null;
  let activeAudioDest: MediaStreamAudioDestinationNode | null = null;
  let ambientOsc: OscillatorNode | null = null;

  const triggerSynthSfx = (cue: SfxCue): void => {
    if (!activeAudioCtx || !activeAudioDest) return;
    try {
      const now = activeAudioCtx.currentTime;
      const gain = activeAudioCtx.createGain();
      const osc = activeAudioCtx.createOscillator();

      if (cue === "deploy") {
        osc.type = "triangle";
        osc.frequency.setValueAtTime(140, now);
        osc.frequency.exponentialRampToValueAtTime(38, now + 0.35);
        gain.gain.setValueAtTime(0.28, now);
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.38);
      } else if (cue === "railgun") {
        osc.type = "sawtooth";
        osc.frequency.setValueAtTime(880, now);
        osc.frequency.exponentialRampToValueAtTime(160, now + 0.42);
        gain.gain.setValueAtTime(0.22, now);
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.45);
      } else if (cue === "slash") {
        osc.type = "sine";
        osc.frequency.setValueAtTime(280, now);
        osc.frequency.exponentialRampToValueAtTime(1180, now + 0.16);
        osc.frequency.exponentialRampToValueAtTime(220, now + 0.36);
        gain.gain.setValueAtTime(0.22, now);
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.38);
      } else {
        osc.type = "triangle";
        osc.frequency.setValueAtTime(523.25, now);
        osc.frequency.setValueAtTime(659.25, now + 0.12);
        osc.frequency.setValueAtTime(783.99, now + 0.24);
        gain.gain.setValueAtTime(0.18, now);
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.6);
      }

      osc.connect(gain);
      gain.connect(activeAudioDest);
      osc.start(now);
      osc.stop(now + 0.65);
    } catch {
      // Ignore WebAudio node scheduling errors in constrained environments.
    }
  };

  const getViewportMetrics = (targetCanvas: HTMLCanvasElement | null = canvas) => {
    const dpr =
      typeof window !== "undefined"
        ? clamp(window.devicePixelRatio || 1, 1, 2)
        : 1;
    const cssW = targetCanvas?.clientWidth || targetCanvas?.width || 1280;
    const cssH = targetCanvas?.clientHeight || targetCanvas?.height || 720;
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

  const renderPreviewFrame = (): void => {
    if (!previewScene || layoutMode !== "split-arena") return;
    for (const node of previewScene.meshes) {
      if (node.tag === "hero") {
        node.rotation = [0, previewTurntableYaw, 0];
      }
    }
    if (!previewCanvas || !previewRenderer) return;
    const { width, height } = getViewportMetrics(previewCanvas);
    if (previewCanvas.width !== width || previewCanvas.height !== height) {
      previewCanvas.width = width;
      previewCanvas.height = height;
    }
    previewRenderer.draw(previewScene, width, height, false);
  };

  const renderFrame = (): void => {
    drawCountTotal += 1;
    const { width, height } = getViewportMetrics(canvas);
    if (canvas && (canvas.width !== width || canvas.height !== height)) {
      canvas.width = width;
      canvas.height = height;
    }

    if (renderer) {
      const stats = renderer.draw(scene, width, height, globalWireframe);
      lastFrameCalls = stats.calls;
      lastFrameTriangles = stats.tris;
      lastFrameLines = stats.lines;
    } else {
      const stats = computeSceneStats();
      lastFrameCalls = stats.calls;
      lastFrameTriangles = stats.tris;
      lastFrameLines = stats.lines;
    }
    renderPreviewFrame();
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
  const matColorInput = document.getElementById("mat-color") as HTMLInputElement | null;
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
  const matOpacityInput = document.getElementById("mat-opacity") as HTMLInputElement | null;
  const matOpacityVal = document.getElementById("mat-opacity-val");
  const matWireframeInput = document.getElementById(
    "mat-wireframe",
  ) as HTMLInputElement | null;
  const matVisibleInput = document.getElementById("mat-visible") as HTMLInputElement | null;

  const lightTargetSelect = document.getElementById(
    "light-target-select",
  ) as HTMLSelectElement | null;
  const lightTargetBadge = document.getElementById("light-target-badge");
  const lightColorInput = document.getElementById("light-color") as HTMLInputElement | null;
  const lightIntensityInput = document.getElementById(
    "light-intensity",
  ) as HTMLInputElement | null;
  const lightIntensityVal = document.getElementById("light-intensity-val");
  const lightCastShadowInput = document.getElementById(
    "light-cast-shadow",
  ) as HTMLInputElement | null;

  const camFovInput = document.getElementById("cam-fov") as HTMLInputElement | null;
  const camFovVal = document.getElementById("cam-fov-val");
  const camPosReadout = document.getElementById("cam-pos-readout");
  const camLookReadout = document.getElementById("cam-look-readout");

  function setStatusBadge(text: string | null): void {
    if (!statusBadgeEl) return;
    if (!text) {
      statusBadgeEl.hidden = true;
      statusBadgeEl.textContent = "";
      return;
    }
    statusBadgeEl.hidden = false;
    statusBadgeEl.textContent = text;
  }

  function syncTelemetryHud(): void {
    const vp = getViewportMetrics(canvas);
    if (statCallsEl) statCallsEl.textContent = String(lastFrameCalls);
    if (statTrisEl) statTrisEl.textContent = String(lastFrameTriangles);
    if (statDrawsEl) statDrawsEl.textContent = String(drawCountTotal);
    if (statViewportEl) statViewportEl.textContent = `${vp.width}x${vp.height}`;
  }

  function rebuildSelectOptions(): void {
    if (matTargetSelect) {
      matTargetSelect.textContent = "";
      for (const node of scene.meshes) {
        const opt = document.createElement("option");
        opt.value = node.uuid;
        opt.textContent = node.name;
        matTargetSelect.appendChild(opt);
      }
    }
    if (lightTargetSelect) {
      lightTargetSelect.textContent = "";
      for (const l of scene.lights) {
        const opt = document.createElement("option");
        opt.value = l.uuid;
        opt.textContent = l.name;
        lightTargetSelect.appendChild(opt);
      }
    }
  }

  function syncSceneTreeUi(): void {
    if (!sceneTreeEl) return;
    sceneTreeEl.textContent = "";
    if (nodeCountPill) nodeCountPill.textContent = `${scene.meshes.length} nodes`;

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
        light.uuid === selectedLightUuid ? "tree-item is-selected" : "tree-item";
      li.setAttribute("role", "option");
      li.setAttribute("aria-selected", String(light.uuid === selectedLightUuid));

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
      rebuildSelectOptions();
    }
    const activeNode =
      scene.meshes.find((m) => m.uuid === selectedNodeUuid) ?? scene.meshes[0];
    if (activeNode) {
      if (matTargetSelect) matTargetSelect.value = activeNode.uuid;
      if (matTargetBadge) matTargetBadge.textContent = activeNode.name;
      if (matColorInput) matColorInput.value = activeNode.material.color;
      if (matEmissiveInput) matEmissiveInput.value = activeNode.material.emissive;
      if (matMetalnessInput) matMetalnessInput.value = String(activeNode.material.metalness);
      if (matMetalnessVal) matMetalnessVal.textContent = activeNode.material.metalness.toFixed(2);
      if (matRoughnessInput) matRoughnessInput.value = String(activeNode.material.roughness);
      if (matRoughnessVal) matRoughnessVal.textContent = activeNode.material.roughness.toFixed(2);
      if (matOpacityInput) matOpacityInput.value = String(activeNode.material.opacity);
      if (matOpacityVal) matOpacityVal.textContent = activeNode.material.opacity.toFixed(2);
      if (matWireframeInput) matWireframeInput.checked = activeNode.material.wireframe;
      if (matVisibleInput) matVisibleInput.checked = activeNode.visible;
    }

    const activeLight =
      scene.lights.find((l) => l.uuid === selectedLightUuid) ?? scene.lights[0];
    if (activeLight) {
      if (lightTargetSelect) lightTargetSelect.value = activeLight.uuid;
      if (lightTargetBadge) lightTargetBadge.textContent = activeLight.name;
      if (lightColorInput) lightColorInput.value = activeLight.color;
      if (lightIntensityInput) lightIntensityInput.value = String(activeLight.intensity);
      if (lightIntensityVal) lightIntensityVal.textContent = activeLight.intensity.toFixed(2);
      if (lightCastShadowInput) lightCastShadowInput.checked = activeLight.castShadow;
    }

    if (camFovInput) camFovInput.value = String(Math.round(scene.camera.fov));
    if (camFovVal) camFovVal.textContent = String(Math.round(scene.camera.fov));
    if (camPosReadout) {
      camPosReadout.textContent = scene.camera.position.map((v) => v.toFixed(2)).join(", ");
    }
    if (camLookReadout) {
      camLookReadout.textContent = scene.camera.lookAt.map((v) => v.toFixed(2)).join(", ");
    }
  }

  // --- Arena Layout, Presets, GLB Import, and Semantic Rig Battle ---

  const disposeSceneMeshes = (
    targetScene: StudioSceneState | null,
    targetRenderer: GlRendererInstance | null,
  ): void => {
    if (!targetScene || !targetRenderer) return;
    for (const node of targetScene.meshes) {
      targetRenderer.disposeNode(node);
    }
  };

  const setArenaLayout = (nextLayout: "single" | "split-arena"): void => {
    layoutMode = nextLayout;
    if (viewportStage) {
      viewportStage.setAttribute("data-layout", nextLayout);
    }
    const btn = document.getElementById("btn-split-arena");
    btn?.classList.toggle("is-active", nextLayout === "split-arena");
    btn?.setAttribute("aria-pressed", String(nextLayout === "split-arena"));
    if (leftTimerEl) {
      leftTimerEl.hidden = nextLayout !== "split-arena" && !battleActive;
    }
    markDirty();
  };

  const stopBattleLoop = (): void => {
    battleActive = false;
    if (battleRafId !== 0 && typeof globalThis.cancelAnimationFrame === "function") {
      globalThis.cancelAnimationFrame(battleRafId);
    }
    battleRafId = 0;
  };

  const loadScenePreset = (preset: "default" | "urban-cyberpunk"): void => {
    stopBattleLoop();
    deployedRig = null;
    disposeSceneMeshes(scene, renderer);
    activePreset = preset;
    scene =
      preset === "urban-cyberpunk"
        ? createUrbanCyberpunkScene()
        : createDefaultScene();
    selectedNodeUuid = scene.meshes[0]?.uuid ?? "";
    selectedLightUuid = scene.lights[0]?.uuid ?? "";
    const presetSelect = document.getElementById(
      "select-scene-preset",
    ) as HTMLSelectElement | null;
    if (presetSelect) presetSelect.value = preset;
    if (leftTimerEl) {
      leftTimerEl.textContent =
        preset === "urban-cyberpunk" ? "Cyberpunk · 00.0s" : "Left Scene · 00.0s";
      leftTimerEl.hidden = layoutMode !== "split-arena";
    }
    rebuildSelectOptions();
    syncInspectorUi();
    renderFrame();
  };

  const buildPreviewSceneFromGlb = (parsed: ParsedGlbScene): StudioSceneState => {
    const min = parsed.boundsMin;
    const max = parsed.boundsMax;
    const sizeY = Math.max(max[1] - min[1], 0.05);
    const scaleFactor = clamp(2.0 / sizeY, 0.05, 25);
    const centerX = (min[0] + max[0]) * 0.5;
    const centerZ = (min[2] + max[2]) * 0.5;

    const meshes: StudioMeshNode[] = [
      {
        uuid: "preview-turntable-disc",
        name: "turntable-disc",
        type: "Mesh",
        visible: true,
        position: [0, -0.06, 0],
        rotation: [0, 0, 0],
        scale: [1, 1, 1],
        material: makeMaterial("mat-preview-disc", "turntable-slate", "#1a2232", {
          metalness: 0.45,
          roughness: 0.35,
        }),
        geometry: buildCylinder(1.65, 0.12, 48),
        tag: "scene",
      },
    ];

    for (let i = 0; i < parsed.nodes.length; i += 1) {
      const entry = parsed.nodes[i];
      const pos = entry.geometry.positions;
      const bakedPos = new Float32Array(pos.length);
      const bakedNorm = new Float32Array(entry.geometry.normals.length);
      const nMat = m4Normal3(entry.worldMatrix);
      for (let v = 0; v + 2 < pos.length; v += 3) {
        const wp = transformPos(
          entry.worldMatrix,
          pos[v],
          pos[v + 1],
          pos[v + 2],
        );
        bakedPos[v] = (wp[0] - centerX) * scaleFactor;
        bakedPos[v + 1] = (wp[1] - min[1]) * scaleFactor;
        bakedPos[v + 2] = (wp[2] - centerZ) * scaleFactor;

        const wn = transformNormal(
          nMat,
          entry.geometry.normals[v],
          entry.geometry.normals[v + 1],
          entry.geometry.normals[v + 2],
        );
        bakedNorm[v] = wn[0];
        bakedNorm[v + 1] = wn[1];
        bakedNorm[v + 2] = wn[2];
      }

      const bounds = computeGeometryBounds(bakedPos);
      meshes.push({
        uuid: `preview-glb-${i}`,
        name: entry.name,
        type: "Mesh",
        visible: true,
        position: [0, 0, 0],
        rotation: [0, 0, 0],
        scale: [1, 1, 1],
        material: { ...entry.material, uuid: `preview-mat-${i}` },
        geometry: {
          type: "GlbTurntableGeometry",
          positions: bakedPos,
          normals: bakedNorm,
          indices: entry.geometry.indices,
          vertices: entry.geometry.vertices,
          triangles: entry.geometry.triangles,
          boundsMin: bounds.min,
          boundsMax: bounds.max,
        },
        tag: "hero",
      });
    }

    const lights: StudioLight[] = [
      {
        uuid: "preview-key",
        name: "preview-key",
        type: "DirectionalLight",
        color: "#ffffff",
        intensity: 3.1,
        position: [4, 6, 5],
        castShadow: true,
      },
      {
        uuid: "preview-rim",
        name: "preview-rim",
        type: "DirectionalLight",
        color: "#00f5d4",
        intensity: 2.2,
        position: [-4, 3, -4],
        castShadow: false,
      },
      {
        uuid: "preview-fill",
        name: "preview-fill",
        type: "PointLight",
        color: "#ff2a85",
        intensity: 1.6,
        position: [2, 2, -4],
        castShadow: false,
      },
    ];

    const camera: StudioCamera = {
      uuid: "preview-cam",
      name: "preview-camera",
      type: "PerspectiveCamera",
      position: [3.2, 2.0, 3.6],
      lookAt: [0, 0.95, 0],
      fov: 40,
      near: 0.05,
      far: 100,
      yaw: 0,
      pitch: 0,
      distance: 5.2,
    };
    syncSphericalFromPosition(camera);

    return {
      meshes,
      lights,
      camera,
      clearColor: [0.035, 0.043, 0.075, 1.0],
    };
  };

  const loadGlbBytesIntoStudio = (
    bytes: Uint8Array,
    label = "imported.glb",
    elapsedSec = 0,
  ): Record<string, unknown> => {
    let parsed: ParsedGlbScene;
    try {
      parsed = parseGlbBytes(bytes);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setStatusBadge(`GLB Error: ${msg}`);
      return { ok: false, error: msg };
    }

    if (parsed.nodes.length === 0) {
      const msg = "GLB contains 0 renderable mesh primitives";
      setStatusBadge(msg);
      return { ok: false, error: msg };
    }

    importedGlb = parsed;
    importedLabel = label.trim() || "imported.glb";
    previewElapsedSec =
      typeof elapsedSec === "number" && Number.isFinite(elapsedSec)
        ? Math.max(0, elapsedSec)
        : 0;
    previewTurntableYaw = 0.45;

    disposeSceneMeshes(previewScene, previewRenderer);
    previewScene = buildPreviewSceneFromGlb(parsed);

    if (rightTimerEl) {
      rightTimerEl.textContent = `Turntable · ${previewElapsedSec.toFixed(1)}s`;
    }
    if (glbTelemetryEl) {
      const rigsText =
        parsed.rigGroups.length > 0 ? parsed.rigGroups.join(", ") : "rigid";
      glbTelemetryEl.textContent = `${importedLabel} · ${parsed.nodes.length} parts · ${parsed.totalTriangles} tris · ${rigsText}`;
    }
    setStatusBadge(`Loaded ${importedLabel} (${parsed.nodes.length} parts)`);
    renderPreviewFrame();

    return {
      ok: true,
      label: importedLabel,
      parts: parsed.nodes.length,
      vertices: parsed.totalVertices,
      triangles: parsed.totalTriangles,
      rigGroups: parsed.rigGroups,
    };
  };

  const evaluateBattleAt = (rawTimeSec: number): number => {
    const t = clamp(Number.isFinite(rawTimeSec) ? rawTimeSec : 0, 0, BATTLE_DURATION_SEC);
    battleTimeSec = t;
    previewTurntableYaw = 0.45 + t * 0.9;

    if (leftTimerEl) {
      leftTimerEl.hidden = false;
      leftTimerEl.textContent = `Battle · ${t.toFixed(1)}s / ${BATTLE_DURATION_SEC.toFixed(1)}s`;
    }

    if (!deployedRig) return t;

    const { parsed, rootTransform, nodeMeshes, enemyRootPos, enemyNodes, vfxBeam, vfxSlash, vfxBurst } =
      deployedRig;

    // 4-phase choreography:
    // [0.0, 1.2) Orbital drop + crouch
    // [1.2, 2.8) Railgun energy beam
    // [2.8, 4.6) Plasma slash sweep
    // [4.6, 6.0] Victory pose
    let heroOffsetX = 0;
    let heroOffsetY = 0;
    let heroPitch = 0;
    let heroYaw = 0;
    let torsoYaw = 0;
    let armLPitch = 0;
    let armRPitch = 0;
    let armRYaw = 0;
    let legBend = 0;
    let wingSpread = 0;
    let weaponRPitch = 0;
    let weaponLPitch = 0;

    let enemyRecoilX = 0;
    let enemyTiltZ = 0;
    let enemyDropY = 0;
    let enemyCoreEmissive = "#e6176d";

    vfxBeam.visible = false;
    vfxSlash.visible = false;
    vfxBurst.visible = false;

    if (t < 1.2) {
      const p = clamp(t / 0.72, 0, 1);
      heroOffsetY = (1 - p) * (1 - p) * 2.15;
      const crouch = t > 0.65 ? Math.sin(((t - 0.65) / 0.55) * Math.PI) : 0;
      legBend = crouch * 0.42;
      heroPitch = crouch * 0.18;
      wingSpread = 0.45 * (1 - p) + crouch * 0.25;
      armLPitch = -0.35 - crouch * 0.3;
      armRPitch = -0.35 - crouch * 0.3;

      if (t >= 0.68) {
        const ringT = clamp((t - 0.68) / 0.45, 0, 1);
        vfxBurst.visible = true;
        vfxBurst.position = [-1.25, 0.14, 0.15];
        const s = 0.35 + ringT * 1.45;
        vfxBurst.scale = [s, 0.25, s];
        vfxBurst.material.color = "#00f5d4";
        vfxBurst.material.emissive = "#00e5c8";
        vfxBurst.material.opacity = clamp(1 - ringT * 0.85, 0.1, 0.9);
        vfxBurst.material.transparent = true;
      }
    } else if (t < 2.8) {
      const p = (t - 1.2) / 1.6;
      const firePulse = Math.sin(clamp(p, 0, 1) * Math.PI);
      torsoYaw = -0.25 * firePulse;
      armRPitch = -1.38 * firePulse;
      armRYaw = -0.12;
      weaponRPitch = -1.45 * firePulse;
      armLPitch = -0.55;
      wingSpread = 0.35;

      if (t > 1.38 && t < 2.55) {
        const beamP = (t - 1.38) / 1.17;
        vfxBeam.visible = true;
        vfxBeam.position = [0.15, 1.08, 0.05];
        vfxBeam.rotation = [0, 0, Math.PI * 0.5];
        const radiusScale = 0.7 + 0.55 * Math.sin(beamP * Math.PI);
        vfxBeam.scale = [radiusScale, 1.0, radiusScale];

        vfxBurst.visible = true;
        vfxBurst.position = [enemyRootPos[0] - 0.2, 0.68, enemyRootPos[2]];
        const bs = 0.65 + 0.55 * Math.sin(beamP * Math.PI * 2);
        vfxBurst.scale = [bs, bs, bs];
        vfxBurst.material.color = "#ffaa1a";
        vfxBurst.material.emissive = "#ff7700";
        vfxBurst.material.opacity = 0.9;
        vfxBurst.material.transparent = true;

        enemyRecoilX = 0.22 * Math.sin(beamP * Math.PI);
        enemyTiltZ = -0.14 * Math.sin(beamP * Math.PI);
        enemyCoreEmissive = "#ffffff";
      }
    } else if (t < 4.6) {
      const p = (t - 2.8) / 1.8;
      const dash = Math.sin(p * Math.PI);
      heroOffsetX = dash * 1.45;
      heroYaw = 0.25 * Math.sin(p * Math.PI * 2);
      torsoYaw = Math.sin(p * Math.PI * 2) * 0.75;
      armLPitch = -1.1 - 0.5 * Math.sin(p * Math.PI * 2);
      armRPitch = -1.2 + 0.65 * Math.cos(p * Math.PI * 2);
      weaponLPitch = -1.25;
      weaponRPitch = -1.1;
      wingSpread = 0.55;

      if (t > 3.1 && t < 4.35) {
        const slashP = (t - 3.1) / 1.25;
        vfxSlash.visible = true;
        vfxSlash.position = [0.75, 0.92, 0.0];
        vfxSlash.rotation = [0.55, slashP * Math.PI * 1.4, -0.45];
        const ss = 0.8 + 0.45 * Math.sin(slashP * Math.PI);
        vfxSlash.scale = [ss, ss, ss];

        vfxBurst.visible = true;
        vfxBurst.position = [enemyRootPos[0], 0.72, enemyRootPos[2]];
        vfxBurst.scale = [1.1 * Math.sin(slashP * Math.PI), 1.1 * Math.sin(slashP * Math.PI), 1.1 * Math.sin(slashP * Math.PI)];
        vfxBurst.material.color = "#ff2a85";
        vfxBurst.material.emissive = "#ff2a85";
        vfxBurst.material.opacity = 0.85;
        vfxBurst.material.transparent = true;

        enemyRecoilX = 0.35 * Math.sin(slashP * Math.PI);
        enemyTiltZ = -0.22 * Math.sin(slashP * Math.PI);
        enemyCoreEmissive = "#ffaa1a";
      }
    } else {
      const p = clamp((t - 4.6) / 0.8, 0, 1);
      torsoYaw = 0.15 * p;
      armRPitch = -2.15 * p;
      weaponRPitch = -1.65 * p;
      armLPitch = -0.35 * p;
      wingSpread = 0.65 * p;
      enemyDropY = -0.04 * p;
      enemyTiltZ = -0.08 * p;
      enemyCoreEmissive = "#330a1c";
    }

    const rigAnimationFor = (rig: RigGroupName | null): { pos: Vec3; rot: Vec3 } => {
      switch (rig) {
        case "pelvis":
          return { pos: [0, -legBend * 0.25, 0], rot: [heroPitch, 0, 0] };
        case "torso":
          return { pos: [0, 0, 0], rot: [heroPitch * 0.4, torsoYaw, 0] };
        case "head":
          return { pos: [0, 0, 0], rot: [-heroPitch * 0.3, -torsoYaw * 0.4, 0] };
        case "arm_l":
          return { pos: [0, 0, 0], rot: [armLPitch, 0, 0.15] };
        case "arm_r":
          return { pos: [0, 0, 0], rot: [armRPitch, armRYaw, -0.15] };
        case "weapon_l":
          return { pos: [0, 0, 0], rot: [weaponLPitch, 0, 0] };
        case "weapon_r":
          return { pos: [0, 0, 0], rot: [weaponRPitch, 0, 0] };
        case "leg_l":
          return { pos: [0, 0, 0], rot: [legBend, 0, 0] };
        case "leg_r":
          return { pos: [0, 0, 0], rot: [-legBend * 0.8, 0, 0] };
        case "wings":
          return { pos: [0, 0, 0], rot: [-wingSpread * 0.4, 0, 0] };
        default:
          return { pos: [0, 0, 0], rot: [0, 0, 0] };
      }
    };

    const battleRootMotion = m4FromEulerTRS(
      [heroOffsetX, heroOffsetY, 0],
      [0, heroYaw, 0],
      [1, 1, 1],
    );
    const rootWorld = m4Multiply(battleRootMotion, rootTransform);

    const hierarchyByIdx = new Map<number, ParsedGlbHierarchyNode>();
    for (const h of parsed.hierarchy) {
      hierarchyByIdx.set(h.index, h);
    }
    const worldCache = new Map<number, Mat4>();

    const resolveHierarchyWorld = (idx: number, inheritedRig: RigGroupName | null): Mat4 => {
      const cached = worldCache.get(idx);
      if (cached) return cached;
      const h = hierarchyByIdx.get(idx);
      if (!h) return rootWorld;
      const effectiveRig = h.rigGroup ?? inheritedRig;
      const parentWorld =
        h.parentIndex !== null
          ? resolveHierarchyWorld(h.parentIndex, effectiveRig)
          : rootWorld;
      const anim = h.rigGroup ? rigAnimationFor(h.rigGroup) : { pos: [0, 0, 0] as Vec3, rot: [0, 0, 0] as Vec3 };
      const animMat = m4FromEulerTRS(anim.pos, anim.rot, [1, 1, 1]);
      const localMat = h.hasMatrix
        ? h.localMatrix
        : m4FromQuatTRS(h.translation, h.rotationQuat, h.scale);
      const world = m4Multiply(parentWorld, m4Multiply(localMat, animMat));
      worldCache.set(idx, world);
      return world;
    };

    for (const [nodeIdx, spawned] of nodeMeshes.entries()) {
      const h = hierarchyByIdx.get(nodeIdx);
      const world = resolveHierarchyWorld(nodeIdx, h?.rigGroup ?? null);
      const decomp = decomposeMatrixTRS(world);
      for (const meshNode of spawned) {
        meshNode.worldMatrixOverride = world;
        meshNode.position = decomp.translation;
        meshNode.rotation = decomp.rotationEuler;
        meshNode.scale = decomp.scale;
      }
    }

    for (const en of enemyNodes) {
      if (en.name === "enemy-kumo-chassis") {
        en.position = [enemyRootPos[0] + enemyRecoilX, 0.56 + enemyDropY, enemyRootPos[2]];
        en.rotation = [0, -Math.PI * 0.5, enemyTiltZ];
      } else if (en.name === "enemy-kumo-core") {
        en.position = [
          enemyRootPos[0] - 0.34 + enemyRecoilX,
          0.62 + enemyDropY,
          enemyRootPos[2],
        ];
        en.material.emissive = enemyCoreEmissive;
      } else {
        const tag = en.name.replace("enemy-kumo-leg-", "");
        const dx = tag.startsWith("f") ? -0.45 : 0.45;
        const dz = tag.endsWith("l") ? 0.46 : -0.46;
        en.position = [enemyRootPos[0] + dx + enemyRecoilX * 0.5, 0.28, enemyRootPos[2] + dz];
      }
    }

    return t;
  };

  const deployGlbToArena = (): Record<string, unknown> => {
    if (!importedGlb || importedGlb.nodes.length === 0) {
      return { ok: false, error: "No GLB loaded; import or load_glb_base64 first" };
    }

    stopBattleLoop();

    // Remove previous deployed hero / VFX nodes; keep scene & enemy nodes clean
    const retained: StudioMeshNode[] = [];
    for (const node of scene.meshes) {
      if (node.tag === "hero" || node.tag === "vfx") {
        renderer?.disposeNode(node);
      } else {
        if (activePreset === "default" && node.tag === "scene" && !ENV_GROUND_NODE_RE.test(node.name)) {
          node.visible = false;
        }
        retained.push(node);
      }
    }
    scene.meshes = retained;

    const min = importedGlb.boundsMin;
    const max = importedGlb.boundsMax;
    const sizeY = Math.max(max[1] - min[1], 0.05);
    const normScale = clamp(2.1 / sizeY, 0.05, 25);
    const centerX = (min[0] + max[0]) * 0.5;
    const centerZ = (min[2] + max[2]) * 0.5;

    // Normalize hero to minWorldY = 0 at (-1.25, 0, 0.15) facing +X toward enemy
    const heroBaseX = -1.25;
    const heroBaseZ = 0.15;
    const placeMat = m4FromEulerTRS([heroBaseX, 0, heroBaseZ], [0, Math.PI * 0.5, 0], [normScale, normScale, normScale]);
    const recenterMat = m4FromEulerTRS([-centerX, -min[1], -centerZ], [0, 0, 0], [1, 1, 1]);
    const rootTransform = m4Multiply(placeMat, recenterMat);

    const nodeMeshes = new Map<number, StudioMeshNode[]>();
    for (let i = 0; i < importedGlb.nodes.length; i += 1) {
      const entry = importedGlb.nodes[i];
      const world = m4Multiply(rootTransform, entry.worldMatrix);
      const decomp = decomposeMatrixTRS(world);
      const spawned: StudioMeshNode = {
        uuid: `hero-${i}-${entry.name}`,
        name: entry.name,
        type: "Mesh",
        visible: true,
        position: decomp.translation,
        rotation: decomp.rotationEuler,
        scale: decomp.scale,
        material: { ...entry.material, uuid: `hero-mat-${i}` },
        geometry: entry.geometry,
        tag: "hero",
        worldMatrixOverride: world,
      };
      scene.meshes.push(spawned);
      const list = nodeMeshes.get(entry.nodeIndex) ?? [];
      list.push(spawned);
      nodeMeshes.set(entry.nodeIndex, list);
    }

    let enemyNodes = scene.meshes.filter((m) => m.tag === "enemy");
    if (enemyNodes.length === 0) {
      enemyNodes = buildEnemyKumoNodes();
      scene.meshes.push(...enemyNodes);
    }

    const vfxBeam: StudioMeshNode = {
      uuid: "vfx-railgun-beam",
      name: "vfx-railgun-beam",
      type: "Mesh",
      visible: false,
      position: [0.15, 1.08, 0.05],
      rotation: [0, 0, Math.PI * 0.5],
      scale: [1, 1, 1],
      material: makeMaterial("mat-vfx-beam", "railgun-beam", "#00f5d4", {
        emissive: "#00f5d4",
        metalness: 0.1,
        roughness: 0.1,
        opacity: 0.88,
        transparent: true,
      }),
      geometry: buildCylinder(0.08, 2.55, 16),
      tag: "vfx",
    };

    const vfxSlash: StudioMeshNode = {
      uuid: "vfx-plasma-slash",
      name: "vfx-plasma-slash",
      type: "Mesh",
      visible: false,
      position: [0.75, 0.92, 0.0],
      rotation: [0.55, 0, -0.45],
      scale: [1, 1, 1],
      material: makeMaterial("mat-vfx-slash", "plasma-slash", "#ff2a85", {
        emissive: "#ff2a85",
        metalness: 0.1,
        roughness: 0.12,
        opacity: 0.85,
        transparent: true,
      }),
      geometry: buildTorus(0.95, 0.055, 32, 12),
      tag: "vfx",
    };

    const vfxBurst: StudioMeshNode = {
      uuid: "vfx-impact-burst",
      name: "vfx-impact-burst",
      type: "Mesh",
      visible: false,
      position: [1.35, 0.68, -0.05],
      rotation: [0, 0, 0],
      scale: [1, 1, 1],
      material: makeMaterial("mat-vfx-burst", "impact-burst", "#ffaa1a", {
        emissive: "#ff8800",
        metalness: 0.1,
        roughness: 0.15,
        opacity: 0.85,
        transparent: true,
      }),
      geometry: buildSphere(0.32, 20, 14),
      tag: "vfx",
    };

    scene.meshes.push(vfxBeam, vfxSlash, vfxBurst);

    deployedRig = {
      parsed: importedGlb,
      rootTransform,
      nodeMeshes,
      enemyRootPos: [1.55, 0, -0.05],
      enemyNodes,
      vfxBeam,
      vfxSlash,
      vfxBurst,
    };

    rebuildSelectOptions();
    syncInspectorUi();
    evaluateBattleAt(0);
    renderFrame();

    battleActive = true;
    battleTimeSec = 0;
    lastBattleCueStage = -1;
    battleLastPerfMs = typeof performance !== "undefined" ? performance.now() : Date.now();
    setStatusBadge("Battle Timeline Active (6.0s)");

    const stepBattle = () => {
      if (!battleActive) return;
      const nowMs = typeof performance !== "undefined" ? performance.now() : Date.now();
      const dt = clamp((nowMs - battleLastPerfMs) / 1000, 0.001, 0.1);
      battleLastPerfMs = nowMs;
      const nextT = battleTimeSec + dt;

      if (nextT >= 0.68 && lastBattleCueStage < 0) {
        lastBattleCueStage = 0;
        triggerSynthSfx("deploy");
      } else if (nextT >= 1.38 && lastBattleCueStage < 1) {
        lastBattleCueStage = 1;
        triggerSynthSfx("railgun");
      } else if (nextT >= 3.1 && lastBattleCueStage < 2) {
        lastBattleCueStage = 2;
        triggerSynthSfx("slash");
      } else if (nextT >= 4.7 && lastBattleCueStage < 3) {
        lastBattleCueStage = 3;
        triggerSynthSfx("victory");
      }

      if (nextT >= BATTLE_DURATION_SEC) {
        evaluateBattleAt(BATTLE_DURATION_SEC);
        renderFrame();
        battleActive = false;
        battleRafId = 0;
        setStatusBadge("Battle Complete (6.0s)");
        return;
      }

      evaluateBattleAt(nextT);
      renderFrame();
      if (typeof globalThis.requestAnimationFrame === "function") {
        battleRafId = globalThis.requestAnimationFrame(stepBattle);
      }
    };

    if (typeof globalThis.requestAnimationFrame === "function") {
      battleRafId = globalThis.requestAnimationFrame(stepBattle);
    }

    return {
      ok: true,
      deployedParts: importedGlb.nodes.length,
      rigGroups: importedGlb.rigGroups,
      enemySpawned: true,
      durationSec: BATTLE_DURATION_SEC,
    };
  };

  // --- Deterministic QA Audit ---

  const computeLuminanceStats = (width: number, height: number): QaAuditResult["luminance"] => {
    const canSample2d =
      canvas &&
      typeof document.createElement === "function" &&
      typeof canvas.width === "number" &&
      canvas.width > 0;

    if (canSample2d) {
      const sampleCanvas = document.createElement("canvas") as HTMLCanvasElement;
      const scale = Math.min(1, 256 / Math.max(width, height, 1));
      const sw = Math.max(1, Math.round(width * scale));
      const sh = Math.max(1, Math.round(height * scale));
      sampleCanvas.width = sw;
      sampleCanvas.height = sh;
      const ctx2d =
        typeof sampleCanvas.getContext === "function"
          ? sampleCanvas.getContext("2d", { willReadFrequently: true })
          : null;
      if (
        ctx2d &&
        typeof ctx2d.drawImage === "function" &&
        typeof ctx2d.getImageData === "function"
      ) {
        ctx2d.drawImage(canvas, 0, 0, sw, sh);
        const img = ctx2d.getImageData(0, 0, sw, sh);
        const data = img.data;
        const pixelCount = sw * sh;
        const hist = new Uint32Array(256);
        let lumaSum = 0;
        let clipped = 0;
        let leftSum = 0;
        let leftCount = 0;
        let rightSum = 0;
        let rightCount = 0;

        for (let py = 0; py < sh; py += 1) {
          for (let px = 0; px < sw; px += 1) {
            const idx = (py * sw + px) * 4;
            const luma =
              0.2126 * data[idx] +
              0.7152 * data[idx + 1] +
              0.0722 * data[idx + 2];
            const bin = clamp(Math.round(luma), 0, 255);
            hist[bin] += 1;
            lumaSum += luma;
            if (luma > 245) clipped += 1;
            if (px < sw * 0.5) {
              leftSum += luma;
              leftCount += 1;
            } else {
              rightSum += luma;
              rightCount += 1;
            }
          }
        }

        const meanLuma = pixelCount > 0 ? lumaSum / pixelCount : 0;
        const target95 = Math.ceil(pixelCount * 0.95);
        let cumulative = 0;
        let p95 = 0;
        for (let b = 0; b < 256; b += 1) {
          cumulative += hist[b];
          if (cumulative >= target95) {
            p95 = b;
            break;
          }
        }
        const pctClippedGt245 = pixelCount > 0 ? (clipped / pixelCount) * 100 : 0;
        const meanLeft = leftCount > 0 ? leftSum / leftCount : 0;
        const meanRight = rightCount > 0 ? rightSum / rightCount : 0;
        const leftRightBalance =
          (meanRight - meanLeft) / Math.max(meanRight + meanLeft, 1);

        return {
          meanLuma: Number(meanLuma.toFixed(2)),
          p95,
          pctClippedGt245: Number(pctClippedGt245.toFixed(2)),
          isBlank: meanLuma < 2 && p95 < 5,
          leftRightBalance: Number(leftRightBalance.toFixed(3)),
        };
      }
    }

    const stats = computeSceneStats();
    const hasLight = scene.lights.some((l) => l.intensity > 0.05);
    const activePixels = gl !== null && stats.tris > 0 && hasLight;
    return {
      meanLuma: activePixels ? 48 : 0,
      p95: activePixels ? 128 : 0,
      pctClippedGt245: 0,
      isBlank: !activePixels,
      leftRightBalance: 0,
    };
  };

  const runQaAudit = (): QaAuditResult => {
    if (dirty) {
      dirty = false;
      renderFrame();
    }

    let gpuRenderer = "unavailable";
    if (gl) {
      try {
        const dbg =
          typeof gl.getExtension === "function"
            ? gl.getExtension("WEBGL_debug_renderer_info")
            : null;
        const param =
          dbg && typeof gl.getParameter === "function"
            ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL)
            : typeof gl.getParameter === "function"
              ? gl.getParameter(gl.RENDERER)
              : null;
        gpuRenderer = typeof param === "string" && param ? param : "webgl2-native";
      } catch {
        gpuRenderer = "webgl2-native";
      }
    }

    const isSoftwareRenderer =
      /(swiftshader|llvmpipe|software|mesa offscreen)/i.test(gpuRenderer);
    const { width, height } = getViewportMetrics(canvas);
    const luminance = computeLuminanceStats(width, height);

    const proj = m4Perspective(
      scene.camera.fov,
      width / Math.max(height, 1),
      scene.camera.near,
      scene.camera.far,
    );
    const view = m4LookAt(scene.camera.position, scene.camera.lookAt);
    const vp = m4Multiply(proj, view);

    const auditedNodes: QaAuditResult["nodes"] = [];
    const issues: QaAuditIssue[] = [];

    if (luminance.isBlank) {
      issues.push({
        code: "BLANK_FRAME",
        severity: "error",
        targetName: "studio-scene",
        message: "Canvas luminance is effectively blank",
        suggestedPatch: {
          action: "light_tune",
          targetName: scene.lights[0]?.name ?? "key-light",
          light: { intensity: 3.2 },
        },
      });
    } else if (luminance.meanLuma < 15) {
      issues.push({
        code: "LOW_EXPOSURE",
        severity: "warn",
        targetName: "studio-scene",
        message: `Low mean scene luminance (${luminance.meanLuma})`,
        suggestedPatch: {
          action: "light_tune",
          targetName: scene.lights[0]?.name ?? "key-light",
          light: { intensity: Number(((scene.lights[0]?.intensity ?? 2.5) * 1.4).toFixed(2)) },
        },
      });
    }

    if (luminance.pctClippedGt245 > 12) {
      issues.push({
        code: "HIGHLIGHT_CLIP",
        severity: "warn",
        targetName: "studio-scene",
        message: `Highlight clipping ${luminance.pctClippedGt245}% exceeds 12%`,
        suggestedPatch: {
          action: "light_tune",
          targetName: scene.lights[0]?.name ?? "key-light",
          light: { intensity: Number(((scene.lights[0]?.intensity ?? 2.8) * 0.75).toFixed(2)) },
        },
      });
    }

    for (const node of scene.meshes) {
      if (!node.visible || node.type === "LineSegments" || node.geometry.triangles <= 0) {
        continue;
      }
      const pos = node.geometry.positions;
      const vCount = Math.floor(pos.length / 3);
      const stride = vCount > 2048 ? Math.ceil(vCount / 1024) : 1;
      const model = getNodeModelMatrix(node);

      let minWorldY = Infinity;
      let minNdcX = Infinity;
      let minNdcY = Infinity;
      let maxNdcX = -Infinity;
      let maxNdcY = -Infinity;

      for (let vi = 0; vi < vCount; vi += stride) {
        const wp = transformPos(model, pos[vi * 3], pos[vi * 3 + 1], pos[vi * 3 + 2]);
        if (wp[1] < minWorldY) minWorldY = wp[1];

        const clipX = vp[0] * wp[0] + vp[4] * wp[1] + vp[8] * wp[2] + vp[12];
        const clipY = vp[1] * wp[0] + vp[5] * wp[1] + vp[9] * wp[2] + vp[13];
        const clipW = vp[3] * wp[0] + vp[7] * wp[1] + vp[11] * wp[2] + vp[15];
        if (clipW <= 1e-5) continue;
        const nx = clamp(clipX / clipW, -4, 4);
        const ny = clamp(clipY / clipW, -4, 4);
        if (nx < minNdcX) minNdcX = nx;
        if (ny < minNdcY) minNdcY = ny;
        if (nx > maxNdcX) maxNdcX = nx;
        if (ny > maxNdcY) maxNdcY = ny;
      }
      if (!Number.isFinite(minWorldY)) minWorldY = 0;
      if (!Number.isFinite(minNdcX)) {
        minNdcX = 0;
        minNdcY = 0;
        maxNdcX = 0;
        maxNdcY = 0;
      }

      const isEnvGround = ENV_GROUND_NODE_RE.test(node.name);
      const edgeClipped =
        !isEnvGround &&
        (minNdcX < -0.92 || maxNdcX > 0.92 || minNdcY < -0.92 || maxNdcY > 0.92);
      const hudOverlap = !isEnvGround && (minNdcY < -0.84 || maxNdcY > 0.84);
      const groundClipped = !isEnvGround && minWorldY < -0.05;

      auditedNodes.push({
        uuid: node.uuid,
        name: node.name,
        ndcMin: [Number(minNdcX.toFixed(3)), Number(minNdcY.toFixed(3))],
        ndcMax: [Number(maxNdcX.toFixed(3)), Number(maxNdcY.toFixed(3))],
        minWorldY: Number(minWorldY.toFixed(3)),
        edgeClipped,
        hudOverlap,
        groundClipped,
      });

      if (groundClipped) {
        issues.push({
          code: "GROUND_CLIP",
          severity: "error",
          targetName: node.name,
          message: `Node ${node.name} penetrates ground plane (minWorldY=${minWorldY.toFixed(3)})`,
          suggestedPatch:
            node.tag === "hero"
              ? { action: "studio_action", studioOp: "deploy_battle" }
              : {
                  action: "studio_action",
                  studioOp: "load_scene_preset",
                  preset: activePreset,
                },
        });
      }
      if (edgeClipped) {
        issues.push({
          code: "FRUSTUM_EDGE_CLIP",
          severity: "error",
          targetName: node.name,
          message: `Node ${node.name} exceeds frustum margin (|ndc| > 0.92)`,
          suggestedPatch: {
            action: "camera_pose",
            distanceScale: 1.25,
          },
        });
      }
      if (hudOverlap) {
        issues.push({
          code: "HUD_OVERLAP",
          severity: "warn",
          targetName: node.name,
          message: `Node ${node.name} overlaps HUD band (|ndcY| > 0.84)`,
          suggestedPatch: {
            action: "camera_pose",
            lookAt: [
              scene.camera.lookAt[0],
              Number((scene.camera.lookAt[1] - 0.25).toFixed(2)),
              scene.camera.lookAt[2],
            ],
          },
        });
      }
    }

    const passed = !issues.some((iss) => iss.severity === "error");
    return {
      ok: true,
      gpuRenderer,
      isSoftwareRenderer,
      canvasSize: [width, height],
      luminance,
      nodes: auditedNodes,
      issues,
      passed,
    };
  };

  // --- Native Studio Recorder (2D Compositor + WebAudio Synth + MediaRecorder) ---

  let recordingActive = false;
  let recordingStarting = false;
  let abortStartRequested = false;
  let recorderLastError: string | null = null;
  let activeRecorder: MediaRecorder | null = null;
  let activeMimeType = "";
  let activeHasAudio = false;
  let activeStartMs = 0;
  let recordedChunks: Blob[] = [];
  let activeCompositeStream: MediaStream | null = null;
  let compositorTimerId: ReturnType<typeof setInterval> | null = null;
  let safetyStopTimerId: ReturnType<typeof setTimeout> | null = null;
  let activeVideoUrl: string | null = null;

  const cleanupRecordingResources = (): void => {
    if (compositorTimerId !== null) {
      clearInterval(compositorTimerId);
      compositorTimerId = null;
    }
    if (safetyStopTimerId !== null) {
      clearTimeout(safetyStopTimerId);
      safetyStopTimerId = null;
    }
    if (activeCompositeStream) {
      for (const track of activeCompositeStream.getTracks()) {
        try {
          track.stop();
        } catch {
          // Ignore already-ended tracks.
        }
      }
      activeCompositeStream = null;
    }
    if (ambientOsc) {
      try {
        ambientOsc.stop();
      } catch {
        // Ignore already-stopped oscillator.
      }
      ambientOsc = null;
    }
    if (activeAudioCtx) {
      const ctx = activeAudioCtx;
      activeAudioCtx = null;
      activeAudioDest = null;
      void ctx.close().catch(() => {});
    }
    const recBtn = document.getElementById("btn-record-studio");
    recBtn?.classList.remove("is-recording");
    recBtn?.setAttribute("aria-pressed", "false");
    if (recBtn) recBtn.textContent = "Record";
  };

  const selectSupportedRecorderMime = (includeAudio: boolean): string => {
    const mrCtor = (globalThis as { MediaRecorder?: typeof MediaRecorder }).MediaRecorder;
    if (!mrCtor || typeof mrCtor.isTypeSupported !== "function") {
      return "video/webm";
    }
    const candidates = includeAudio
      ? [
          "video/webm;codecs=vp9,opus",
          "video/webm;codecs=vp8,opus",
          "video/webm",
        ]
      : ["video/webm;codecs=vp9", "video/webm;codecs=vp8", "video/webm"];
    for (const candidate of candidates) {
      if (mrCtor.isTypeSupported(candidate)) return candidate;
    }
    return "video/webm";
  };

  const recorder: RecorderContract = {
    async start(opts) {
      if (recordingActive || recordingStarting) {
        return {
          ok: false,
          mimeType: activeMimeType,
          hasAudioTrack: activeHasAudio,
          error: "Recorder already active",
        };
      }
      const mrCtor = (globalThis as { MediaRecorder?: typeof MediaRecorder }).MediaRecorder;
      if (typeof mrCtor !== "function") {
        return {
          ok: false,
          mimeType: "",
          hasAudioTrack: false,
          error: "MediaRecorder unavailable",
        };
      }

      recordingStarting = true;
      abortStartRequested = false;
      recorderLastError = null;

      try {
        const fps = clamp(Math.round(opts?.fps ?? 30), 10, 60);
        const maxDurationMs = clamp(Math.round(opts?.maxDurationMs ?? 30000), 250, 30000);
        const wantAudio = opts?.includeAudio !== false;

        const compCanvas = document.createElement("canvas") as HTMLCanvasElement;
        const outW = 1280;
        const outH = 720;
        compCanvas.width = outW;
        compCanvas.height = outH;
        const compCtx =
          typeof compCanvas.getContext === "function"
            ? compCanvas.getContext("2d")
            : null;
        if (!compCtx || typeof compCanvas.captureStream !== "function") {
          return {
            ok: false,
            mimeType: "",
            hasAudioTrack: false,
            error: "Canvas captureStream unavailable",
          };
        }

        const drawCompositedFrame = (): void => {
          compCtx.fillStyle = "#0b0d12";
          compCtx.fillRect(0, 0, outW, outH);

          if (layoutMode === "split-arena" && previewCanvas && previewCanvas.width > 0) {
            const halfW = outW * 0.5;
            if (canvas && canvas.width > 0 && canvas.height > 0) {
              compCtx.drawImage(canvas, 0, 0, halfW - 1, outH);
            }
            compCtx.drawImage(previewCanvas, halfW + 1, 0, halfW - 1, outH);
            compCtx.fillStyle = "rgba(255,255,255,0.22)";
            compCtx.fillRect(halfW - 1, 0, 2, outH);

            compCtx.font = "600 16px monospace";
            compCtx.fillStyle = "rgba(11,13,18,0.82)";
            compCtx.fillRect(14, 14, 240, 28);
            compCtx.fillRect(halfW + 14, 14, 240, 28);
            compCtx.fillStyle = "#64d2ff";
            compCtx.fillText(leftTimerEl?.textContent || "Left Scene", 24, 33);
            compCtx.fillStyle = "#ff69b4";
            compCtx.fillText(rightTimerEl?.textContent || "Turntable", halfW + 24, 33);
          } else if (canvas && canvas.width > 0 && canvas.height > 0) {
            compCtx.drawImage(canvas, 0, 0, outW, outH);
            if (leftTimerEl && !leftTimerEl.hidden && leftTimerEl.textContent) {
              compCtx.font = "600 16px monospace";
              compCtx.fillStyle = "rgba(11,13,18,0.82)";
              compCtx.fillRect(14, 14, 240, 28);
              compCtx.fillStyle = "#64d2ff";
              compCtx.fillText(leftTimerEl.textContent, 24, 33);
            }
          }
        };

        drawCompositedFrame();
        const videoStream = compCanvas.captureStream(fps);
        const tracks: MediaStreamTrack[] = [...videoStream.getVideoTracks()];

        activeHasAudio = false;
        if (wantAudio) {
          const AudioCtxCtor =
            (globalThis as { AudioContext?: typeof AudioContext }).AudioContext ??
            (globalThis as { webkitAudioContext?: typeof AudioContext })
              .webkitAudioContext;
          if (typeof AudioCtxCtor === "function") {
            try {
              activeAudioCtx = new AudioCtxCtor();
              if (activeAudioCtx.state === "suspended") {
                await activeAudioCtx.resume().catch(() => {});
              }
              activeAudioDest = activeAudioCtx.createMediaStreamDestination();
              const padGain = activeAudioCtx.createGain();
              padGain.gain.value = 0.025;
              ambientOsc = activeAudioCtx.createOscillator();
              ambientOsc.type = "sine";
              ambientOsc.frequency.value = 110;
              ambientOsc.connect(padGain);
              padGain.connect(activeAudioDest);
              ambientOsc.start();
              for (const at of activeAudioDest.stream.getAudioTracks()) {
                tracks.push(at);
                activeHasAudio = true;
              }
            } catch {
              activeHasAudio = false;
            }
          }
        }

        if (abortStartRequested) {
          for (const t of tracks) {
            try {
              t.stop();
            } catch {
              // Ignore track stop failure during aborted startup.
            }
          }
          cleanupRecordingResources();
          return {
            ok: false,
            mimeType: "",
            hasAudioTrack: false,
            error: "Recorder start aborted by stop()",
          };
        }

        const StreamCtor = (globalThis as { MediaStream?: typeof MediaStream }).MediaStream;
        activeCompositeStream =
          typeof StreamCtor === "function" ? new StreamCtor(tracks) : videoStream;
        activeMimeType = selectSupportedRecorderMime(activeHasAudio);

        try {
          activeRecorder = new mrCtor(activeCompositeStream, {
            mimeType: activeMimeType,
          });
        } catch {
          activeMimeType = "video/webm";
          activeRecorder = new mrCtor(activeCompositeStream);
        }

        recordedChunks = [];
        recordingActive = true;
        activeStartMs = Date.now();
        activeRecorder.ondataavailable = (ev: BlobEvent) => {
          if (ev.data && ev.data.size > 0) {
            recordedChunks.push(ev.data);
          }
        };
        activeRecorder.onerror = () => {
          recorderLastError = "MediaRecorder stream error";
          cleanupRecordingResources();
          recordingActive = false;
          activeRecorder = null;
        };

        const recBtn = document.getElementById("btn-record-studio");
        recBtn?.classList.add("is-recording");
        recBtn?.setAttribute("aria-pressed", "true");
        if (recBtn) recBtn.textContent = "Stop Rec";
        setStatusBadge("Recording...");

        compositorTimerId = setInterval(() => {
          if (layoutMode === "split-arena" && previewScene && !battleActive) {
            previewTurntableYaw += 0.03;
            renderPreviewFrame();
          }
          drawCompositedFrame();
        }, Math.max(16, Math.floor(1000 / fps)));

        safetyStopTimerId = setTimeout(() => {
          if (recordingActive) {
            void recorder.stop();
          }
        }, maxDurationMs);

        activeRecorder.start(250);
        return {
          ok: true,
          mimeType: activeRecorder.mimeType || activeMimeType,
          hasAudioTrack: activeHasAudio,
        };
      } finally {
        recordingStarting = false;
      }
    },

    async stop() {
      if (recordingStarting) {
        abortStartRequested = true;
        return {
          ok: false,
          mimeType: activeMimeType,
          durationMs: 0,
          bytes: 0,
          hasAudioTrack: false,
          error: "Recorder aborted while starting",
        };
      }
      if (!recordingActive || !activeRecorder) {
        return {
          ok: false,
          mimeType: activeMimeType,
          durationMs: 0,
          bytes: 0,
          hasAudioTrack: false,
          error: recorderLastError ?? "Recorder is not active",
        };
      }

      const rec = activeRecorder;
      const mime = rec.mimeType || activeMimeType || "video/webm";
      const hasAudio = activeHasAudio;
      const elapsed = Math.max(0, Date.now() - activeStartMs);

      const finalized = await new Promise<{ blob: Blob; error?: string }>((resolve) => {
        rec.onstop = () => {
          resolve({ blob: new Blob(recordedChunks, { type: mime }) });
        };
        rec.onerror = () => {
          resolve({
            blob: new Blob(recordedChunks, { type: mime }),
            error: "MediaRecorder error during stop",
          });
        };
        try {
          if (rec.state !== "inactive") {
            rec.stop();
          } else {
            resolve({ blob: new Blob(recordedChunks, { type: mime }) });
          }
        } catch {
          resolve({ blob: new Blob(recordedChunks, { type: mime }) });
        }
      });

      recordingActive = false;
      activeRecorder = null;
      cleanupRecordingResources();

      if (finalized.error) {
        return {
          ok: false,
          mimeType: mime,
          durationMs: elapsed,
          bytes: finalized.blob.size,
          hasAudioTrack: hasAudio,
          error: finalized.error,
        };
      }

      const ab = await finalized.blob.arrayBuffer();
      const bytes = new Uint8Array(ab);
      const dataBase64 = encodeBase64Bytes(bytes);

      if (
        downloadVideoEl &&
        typeof URL !== "undefined" &&
        typeof URL.createObjectURL === "function"
      ) {
        if (activeVideoUrl && typeof URL.revokeObjectURL === "function") {
          URL.revokeObjectURL(activeVideoUrl);
        }
        activeVideoUrl = URL.createObjectURL(finalized.blob);
        downloadVideoEl.href = activeVideoUrl;
        downloadVideoEl.download = `cairn-studio-${Date.now()}.webm`;
        downloadVideoEl.hidden = false;
      }
      setStatusBadge(`Recorded ${(bytes.byteLength / 1024).toFixed(1)} KB`);

      return {
        ok: true,
        mimeType: mime,
        durationMs: elapsed,
        bytes: bytes.byteLength,
        hasAudioTrack: hasAudio,
        dataBase64,
      };
    },

    async recordTimeline(opts) {
      const durationMs = clamp(Math.round(opts?.durationMs ?? 4000), 250, 30000);
      const startRes = await recorder.start({
        fps: opts?.fps ?? 30,
        maxDurationMs: Math.min(30000, durationMs + 500),
        includeAudio: opts?.includeAudio ?? true,
      });
      if (!startRes.ok) {
        return {
          ok: false,
          mimeType: startRes.mimeType,
          durationMs: 0,
          bytes: 0,
          hasAudioTrack: false,
          error: startRes.error,
        };
      }

      if (importedGlb && !battleActive) {
        deployGlbToArena();
      } else {
        triggerSynthSfx("deploy");
      }

      await new Promise<void>((resolve) => setTimeout(resolve, durationMs));
      return await recorder.stop();
    },

    getStatus() {
      return {
        recording: recordingActive,
        mimeType: activeMimeType,
        elapsedMs: recordingActive ? Math.max(0, Date.now() - activeStartMs) : 0,
        hasAudioTrack: activeHasAudio,
      };
    },
  };

  // --- DevTools v2 Contract ---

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
          "qa_audit",
          "studio_action",
          "record_video",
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
        if (typeof patch.metalness !== "number" || !Number.isFinite(patch.metalness)) {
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
        if (typeof patch.roughness !== "number" || !Number.isFinite(patch.roughness)) {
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
        if (typeof patch.opacity !== "number" || !Number.isFinite(patch.opacity)) {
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
        if (typeof patch.intensity !== "number" || !Number.isFinite(patch.intensity)) {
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
        target.position = [patch.position[0], patch.position[1], patch.position[2]];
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
        scene.camera.position = [req.position[0], req.position[1], req.position[2]];
      }
      if (isFiniteVec3(req.lookAt)) {
        scene.camera.lookAt = [req.lookAt[0], req.lookAt[1], req.lookAt[2]];
      }
      if (typeof req.fov === "number" && Number.isFinite(req.fov)) {
        scene.camera.fov = clamp(req.fov, 10, 120);
      }
      if (typeof req.near === "number" && Number.isFinite(req.near) && req.near > 0) {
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

      const { width, height } = getViewportMetrics(canvas);
      const matrixWorld = Array.from(
        m4CameraWorld(scene.camera.position, scene.camera.lookAt),
      );
      const projectionMatrix = Array.from(
        m4Perspective(scene.camera.fov, width / height, scene.camera.near, scene.camera.far),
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
        viewport: getViewportMetrics(canvas),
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
    qaAudit() {
      return runQaAudit();
    },
    studioAction(params) {
      if (!params || typeof params !== "object") {
        return { ok: false, error: "Invalid studioAction parameters" };
      }
      switch (params.studioOp) {
        case "set_layout": {
          const next = params.layout === "split-arena" ? "split-arena" : "single";
          setArenaLayout(next);
          return { ok: true, layout: layoutMode };
        }
        case "load_scene_preset": {
          const next =
            params.preset === "urban-cyberpunk" ? "urban-cyberpunk" : "default";
          loadScenePreset(next);
          return {
            ok: true,
            preset: activePreset,
            nodeCount: scene.meshes.length,
            triangles: lastFrameTriangles,
          };
        }
        case "load_glb_base64": {
          if (typeof params.glbBase64 !== "string" || !params.glbBase64.trim()) {
            return { ok: false, error: "glbBase64 is required" };
          }
          let bytes: Uint8Array;
          try {
            bytes = decodeBase64Bytes(params.glbBase64);
          } catch (err) {
            return {
              ok: false,
              error: `Invalid base64 payload: ${err instanceof Error ? err.message : String(err)}`,
            };
          }
          return loadGlbBytesIntoStudio(bytes, params.label, params.elapsedSec);
        }
        case "deploy_battle":
          return deployGlbToArena();
        case "seek_timeline": {
          stopBattleLoop();
          const t = evaluateBattleAt(params.timeSec ?? 0);
          renderFrame();
          return { ok: true, timeSec: t };
        }
        case "set_timers": {
          if (leftTimerEl && (params.leftSec !== undefined || params.leftLabel)) {
            const label = params.leftLabel ?? "Left Scene";
            const sec =
              typeof params.leftSec === "number" && Number.isFinite(params.leftSec)
                ? Math.max(0, params.leftSec)
                : 0;
            leftTimerEl.textContent = `${label} · ${sec.toFixed(1)}s`;
            leftTimerEl.hidden = false;
          }
          if (rightTimerEl && (params.rightSec !== undefined || params.rightLabel)) {
            const label = params.rightLabel ?? "Turntable";
            const sec =
              typeof params.rightSec === "number" && Number.isFinite(params.rightSec)
                ? Math.max(0, params.rightSec)
                : previewElapsedSec;
            rightTimerEl.textContent = `${label} · ${sec.toFixed(1)}s`;
          }
          return { ok: true };
        }
        case "get_status": {
          const rightTriangles = previewScene
            ? previewScene.meshes.reduce((acc, m) => acc + m.geometry.triangles, 0)
            : 0;
          return {
            ok: true,
            layout: layoutMode,
            preset: activePreset,
            hasImportedGlb: importedGlb !== null,
            glbLabel: importedLabel,
            rigGroups: importedGlb?.rigGroups ?? [],
            battleActive,
            battleTimeSec,
            recording: recordingActive,
            leftNodes: scene.meshes.length,
            leftTriangles: lastFrameTriangles,
            rightTriangles,
          };
        }
        default:
          return { ok: false, error: `Unknown studioOp: ${String(params.studioOp)}` };
      }
    },
    recorder,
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
    const poses: Record<"iso" | "front" | "top", { position: Vec3; lookAt: Vec3 }> = {
      iso: { position: [4.6, 3.1, 5.2], lookAt: [0, 0.7, 0] },
      front: { position: [0, 1.5, 6.8], lookAt: [0, 0.7, 0] },
      top: { position: [0.01, 7.8, 0.3], lookAt: [0, 0.5, 0] },
    };
    const next = poses[preset];
    devTools.setCameraPose({ position: next.position, lookAt: next.lookAt, fov: 42 });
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
        scene.camera.pitch = clamp(scene.camera.pitch + dy * 0.008, -1.48, 1.48);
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
  document.getElementById("btn-wireframe")?.addEventListener("click", toggleWireframe);
  document
    .getElementById("btn-export-glb")
    ?.addEventListener("click", () => triggerDownload("glb"));
  document
    .getElementById("btn-export-obj")
    ?.addEventListener("click", () => triggerDownload("obj"));
  document
    .getElementById("btn-export-stl")
    ?.addEventListener("click", () => triggerDownload("stl"));

  document.getElementById("btn-split-arena")?.addEventListener("click", () => {
    setArenaLayout(layoutMode === "split-arena" ? "single" : "split-arena");
  });

  const scenePresetSelect = document.getElementById(
    "select-scene-preset",
  ) as HTMLSelectElement | null;
  scenePresetSelect?.addEventListener("change", () => {
    const val =
      scenePresetSelect.value === "urban-cyberpunk" ? "urban-cyberpunk" : "default";
    loadScenePreset(val);
  });

  const importInput = document.getElementById(
    "input-import-glb",
  ) as HTMLInputElement | null;
  document.getElementById("btn-import-glb")?.addEventListener("click", () => {
    importInput?.click();
  });
  importInput?.addEventListener("change", async () => {
    const file = importInput.files?.[0];
    if (!file) return;
    const buf = await file.arrayBuffer();
    loadGlbBytesIntoStudio(new Uint8Array(buf), file.name, 0);
    setArenaLayout("split-arena");
    importInput.value = "";
  });

  document.getElementById("btn-deploy-battle")?.addEventListener("click", () => {
    deployGlbToArena();
  });

  document.getElementById("btn-record-studio")?.addEventListener("click", () => {
    if (recordingActive) {
      void recorder.stop();
    } else {
      void recorder.start({ fps: 30, maxDurationMs: 30000, includeAudio: true });
    }
  });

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
  const win = window as unknown as {
    __cairnThreeDevTools: CairnThreeDevToolsV1;
    __CAIRN_THREE_DEVTOOLS__: CairnThreeDevToolsV1;
    __cairn3d: CairnThreeDevToolsV1;
  };
  win.__cairnThreeDevTools = studioDevTools;
  win.__CAIRN_THREE_DEVTOOLS__ = studioDevTools;
  win.__cairn3d = studioDevTools;
}
