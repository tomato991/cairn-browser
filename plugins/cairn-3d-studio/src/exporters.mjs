// Spec-compliant binary glTF 2.0 (.glb), binary STL (.stl), and Wavefront OBJ (.obj) exporters.

import { mat4Identity } from "./math.mjs";
import { normalizeMaterial } from "./primitives.mjs";
import { tessellateMesh } from "./csg.mjs";
import { StudioScene } from "./scene.mjs";

const GLB_MAGIC = 0x46546c67; // "glTF"
const GLB_VERSION = 2;
const CHUNK_JSON = 0x4e4f534a; // "JSON"
const CHUNK_BIN = 0x004e4942; // "BIN\0"

const TARGET_ARRAY_BUFFER = 34962;
const TARGET_ELEMENT_ARRAY_BUFFER = 34963;
const COMPONENT_UNSIGNED_INT = 5125;
const COMPONENT_FLOAT = 5126;

function normalizeLocalNodes(sceneOrMesh) {
  if (sceneOrMesh && typeof sceneOrMesh.toLocalNodes === "function") {
    return sceneOrMesh.toLocalNodes();
  }
  if (sceneOrMesh && Array.isArray(sceneOrMesh.polygons)) {
    const material = normalizeMaterial(sceneOrMesh.material);
    return [
      {
        id: sceneOrMesh.name ?? "mesh_0",
        material,
        mesh: sceneOrMesh,
        matrix: mat4Identity(),
        isIdentity: true,
        triangles: tessellateMesh(sceneOrMesh),
      },
    ];
  }
  throw new TypeError("Expected StudioScene or mesh with polygons");
}

function normalizeWorldMeshes(sceneOrMesh) {
  if (sceneOrMesh && typeof sceneOrMesh.toWorldMeshes === "function") {
    return sceneOrMesh.toWorldMeshes();
  }
  if (sceneOrMesh && Array.isArray(sceneOrMesh.polygons)) {
    const material = normalizeMaterial(sceneOrMesh.material);
    return [
      {
        id: sceneOrMesh.name ?? "mesh_0",
        material,
        mesh: sceneOrMesh,
        triangles: tessellateMesh(sceneOrMesh),
      },
    ];
  }
  throw new TypeError("Expected StudioScene or mesh with polygons");
}

function pad4(length) {
  return (length + 3) & ~3;
}

/**
 * Export a StudioScene or single mesh as a spec-compliant glTF 2.0 binary (.glb) Buffer.
 */
