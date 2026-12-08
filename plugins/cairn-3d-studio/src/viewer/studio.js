// Offline zero-CDN WebGL2 PBR-inspired GLB viewer + SSE live reload.

const GLB_MAGIC = 0x46546c67;
const CHUNK_JSON = 0x4e4f534a;
const CHUNK_BIN = 0x004e4942;

const canvas = document.getElementById("viewport");
const emptyBanner = document.getElementById("empty-banner");
const sseStatusEl = document.getElementById("sse-status");
const sseLabelEl = document.getElementById("sse-label");
const engineBadgeEl = document.getElementById("engine-badge");
const statNodesEl = document.getElementById("stat-nodes");
const statTrisEl = document.getElementById("stat-tris");
const statVertsEl = document.getElementById("stat-verts");
const statRevEl = document.getElementById("stat-rev");
const statAabbEl = document.getElementById("stat-aabb");
const nodeListEl = document.getElementById("node-list");

const btnWireframe = document.getElementById("btn-wireframe");
const btnGrid = document.getElementById("btn-grid");
const btnOrbit = document.getElementById("btn-orbit");
const btnReset = document.getElementById("btn-reset");
const btnReload = document.getElementById("btn-reload");

const state = {
  wireframe: false,
  showGrid: true,
  autoOrbit: false,
  hasCameraFramed: false,
  camera: {
    yaw: 0.72,
    pitch: 0.48,
    distance: 4.2,
    target: [0, 0, 0],
    defaultYaw: 0.72,
    defaultPitch: 0.48,
    defaultDistance: 4.2,
    defaultTarget: [0, 0, 0],
  },
  meshes: [],
  gridMinY: -0.6,
  sceneMeta: null,
  threeAdapterAvailable: false,
};

// --- Minimal column-major 4x4 matrix math ---

function m4Identity() {
  return new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
}

function m4Multiply(a, b) {
  const out = new Float32Array(16);
  for (let c = 0; c < 4; c++) {
    const b0 = b[c * 4],
      b1 = b[c * 4 + 1],
      b2 = b[c * 4 + 2],
      b3 = b[c * 4 + 3];
    out[c * 4] = a[0] * b0 + a[4] * b1 + a[8] * b2 + a[12] * b3;
    out[c * 4 + 1] = a[1] * b0 + a[5] * b1 + a[9] * b2 + a[13] * b3;
    out[c * 4 + 2] = a[2] * b0 + a[6] * b1 + a[10] * b2 + a[14] * b3;
    out[c * 4 + 3] = a[3] * b0 + a[7] * b1 + a[11] * b2 + a[15] * b3;
  }
  return out;
}

function m4Perspective(fovyRad, aspect, near, far) {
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

function m4LookAt(eye, target, up) {
  let zx = eye[0] - target[0],
    zy = eye[1] - target[1],
    zz = eye[2] - target[2];
  let zl = Math.hypot(zx, zy, zz) || 1;
  zx /= zl;
  zy /= zl;
  zz /= zl;

  let xx = up[1] * zz - up[2] * zy,
    xy = up[2] * zx - up[0] * zz,
    xz = up[0] * zy - up[1] * zx;
  let xl = Math.hypot(xx, xy, xz) || 1;
  xx /= xl;
  xy /= xl;
  xz /= xl;

  const yx = zy * xz - zz * xy,
    yy = zz * xx - zx * xz,
    yz = zx * xy - zy * xx;

  return new Float32Array([
    xx,
    yx,
    zx,
    0,
    xy,
    yy,
    zy,
    0,
    xz,
    yz,
    zz,
    0,
    -(xx * eye[0] + xy * eye[1] + xz * eye[2]),
    -(yx * eye[0] + yy * eye[1] + yz * eye[2]),
    -(zx * eye[0] + zy * eye[1] + zz * eye[2]),
    1,
  ]);
}

function m4Normal3(m) {
  const a00 = m[0],
    a01 = m[4],
    a02 = m[8];
  const a10 = m[1],
    a11 = m[5],
    a12 = m[9];
  const a20 = m[2],
    a21 = m[6],
    a22 = m[10];
  const c00 = a11 * a22 - a12 * a21,
    c01 = -(a10 * a22 - a12 * a20),
    c02 = a10 * a21 - a11 * a20;
  const c10 = -(a01 * a22 - a02 * a21),
    c11 = a00 * a22 - a02 * a20,
    c12 = -(a00 * a21 - a01 * a20);
  const c20 = a01 * a12 - a02 * a11,
    c21 = -(a00 * a12 - a02 * a10),
    c22 = a00 * a11 - a01 * a10;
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

function m4FromTrs(node) {
  if (Array.isArray(node.matrix) && node.matrix.length === 16) {
    return new Float32Array(node.matrix);
  }
  const t = node.translation ?? [0, 0, 0];
  const r = node.rotation ?? [0, 0, 0, 1];
  const s = node.scale ?? [1, 1, 1];
  const [x, y, z, w] = r;
  const x2 = x + x,
    y2 = y + y,
    z2 = z + z;
  const xx = x * x2,
    xy = x * y2,
    xz = x * z2;
  const yy = y * y2,
    yz = y * z2,
    zz = z * z2;
  const wx = w * x2,
    wy = w * y2,
    wz = w * z2;
  return new Float32Array([
    (1 - (yy + zz)) * s[0],
    (xy + wz) * s[0],
    (xz - wy) * s[0],
    0,
    (xy - wz) * s[1],
    (1 - (xx + zz)) * s[1],
    (yz + wx) * s[1],
    0,
    (xz + wy) * s[2],
    (yz - wx) * s[2],
    (1 - (xx + yy)) * s[2],
    0,
    t[0],
    t[1],
    t[2],
    1,
  ]);
}

// --- GLB Binary Parser ---

function readAccessor(json, binBytes, accessorIndex) {
  const acc = json.accessors[accessorIndex];
  const bv = json.bufferViews[acc.bufferView];
  const baseOffset = (bv.byteOffset ?? 0) + (acc.byteOffset ?? 0);
  const compCount =
    acc.type === "SCALAR"
      ? 1
      : acc.type === "VEC2"
        ? 2
        : acc.type === "VEC3"
          ? 3
          : 4;
  const elemSize = acc.componentType === 5123 ? 2 : 4;
  const stride = bv.byteStride ?? compCount * elemSize;
  const dv = new DataView(
    binBytes.buffer,
    binBytes.byteOffset,
    binBytes.byteLength,
  );

  if (acc.componentType === 5126) {
    const out = new Float32Array(acc.count * compCount);
    for (let i = 0; i < acc.count; i++) {
      const row = baseOffset + i * stride;
      for (let k = 0; k < compCount; k++) {
        out[i * compCount + k] = dv.getFloat32(row + k * 4, true);
      }
    }
    return out;
  }
  if (acc.componentType === 5125) {
    const out = new Uint32Array(acc.count * compCount);
    for (let i = 0; i < acc.count; i++) {
      out[i] = dv.getUint32(baseOffset + i * stride, true);
    }
    return out;
  }
  if (acc.componentType === 5123) {
    const out = new Uint32Array(acc.count * compCount);
    for (let i = 0; i < acc.count; i++) {
      out[i] = dv.getUint16(baseOffset + i * stride, true);
    }
    return out;
  }
  throw new Error(`Unsupported glTF componentType: ${acc.componentType}`);
}

function parseGlb(buffer) {
  const dv = new DataView(buffer);
  if (buffer.byteLength < 20 || dv.getUint32(0, true) !== GLB_MAGIC) {
    throw new Error("Invalid GLB magic header");
  }
  let offset = 12;
  let json = null;
  let bin = null;
  while (offset + 8 <= buffer.byteLength) {
    const chunkLen = dv.getUint32(offset, true);
    const chunkType = dv.getUint32(offset + 4, true);
    const dataOffset = offset + 8;
    if (chunkType === CHUNK_JSON) {
      const text = new TextDecoder().decode(
        new Uint8Array(buffer, dataOffset, chunkLen),
      );
      json = JSON.parse(text);
    } else if (chunkType === CHUNK_BIN) {
      bin = new Uint8Array(buffer, dataOffset, chunkLen);
    }
    offset = dataOffset + chunkLen;
  }
  if (!json || !bin) throw new Error("Missing JSON or BIN chunk in GLB");

  const scene = json.scenes?.[json.scene ?? 0];
  const rootIndices = scene?.nodes ?? [];
  const items = [];

  function visitNode(nodeIdx, parentMatrix) {
    const node = json.nodes[nodeIdx];
    const world = m4Multiply(parentMatrix, m4FromTrs(node));
    if (node.mesh !== undefined) {
      const mesh = json.meshes[node.mesh];
      for (const prim of mesh.primitives) {
        const positions = readAccessor(json, bin, prim.attributes.POSITION);
        const normals =
          prim.attributes.NORMAL !== undefined
            ? readAccessor(json, bin, prim.attributes.NORMAL)
            : new Float32Array(positions.length);
        const indices =
          prim.indices !== undefined
            ? readAccessor(json, bin, prim.indices)
            : Uint32Array.from({ length: positions.length / 3 }, (_, i) => i);
        const mat =
          prim.material !== undefined ? json.materials?.[prim.material] : null;
        const pbr = mat?.pbrMetallicRoughness ?? {};
        items.push({
          name: node.name ?? mesh.name ?? `mesh_${items.length}`,
          worldMatrix: world,
          normalMatrix: m4Normal3(world),
          positions,
          normals,
          indices,
          baseColor: pbr.baseColorFactor ?? [0.72, 0.76, 0.82, 1],
          metallic: pbr.metallicFactor ?? 0.25,
          roughness: pbr.roughnessFactor ?? 0.45,
          emissive: mat?.emissiveFactor ?? [0, 0, 0],
        });
      }
    }
    for (const child of node.children ?? []) {
      visitNode(child, world);
    }
  }

  const ident = m4Identity();
  for (const idx of rootIndices) visitNode(idx, ident);
  return items;
}

// --- WebGL2 Renderer ---

const gl = canvas.getContext("webgl2", {
  antialias: true,
  alpha: false,
  preserveDrawingBuffer: true,
});

const MESH_VS = `#version 300 es
precision highp float;
layout(location = 0) in vec3 aPosition;
layout(location = 1) in vec3 aNormal;
uniform mat4 uMVP;
uniform mat4 uModel;
uniform mat3 uNormalMat;
out vec3 vWorldPos;
out vec3 vWorldNormal;
void main() {
  vec4 wp = uModel * vec4(aPosition, 1.0);
  vWorldPos = wp.xyz;
  vWorldNormal = normalize(uNormalMat * aNormal);
  gl_Position = uMVP * vec4(aPosition, 1.0);
}`;

const MESH_FS = `#version 300 es
precision highp float;
in vec3 vWorldPos;
in vec3 vWorldNormal;
uniform vec3 uCameraPos;
uniform vec4 uBaseColor;
uniform float uMetallic;
uniform float uRoughness;
uniform vec3 uEmissive;
out vec4 outColor;

vec3 studioLight(vec3 N, vec3 V, vec3 Ldir, vec3 Lcol, vec3 albedo, float metal, float rough) {
  vec3 L = normalize(Ldir);
  vec3 H = normalize(V + L);
  float ndotl = max(dot(N, L), 0.0);
  float ndoth = max(dot(N, H), 0.0);
  float shininess = mix(180.0, 12.0, clamp(rough, 0.05, 1.0));
  float specPow = pow(ndoth, shininess) * mix(0.9, 0.12, rough);
  vec3 F0 = mix(vec3(0.04), albedo, metal);
  vec3 diff = albedo * (1.0 - metal * 0.85) * ndotl;
  vec3 spec = F0 * specPow * (1.2 + metal * 0.9);
  return (diff + spec) * Lcol;
}

void main() {
  vec3 N = normalize(vWorldNormal);
  if (!gl_FrontFacing) N = -N;
  vec3 V = normalize(uCameraPos - vWorldPos);
  vec3 albedo = uBaseColor.rgb;

  float hemi = 0.5 + 0.5 * N.y;
  vec3 ambient = mix(vec3(0.08, 0.11, 0.16), vec3(0.26, 0.32, 0.42), hemi) * albedo * (1.0 - uMetallic * 0.35);

  vec3 color = ambient;
  color += studioLight(N, V, vec3(4.5, 6.5, 5.2), vec3(1.18, 1.15, 1.08), albedo, uMetallic, uRoughness);
  color += studioLight(N, V, vec3(-5.0, 2.5, -3.5), vec3(0.52, 0.65, 0.85), albedo, uMetallic, uRoughness);
  color += studioLight(N, V, vec3(0.5, 4.0, -6.5), vec3(0.32, 0.72, 0.52), albedo, uMetallic, uRoughness);

  float fresnel = pow(1.0 - max(dot(N, V), 0.0), 3.0);
  color += mix(vec3(0.08, 0.12, 0.18), albedo, uMetallic) * fresnel * 0.25 + uEmissive;

  color = color / (color + vec3(0.85));
  color = pow(max(color, 0.0), vec3(1.0 / 2.2));
  outColor = vec4(color, uBaseColor.a);
}`;

const LINE_VS = `#version 300 es
precision highp float;
layout(location = 0) in vec3 aPosition;
layout(location = 1) in vec3 aColor;
uniform mat4 uVP;
out vec3 vColor;
void main() {
  vColor = aColor;
  gl_Position = uVP * vec4(aPosition, 1.0);
}`;

const LINE_FS = `#version 300 es
precision highp float;
in vec3 vColor;
out vec4 outColor;
void main() {
  outColor = vec4(vColor, 1.0);
}`;

function compileShader(type, src) {
  const s = gl.createShader(type);
  gl.shaderSource(s, src);
  gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
    throw new Error(gl.getShaderInfoLog(s) || "Shader compile error");
  }
  return s;
}

function linkProgram(vsSrc, fsSrc) {
  const prog = gl.createProgram();
  gl.attachShader(prog, compileShader(gl.VERTEX_SHADER, vsSrc));
  gl.attachShader(prog, compileShader(gl.FRAGMENT_SHADER, fsSrc));
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    throw new Error(gl.getProgramInfoLog(prog) || "Program link error");
  }
  return prog;
}