export function exportGlb(sceneOrMesh) {
  const isScene = sceneOrMesh instanceof StudioScene;
  if (
    isScene &&
    sceneOrMesh._cache.revision === sceneOrMesh.revision &&
    sceneOrMesh._cache.glb
  ) {
    return sceneOrMesh._cache.glb;
  }

  const rawNodes = normalizeLocalNodes(sceneOrMesh);
  const nodesInput = [];
  let totalBinBytes = 0;
  for (let i = 0; i < rawNodes.length; i++) {
    const n = rawNodes[i];
    if (n.triangles.length > 0) {
      nodesInput.push(n);
      totalBinBytes += n.triangles.length * 84; // 3 verts * (12B pos + 12B norm + 4B idx)
    }
  }
  if (nodesInput.length === 0) {
    throw new RangeError("Cannot export empty scene to GLB");
  }

  // Use a fresh ArrayBuffer so byteOffset is 0 (guaranteed 4-byte aligned for TypedArray views).
  const binAb = new ArrayBuffer(totalBinBytes);
  const binBuf = Buffer.from(binAb);
  let binByteOffset = 0;

  const bufferViews = new Array(nodesInput.length * 3);
  const accessors = new Array(nodesInput.length * 3);
  const materials = new Array(nodesInput.length);
  const meshes = new Array(nodesInput.length);
  const nodes = new Array(nodesInput.length);
  const sceneNodes = new Array(nodesInput.length);

  for (let idx = 0; idx < nodesInput.length; idx++) {
    const entry = nodesInput[idx];
    const tris = entry.triangles;
    const triCount = tris.length;
    const vertCount = triCount * 3;
    const vecBytes = vertCount * 12;
    const idxBytesLen = vertCount * 4;

    const posOffset = binByteOffset;
    const normOffset = posOffset + vecBytes;
    const idxOffset = normOffset + vecBytes;
    binByteOffset = idxOffset + idxBytesLen;

    const positions = new Float32Array(binAb, posOffset, vertCount * 3);
    const normals = new Float32Array(binAb, normOffset, vertCount * 3);
    const indices = new Uint32Array(binAb, idxOffset, vertCount);

    let minX = Infinity;
    let minY = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let maxZ = -Infinity;

    let fOff = 0;
    let vIdx = 0;
    for (let t = 0; t < triCount; t++) {
      const tri = tris[t];
      const n = tri.normal;
      const nx = n[0];
      const ny = n[1];
      const nz = n[2];
      const verts = tri.vertices;

      for (let k = 0; k < 3; k++) {
        const p = verts[k];
        positions[fOff] = p[0];
        positions[fOff + 1] = p[1];
        positions[fOff + 2] = p[2];
        // Read back rounded Float32 coordinates so accessor bounds match BIN bytes exactly.
        const x = positions[fOff];
        const y = positions[fOff + 1];
        const z = positions[fOff + 2];
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (z < minZ) minZ = z;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
        if (z > maxZ) maxZ = z;

        normals[fOff] = nx;
        normals[fOff + 1] = ny;
        normals[fOff + 2] = nz;
        indices[vIdx] = vIdx;
        fOff += 3;
        vIdx++;
      }
    }

    const baseView = idx * 3;
    bufferViews[baseView] = {
      buffer: 0,
      byteOffset: posOffset,
      byteLength: vecBytes,
      target: TARGET_ARRAY_BUFFER,
    };
    bufferViews[baseView + 1] = {
      buffer: 0,
      byteOffset: normOffset,
      byteLength: vecBytes,
      target: TARGET_ARRAY_BUFFER,
    };
    bufferViews[baseView + 2] = {
      buffer: 0,
      byteOffset: idxOffset,
      byteLength: idxBytesLen,
      target: TARGET_ELEMENT_ARRAY_BUFFER,
    };

    accessors[baseView] = {
      bufferView: baseView,
      componentType: COMPONENT_FLOAT,
      count: vertCount,
      type: "VEC3",
      min: [minX, minY, minZ],
      max: [maxX, maxY, maxZ],
    };
    accessors[baseView + 1] = {
      bufferView: baseView + 1,
      componentType: COMPONENT_FLOAT,
      count: vertCount,
      type: "VEC3",
    };
    accessors[baseView + 2] = {
      bufferView: baseView + 2,
      componentType: COMPONENT_UNSIGNED_INT,
      count: vertCount,
      type: "SCALAR",
    };

    const mat = normalizeMaterial(entry.material);
    const gltfMat = {
      name: mat.name,
      pbrMetallicRoughness: {
        baseColorFactor: mat.baseColorFactor,
        metallicFactor: mat.metallicFactor,
        roughnessFactor: mat.roughnessFactor,
      },
    };
    if (
      mat.emissiveFactor[0] > 0 ||
      mat.emissiveFactor[1] > 0 ||
      mat.emissiveFactor[2] > 0
    ) {
      gltfMat.emissiveFactor = mat.emissiveFactor;
    }
    materials[idx] = gltfMat;

    meshes[idx] = {
      name: entry.id,
      primitives: [
        {
          attributes: {
            POSITION: baseView,
            NORMAL: baseView + 1,
          },
          indices: baseView + 2,
          material: idx,
        },
      ],
    };

    const gltfNode = {
      name: entry.id,
      mesh: idx,
    };
    if (!entry.isIdentity) {
      gltfNode.matrix = Array.from(entry.matrix);
    }
    nodes[idx] = gltfNode;
    sceneNodes[idx] = idx;
  }

  const gltfJson = {
    asset: {
      version: "2.0",
      generator: "cairn-3d-studio/0.1.0",
    },
    scene: 0,
    scenes: [{ name: "StudioScene", nodes: sceneNodes }],
    nodes,
    meshes,
    materials,
    accessors,
    bufferViews,
    buffers: [{ byteLength: binByteOffset }],
  };

  const jsonRaw = Buffer.from(JSON.stringify(gltfJson), "utf8");
  const jsonPaddedLen = pad4(jsonRaw.byteLength);
  const binPaddedLen = pad4(binByteOffset);
  const totalLen = 12 + 8 + jsonPaddedLen + 8 + binPaddedLen;

  const out = Buffer.allocUnsafe(totalLen);
  let offset = 0;

  out.writeUInt32LE(GLB_MAGIC, offset);
  offset += 4;
  out.writeUInt32LE(GLB_VERSION, offset);
  offset += 4;
  out.writeUInt32LE(totalLen, offset);
  offset += 4;

  out.writeUInt32LE(jsonPaddedLen, offset);
  offset += 4;
  out.writeUInt32LE(CHUNK_JSON, offset);
  offset += 4;
  jsonRaw.copy(out, offset);
  if (jsonPaddedLen > jsonRaw.byteLength) {
    out.fill(0x20, offset + jsonRaw.byteLength, offset + jsonPaddedLen);
  }
  offset += jsonPaddedLen;

  out.writeUInt32LE(binPaddedLen, offset);
  offset += 4;
  out.writeUInt32LE(CHUNK_BIN, offset);
  offset += 4;
  binBuf.copy(out, offset);
  if (binPaddedLen > binByteOffset) {
    out.fill(0, offset + binByteOffset, offset + binPaddedLen);
  }

  if (isScene) {
    sceneOrMesh._cache.glb = out;
  }
  return out;
}

/**
 * Export a StudioScene or single mesh as a binary STL Buffer (`84 + 50 * triCount` bytes).
 */