let meshProg = null;
let lineProg = null;
let meshUniforms = {};
let lineUniforms = {};
let gridResources = null;
let gpuMeshes = [];

if (gl) {
  meshProg = linkProgram(MESH_VS, MESH_FS);
  lineProg = linkProgram(LINE_VS, LINE_FS);
  meshUniforms = {
    uMVP: gl.getUniformLocation(meshProg, "uMVP"),
    uModel: gl.getUniformLocation(meshProg, "uModel"),
    uNormalMat: gl.getUniformLocation(meshProg, "uNormalMat"),
    uCameraPos: gl.getUniformLocation(meshProg, "uCameraPos"),
    uBaseColor: gl.getUniformLocation(meshProg, "uBaseColor"),
    uMetallic: gl.getUniformLocation(meshProg, "uMetallic"),
    uRoughness: gl.getUniformLocation(meshProg, "uRoughness"),
    uEmissive: gl.getUniformLocation(meshProg, "uEmissive"),
  };
  lineUniforms = {
    uVP: gl.getUniformLocation(lineProg, "uVP"),
  };
}

function buildGridBuffers(yPlane) {
  if (!gl) return;
  if (gridResources) {
    gl.deleteVertexArray(gridResources.vao);
    gl.deleteBuffer(gridResources.vbo);
  }
  const verts = [];
  const half = 4;
  const step = 0.5;
  for (let i = -half; i <= half; i += step) {
    const isCenter = Math.abs(i) < 1e-4;
    const c = isCenter ? [0.28, 0.36, 0.48] : [0.16, 0.22, 0.33];
    verts.push(-half, yPlane, i, ...c, half, yPlane, i, ...c);
    verts.push(i, yPlane, -half, ...c, i, yPlane, half, ...c);
  }
  // RGB origin axes slightly above grid
  const ay = yPlane + 0.002;
  verts.push(0, ay, 0, 0.94, 0.27, 0.27, 1.1, ay, 0, 0.94, 0.27, 0.27);
  verts.push(0, ay, 0, 0.13, 0.77, 0.37, 0, ay + 1.1, 0, 0.13, 0.77, 0.37);
  verts.push(0, ay, 0, 0.23, 0.51, 0.96, 0, ay, 1.1, 0.23, 0.51, 0.96);

  const data = new Float32Array(verts);
  const vao = gl.createVertexArray();
  const vbo = gl.createBuffer();
  gl.bindVertexArray(vao);
  gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
  gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 24, 0);
  gl.enableVertexAttribArray(1);
  gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 24, 12);
  gl.bindVertexArray(null);
  gridResources = { vao, vbo, count: data.length / 6 };
}

function uploadGpuMeshes(items) {
  if (!gl) return;
  for (const m of gpuMeshes) {
    gl.deleteVertexArray(m.vao);
    gl.deleteBuffer(m.posBuf);
    gl.deleteBuffer(m.normBuf);
    gl.deleteBuffer(m.idxBuf);
    gl.deleteVertexArray(m.wireVao);
    gl.deleteBuffer(m.wirePosBuf);
  }
  gpuMeshes = items.map((item) => {
    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);

    const posBuf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, posBuf);
    gl.bufferData(gl.ARRAY_BUFFER, item.positions, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);

    const normBuf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, normBuf);
    gl.bufferData(gl.ARRAY_BUFFER, item.normals, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 0, 0);

    const idxBuf = gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, idxBuf);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, item.indices, gl.STATIC_DRAW);
    gl.bindVertexArray(null);

    // Wireframe line buffer (position + emerald/slate tint)
    const wireVerts = new Float32Array(item.indices.length * 2 * 6);
    let wi = 0;
    for (let i = 0; i + 2 < item.indices.length; i += 3) {
      const ids = [item.indices[i], item.indices[i + 1], item.indices[i + 2]];
      const pairs = [
        [ids[0], ids[1]],
        [ids[1], ids[2]],
        [ids[2], ids[0]],
      ];
      for (const [a, b] of pairs) {
        wireVerts[wi++] = item.positions[a * 3];
        wireVerts[wi++] = item.positions[a * 3 + 1];
        wireVerts[wi++] = item.positions[a * 3 + 2];
        wireVerts[wi++] = 0.13;
        wireVerts[wi++] = 0.77;
        wireVerts[wi++] = 0.37;
        wireVerts[wi++] = item.positions[b * 3];
        wireVerts[wi++] = item.positions[b * 3 + 1];
        wireVerts[wi++] = item.positions[b * 3 + 2];
        wireVerts[wi++] = 0.13;
        wireVerts[wi++] = 0.77;
        wireVerts[wi++] = 0.37;
      }
    }
    const wireVao = gl.createVertexArray();
    const wirePosBuf = gl.createBuffer();
    gl.bindVertexArray(wireVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, wirePosBuf);
    gl.bufferData(gl.ARRAY_BUFFER, wireVerts, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 24, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 24, 12);
    gl.bindVertexArray(null);

    return {
      ...item,
      vao,
      posBuf,
      normBuf,
      idxBuf,
      wireVao,
      wirePosBuf,
      wireCount: item.indices.length * 2,
    };
  });
}