export function exportStl(sceneOrMesh) {
  const isScene = sceneOrMesh instanceof StudioScene;
  if (
    isScene &&
    sceneOrMesh._cache.revision === sceneOrMesh.revision &&
    sceneOrMesh._cache.stl
  ) {
    return sceneOrMesh._cache.stl;
  }

  const meshes = normalizeWorldMeshes(sceneOrMesh);
  let totalTris = 0;
  for (let i = 0; i < meshes.length; i++) {
    totalTris += meshes[i].triangles.length;
  }
  if (totalTris === 0) {
    throw new RangeError("Cannot export empty scene to STL");
  }

  const out = Buffer.allocUnsafe(84 + 50 * totalTris);
  out.fill(0, 0, 80);
  out.write("cairn-3d-studio binary STL", 0, "ascii");
  const dv = new DataView(out.buffer, out.byteOffset, out.byteLength);
  dv.setUint32(80, totalTris, true);

  let offset = 84;
  for (let m = 0; m < meshes.length; m++) {
    const tris = meshes[m].triangles;
    for (let t = 0; t < tris.length; t++) {
      const tri = tris[t];
      const n = tri.normal;
      const v0 = tri.vertices[0];
      const v1 = tri.vertices[1];
      const v2 = tri.vertices[2];
      dv.setFloat32(offset, n[0], true);
      dv.setFloat32(offset + 4, n[1], true);
      dv.setFloat32(offset + 8, n[2], true);
      dv.setFloat32(offset + 12, v0[0], true);
      dv.setFloat32(offset + 16, v0[1], true);
      dv.setFloat32(offset + 20, v0[2], true);
      dv.setFloat32(offset + 24, v1[0], true);
      dv.setFloat32(offset + 28, v1[1], true);
      dv.setFloat32(offset + 32, v1[2], true);
      dv.setFloat32(offset + 36, v2[0], true);
      dv.setFloat32(offset + 40, v2[1], true);
      dv.setFloat32(offset + 44, v2[2], true);
      dv.setUint16(offset + 48, 0, true);
      offset += 50;
    }
  }

  if (isScene) {
    sceneOrMesh._cache.stl = out;
  }
  return out;
}

function fmtCoord(n) {
  const r = Math.round(n * 1e6) / 1e6;
  return r === 0 ? "0" : String(r);
}

/**
 * Export a StudioScene or single mesh as a Wavefront OBJ UTF-8 string.
 */
export function exportObj(sceneOrMesh) {
  const isScene = sceneOrMesh instanceof StudioScene;
  if (
    isScene &&
    sceneOrMesh._cache.revision === sceneOrMesh.revision &&
    sceneOrMesh._cache.obj !== null
  ) {
    return sceneOrMesh._cache.obj;
  }

  const meshes = normalizeWorldMeshes(sceneOrMesh);
  let hasTris = false;
  for (let i = 0; i < meshes.length; i++) {
    if (meshes[i].triangles.length > 0) {
      hasTris = true;
      break;
    }
  }
  if (!hasTris) {
    throw new RangeError("Cannot export empty scene to OBJ");
  }

  const chunks = ["# Exported by cairn-3d-studio/0.1.0\n"];
  let chunk = "";
  let trisInChunk = 0;
  let vertexIndexBase = 1;
  let normalIndexBase = 1;

  for (let m = 0; m < meshes.length; m++) {
    const entry = meshes[m];
    const tris = entry.triangles;
    if (tris.length === 0) continue;
    const safeName = String(entry.id ?? "mesh").replace(
      /[^a-zA-Z0-9_-]+/g,
      "_",
    );
    chunk += `o ${safeName}\n`;
    for (let t = 0; t < tris.length; t++) {
      const tri = tris[t];
      const n = tri.normal;
      const v0 = tri.vertices[0];
      const v1 = tri.vertices[1];
      const v2 = tri.vertices[2];
      const vi0 = vertexIndexBase;
      const vn = normalIndexBase;
      chunk +=
        `v ${fmtCoord(v0[0])} ${fmtCoord(v0[1])} ${fmtCoord(v0[2])}\n` +
        `v ${fmtCoord(v1[0])} ${fmtCoord(v1[1])} ${fmtCoord(v1[2])}\n` +
        `v ${fmtCoord(v2[0])} ${fmtCoord(v2[1])} ${fmtCoord(v2[2])}\n` +
        `vn ${fmtCoord(n[0])} ${fmtCoord(n[1])} ${fmtCoord(n[2])}\n` +
        `f ${vi0}//${vn} ${vi0 + 1}//${vn} ${vi0 + 2}//${vn}\n`;
      vertexIndexBase += 3;
      normalIndexBase += 1;
      if (++trisInChunk >= 64) {
        chunks.push(chunk);
        chunk = "";
        trisInChunk = 0;
      }
    }
  }
  if (chunk.length > 0) chunks.push(chunk);

  const out = chunks.join("");
  if (isScene) {
    sceneOrMesh._cache.obj = out;
  }
  return out;
}