const perfStats = {
  drawCount: 0,
  demandDriven: true,
};
window.__cairnStudioPerf = perfStats;

let dirty = false;
let rafId = 0;

function renderFrame() {
  if (!gl) return;
  perfStats.drawCount += 1;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const w = Math.max(1, Math.floor(canvas.clientWidth * dpr));
  const h = Math.max(1, Math.floor(canvas.clientHeight * dpr));
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }

  gl.viewport(0, 0, w, h);
  gl.clearColor(0.059, 0.09, 0.165, 1.0); // #0F172A
  gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
  gl.enable(gl.DEPTH_TEST);

  const cam = state.camera;
  const cp = Math.cos(cam.pitch);
  const eye = [
    cam.target[0] + cam.distance * cp * Math.sin(cam.yaw),
    cam.target[1] + cam.distance * Math.sin(cam.pitch),
    cam.target[2] + cam.distance * cp * Math.cos(cam.yaw),
  ];

  const proj = m4Perspective((42 * Math.PI) / 180, w / h, 0.02, 200);
  const view = m4LookAt(eye, cam.target, [0, 1, 0]);
  const vp = m4Multiply(proj, view);

  if (state.showGrid && gridResources) {
    gl.useProgram(lineProg);
    gl.uniformMatrix4fv(lineUniforms.uVP, false, vp);
    gl.bindVertexArray(gridResources.vao);
    gl.drawArrays(gl.LINES, 0, gridResources.count);
  }

  gl.useProgram(meshProg);
  gl.uniform3fv(meshUniforms.uCameraPos, eye);
  gl.enable(gl.POLYGON_OFFSET_FILL);
  gl.polygonOffset(1.0, 1.0);

  for (const m of gpuMeshes) {
    const mvp = m4Multiply(vp, m.worldMatrix);
    gl.uniformMatrix4fv(meshUniforms.uMVP, false, mvp);
    gl.uniformMatrix4fv(meshUniforms.uModel, false, m.worldMatrix);
    gl.uniformMatrix3fv(meshUniforms.uNormalMat, false, m.normalMatrix);
    gl.uniform4fv(meshUniforms.uBaseColor, m.baseColor);
    gl.uniform1f(meshUniforms.uMetallic, m.metallic);
    gl.uniform1f(meshUniforms.uRoughness, m.roughness);
    gl.uniform3fv(meshUniforms.uEmissive, m.emissive);
    gl.bindVertexArray(m.vao);
    gl.drawElements(gl.TRIANGLES, m.indices.length, gl.UNSIGNED_INT, 0);
  }
  gl.disable(gl.POLYGON_OFFSET_FILL);

  if (state.wireframe && gpuMeshes.length > 0) {
    gl.useProgram(lineProg);
    for (const m of gpuMeshes) {
      const mvp = m4Multiply(vp, m.worldMatrix);
      gl.uniformMatrix4fv(lineUniforms.uVP, false, mvp);
      gl.bindVertexArray(m.wireVao);
      gl.drawArrays(gl.LINES, 0, m.wireCount);
    }
  }
  gl.bindVertexArray(null);
}

// --- HUD & Scene Loading ---

function rgbaToCss(c) {
  const r = Math.round((c[0] ?? 0.7) * 255);
  const g = Math.round((c[1] ?? 0.7) * 255);
  const b = Math.round((c[2] ?? 0.7) * 255);
  return `rgb(${r}, ${g}, ${b})`;
}

function updateInspector(meta) {
  state.sceneMeta = meta;
  engineBadgeEl.textContent = meta.engine ?? "builtin-csg";
  statNodesEl.textContent = String(meta.nodeCount ?? 0);
  statTrisEl.textContent = String(meta.totalTriangles ?? 0);
  statVertsEl.textContent = String(meta.totalVertices ?? 0);
  statRevEl.textContent = String(meta.revision ?? 1);
  sseLabelEl.textContent = `Live · rev ${meta.revision ?? 1}`;
  const sz = meta.size ?? [0, 0, 0];
  statAabbEl.textContent = `${sz[0].toFixed(2)} × ${sz[1].toFixed(2)} × ${sz[2].toFixed(2)}`;

  emptyBanner.hidden = (meta.nodeCount ?? 0) > 0;
  nodeListEl.textContent = "";

  for (const node of meta.nodes ?? []) {
    const li = document.createElement("li");
    li.className = "node-item";

    const header = document.createElement("div");
    header.className = "node-header";

    const swatch = document.createElement("span");
    swatch.className = "node-swatch";
    swatch.style.backgroundColor = rgbaToCss(
      node.material?.baseColorFactor ?? [0.7, 0.7, 0.7],
    );

    const nameSpan = document.createElement("span");
    nameSpan.className = "node-name";
    nameSpan.textContent = node.id;

    const kindSpan = document.createElement("span");
    kindSpan.className = "node-kind";
    kindSpan.textContent = node.kind;

    header.append(swatch, nameSpan, kindSpan);

    const metaRow = document.createElement("div");
    metaRow.className = "node-meta";

    const triText = document.createElement("span");
    triText.textContent = `${node.triangleCount} tris`;

    const pbrText = document.createElement("span");
    const m = Number(node.material?.metallicFactor ?? 0).toFixed(2);
    const r = Number(node.material?.roughnessFactor ?? 0.5).toFixed(2);
    pbrText.textContent = `M:${m} R:${r}`;

    metaRow.append(triText, pbrText);
    li.append(header, metaRow);
    nodeListEl.append(li);
  }
}

function frameCameraFromMeta(meta) {
  const aabb = meta.aabb ?? { min: [-1, -1, -1], max: [1, 1, 1] };
  const cx = 0.5 * (aabb.min[0] + aabb.max[0]);
  const cy = 0.5 * (aabb.min[1] + aabb.max[1]);
  const cz = 0.5 * (aabb.min[2] + aabb.max[2]);
  const dx = aabb.max[0] - aabb.min[0];
  const dy = aabb.max[1] - aabb.min[1];
  const dz = aabb.max[2] - aabb.min[2];
  const radius = Math.max(0.5, 0.5 * Math.hypot(dx, dy, dz));
  const dist = Math.max(1.8, radius * 2.55);

  state.gridMinY = Number.isFinite(aabb.min[1]) ? aabb.min[1] - 0.08 : -0.6;
  buildGridBuffers(state.gridMinY);

  state.camera.defaultTarget = [cx, cy, cz];
  state.camera.defaultDistance = dist;
  if (!state.hasCameraFramed) {
    state.camera.target = [cx, cy, cz];
    state.camera.distance = dist;
    state.hasCameraFramed = true;
  }
}

async function loadScene() {
  const metaResp = await fetch("/scene.json", { cache: "no-store" });
  const meta = await metaResp.json();
  state.threeAdapterAvailable = Boolean(meta.threeAdapterAvailable);
  updateInspector(meta);

  if (state.threeAdapterAvailable) {
    window.__CAIRN_3D_STUDIO_THREE__ = {
      available: true,
      modulePath: "/vendor/three.module.js",
      load: () => import("/vendor/three.module.js"),
    };
  }

  let meshItems = [];
  if ((meta.nodeCount ?? 0) > 0) {
    const glbResp = await fetch("/scene.glb", { cache: "no-store" });
    if (glbResp.status === 200) {
      const buf = await glbResp.arrayBuffer();
      meshItems = parseGlb(buf);
    }
  }
  state.meshes = meshItems;
  frameCameraFromMeta(meta);
  uploadGpuMeshes(meshItems);
  dirty = false;
  renderFrame();

  window.__CAIRN_3D_STUDIO__ = {
    ready: true,
    meshCount: meshItems.length,
    triangleCount: meta.totalTriangles ?? 0,
    revision: meta.revision ?? 1,
    engine: meta.engine ?? "builtin-csg",
    aabb: meta.aabb,
    hasWebGL2: Boolean(gl),
    threeAdapterAvailable: state.threeAdapterAvailable,
  };
}

// --- Input & Camera Controls ---

let dragging = false;
let panning = false;
let lastX = 0;
let lastY = 0;

canvas.addEventListener("pointerdown", (e) => {
  dragging = true;
  panning = e.shiftKey || e.button === 2;
  lastX = e.clientX;
  lastY = e.clientY;
  canvas.setPointerCapture(e.pointerId);
});

canvas.addEventListener("pointermove", (e) => {
  if (!dragging) return;
  const dx = e.clientX - lastX;
  const dy = e.clientY - lastY;
  lastX = e.clientX;
  lastY = e.clientY;
  if (panning) {
    const scale = state.camera.distance * 0.0022;
    const cy = Math.cos(state.camera.yaw);
    const sy = Math.sin(state.camera.yaw);
    state.camera.target[0] -= dx * scale * cy;
    state.camera.target[2] += dx * scale * sy;
    state.camera.target[1] += dy * scale;
  } else {
    state.camera.yaw -= dx * 0.008;
    state.camera.pitch = Math.max(
      -1.45,
      Math.min(1.45, state.camera.pitch + dy * 0.008),
    );
  }
  markDirty();
});

canvas.addEventListener("pointerup", (e) => {
  dragging = false;
  panning = false;
  if (canvas.hasPointerCapture(e.pointerId))
    canvas.releasePointerCapture(e.pointerId);
});

canvas.addEventListener("contextmenu", (e) => e.preventDefault());

canvas.addEventListener(
  "wheel",
  (e) => {
    e.preventDefault();
    const factor = Math.exp(e.deltaY * 0.0012);
    state.camera.distance = Math.max(
      0.4,
      Math.min(60, state.camera.distance * factor),
    );
    markDirty();
  },
  { passive: false },
);

function scheduleFrame() {
  if (rafId) return;
  rafId = requestAnimationFrame(frameTick);
}

function markDirty() {
  dirty = true;
  scheduleFrame();
}

function frameTick() {
  rafId = 0;
  if (!dirty && !state.autoOrbit) return;
  if (state.autoOrbit) {
    state.camera.yaw += 0.008;
  }
  dirty = false;
  renderFrame();
  if (state.autoOrbit || dirty) {
    scheduleFrame();
  }
}

function toggleWireframe() {
  state.wireframe = !state.wireframe;
  btnWireframe.classList.toggle("is-active", state.wireframe);
  btnWireframe.setAttribute("aria-pressed", String(state.wireframe));
  markDirty();
}

function toggleGrid() {
  state.showGrid = !state.showGrid;
  btnGrid.classList.toggle("is-active", state.showGrid);
  btnGrid.setAttribute("aria-pressed", String(state.showGrid));
  markDirty();
}

function resetCamera() {
  state.camera.yaw = state.camera.defaultYaw;
  state.camera.pitch = state.camera.defaultPitch;
  state.camera.distance = state.camera.defaultDistance;
  state.camera.target = [...state.camera.defaultTarget];
  markDirty();
}

function toggleOrbit() {
  state.autoOrbit = !state.autoOrbit;
  btnOrbit.classList.toggle("is-active", state.autoOrbit);
  btnOrbit.setAttribute("aria-pressed", String(state.autoOrbit));
  if (state.autoOrbit) {
    scheduleFrame();
  }
}

btnWireframe.addEventListener("click", toggleWireframe);
btnGrid.addEventListener("click", toggleGrid);
btnOrbit.addEventListener("click", toggleOrbit);
btnReset.addEventListener("click", resetCamera);
btnReload.addEventListener("click", () => {
  loadScene().catch((err) => console.error(err));
});

window.addEventListener("keydown", (e) => {
  if (e.target && ["INPUT", "TEXTAREA"].includes(e.target.tagName)) return;
  const k = e.key.toLowerCase();
  if (k === "w") toggleWireframe();
  else if (k === "g") toggleGrid();
  else if (k === "r") resetCamera();
});

window.addEventListener("resize", markDirty);

// --- SSE Live Reload ---

const evtSource = new EventSource("/events");
evtSource.addEventListener("open", () => {
  sseStatusEl.classList.remove("is-disconnected");
});
evtSource.addEventListener("error", () => {
  sseStatusEl.classList.add("is-disconnected");
});
evtSource.addEventListener("revision", (ev) => {
  try {
    const payload = JSON.parse(ev.data);
    if (!state.sceneMeta || payload.revision !== state.sceneMeta.revision) {
      loadScene().catch((err) => console.error(err));
    }
  } catch {
    loadScene().catch((err) => console.error(err));
  }
});

loadScene().catch((err) => {
  console.error("Failed to initialize Cairn 3D Studio:", err);
});
