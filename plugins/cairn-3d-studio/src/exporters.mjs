// Spec-compliant binary glTF 2.0 (.glb), binary STL (.stl), and Wavefront OBJ (.obj) exporters.

import { mat4Identity } from "./math.mjs";
import { normalizeMaterial } from "./primitives.mjs";
import { tessellateMesh } from "./csg.mjs";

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
  const nodesInput = normalizeLocalNodes(sceneOrMesh).filter(
    (n) => n.triangles.length > 0,
  );
  if (nodesInput.length === 0) {
    throw new RangeError("Cannot export empty scene to GLB");
  }

  const binChunks = [];
  let binByteOffset = 0;

  const bufferViews = [];
  const accessors = [];
  const materials = [];
  const meshes = [];
  const nodes = [];
  const sceneNodes = [];

  for (let idx = 0; idx < nodesInput.length; idx++) {
    const entry = nodesInput[idx];
    const tris = entry.triangles;
    const vertCount = tris.length * 3;
    const positions = new Float32Array(vertCount * 3);
    const normals = new Float32Array(vertCount * 3);
    const indices = new Uint32Array(vertCount);

    let minX = Infinity,
      minY = Infinity,
      minZ = Infinity;
    let maxX = -Infinity,
      maxY = -Infinity,
      maxZ = -Infinity;

    for (let t = 0; t < tris.length; t++) {
      const tri = tris[t];
      const n = tri.normal;
      for (let k = 0; k < 3; k++) {
        const vi = t * 3 + k;
        const p = tri.vertices[k];
        positions[vi * 3] = p[0];
        positions[vi * 3 + 1] = p[1];
        positions[vi * 3 + 2] = p[2];
        normals[vi * 3] = n[0];
        normals[vi * 3 + 1] = n[1];
        normals[vi * 3 + 2] = n[2];
        indices[vi] = vi;
      }
    }

    // Compute exact min/max from Float32 values to satisfy glTF 2.0 validator strictly.
    for (let v = 0; v < vertCount; v++) {
      const x = positions[v * 3];
      const y = positions[v * 3 + 1];
      const z = positions[v * 3 + 2];
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (z < minZ) minZ = z;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
      if (z > maxZ) maxZ = z;
    }

    const posBytes = Buffer.from(
      positions.buffer,
      positions.byteOffset,
      positions.byteLength,
    );
    const normBytes = Buffer.from(
      normals.buffer,
      normals.byteOffset,
      normals.byteLength,
    );
    const idxBytes = Buffer.from(
      indices.buffer,
      indices.byteOffset,
      indices.byteLength,
    );

    const posViewIdx = bufferViews.length;
    bufferViews.push({
      buffer: 0,
      byteOffset: binByteOffset,
      byteLength: posBytes.byteLength,
      target: TARGET_ARRAY_BUFFER,
    });
    binChunks.push(posBytes);
    binByteOffset += posBytes.byteLength;

    const normViewIdx = bufferViews.length;
    bufferViews.push({
      buffer: 0,
      byteOffset: binByteOffset,
      byteLength: normBytes.byteLength,
      target: TARGET_ARRAY_BUFFER,
    });
    binChunks.push(normBytes);
    binByteOffset += normBytes.byteLength;

    const idxViewIdx = bufferViews.length;
    bufferViews.push({
      buffer: 0,
      byteOffset: binByteOffset,
      byteLength: idxBytes.byteLength,
      target: TARGET_ELEMENT_ARRAY_BUFFER,
    });
    binChunks.push(idxBytes);
    binByteOffset += idxBytes.byteLength;

    const posAccessorIdx = accessors.length;
    accessors.push({
      bufferView: posViewIdx,
      componentType: COMPONENT_FLOAT,
      count: vertCount,
      type: "VEC3",
      min: [minX, minY, minZ],
      max: [maxX, maxY, maxZ],
    });

    const normAccessorIdx = accessors.length;
    accessors.push({
      bufferView: normViewIdx,
      componentType: COMPONENT_FLOAT,
      count: vertCount,
      type: "VEC3",
    });

    const idxAccessorIdx = accessors.length;
    accessors.push({
      bufferView: idxViewIdx,
      componentType: COMPONENT_UNSIGNED_INT,
      count: vertCount,
      type: "SCALAR",
    });

    const mat = normalizeMaterial(entry.material);
    const matIdx = materials.length;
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
    materials.push(gltfMat);

    const meshIdx = meshes.length;
    meshes.push({
      name: entry.id,
      primitives: [
        {
          attributes: {
            POSITION: posAccessorIdx,
            NORMAL: normAccessorIdx,
          },
          indices: idxAccessorIdx,
          material: matIdx,
        },
      ],
    });

    const gltfNode = {
      name: entry.id,
      mesh: meshIdx,
    };
    if (!entry.isIdentity) {
      gltfNode.matrix = Array.from(entry.matrix);
    }
    const nodeIdx = nodes.length;
    nodes.push(gltfNode);
    sceneNodes.push(nodeIdx);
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

  const out = Buffer.alloc(totalLen);
  let offset = 0;

  // 12-byte GLB header
  out.writeUInt32LE(GLB_MAGIC, offset);
  offset += 4;
  out.writeUInt32LE(GLB_VERSION, offset);
  offset += 4;
  out.writeUInt32LE(totalLen, offset);
  offset += 4;

  // JSON chunk (padded with 0x20 space per glTF 2.0 spec)
  out.writeUInt32LE(jsonPaddedLen, offset);
  offset += 4;
  out.writeUInt32LE(CHUNK_JSON, offset);
  offset += 4;
  jsonRaw.copy(out, offset);
  if (jsonPaddedLen > jsonRaw.byteLength) {
    out.fill(0x20, offset + jsonRaw.byteLength, offset + jsonPaddedLen);
  }
  offset += jsonPaddedLen;

  // BIN chunk (padded with 0x00)
  out.writeUInt32LE(binPaddedLen, offset);
  offset += 4;
  out.writeUInt32LE(CHUNK_BIN, offset);
  offset += 4;
  for (const chunk of binChunks) {
    chunk.copy(out, offset);
    offset += chunk.byteLength;
  }

  return out;
}

/**
 * Export a StudioScene or single mesh as a binary STL Buffer (`84 + 50 * triCount` bytes).
 */
export function exportStl(sceneOrMesh) {
  const meshes = normalizeWorldMeshes(sceneOrMesh);
  const allTris = [];
  for (const entry of meshes) {
    for (const tri of entry.triangles) allTris.push(tri);
  }
  if (allTris.length === 0) {
    throw new RangeError("Cannot export empty scene to STL");
  }

  const out = Buffer.alloc(84 + 50 * allTris.length);
  out.write("cairn-3d-studio binary STL", 0, "ascii");
  out.writeUInt32LE(allTris.length, 80);

  let offset = 84;
  for (const tri of allTris) {
    out.writeFloatLE(tri.normal[0], offset);
    out.writeFloatLE(tri.normal[1], offset + 4);
    out.writeFloatLE(tri.normal[2], offset + 8);
    offset += 12;

    for (let k = 0; k < 3; k++) {
      const v = tri.vertices[k];
      out.writeFloatLE(v[0], offset);
      out.writeFloatLE(v[1], offset + 4);
      out.writeFloatLE(v[2], offset + 8);
      offset += 12;
    }

    out.writeUInt16LE(0, offset);
    offset += 2;
  }

  return out;
}

/**
 * Export a StudioScene or single mesh as a Wavefront OBJ UTF-8 string.
 */
export function exportObj(sceneOrMesh) {
  const meshes = normalizeWorldMeshes(sceneOrMesh).filter(
    (m) => m.triangles.length > 0,
  );
  if (meshes.length === 0) {
    throw new RangeError("Cannot export empty scene to OBJ");
  }

  const lines = ["# Exported by cairn-3d-studio/0.1.0"];
  let vertexIndexBase = 1;
  let normalIndexBase = 1;

  for (const entry of meshes) {
    const safeName = String(entry.id ?? "mesh").replace(
      /[^a-zA-Z0-9_-]+/g,
      "_",
    );
    lines.push(`o ${safeName}`);
    for (const tri of entry.triangles) {
      const n = tri.normal;
      for (const v of tri.vertices) {
        lines.push(
          `v ${v[0].toFixed(6)} ${v[1].toFixed(6)} ${v[2].toFixed(6)}`,
        );
      }
      lines.push(`vn ${n[0].toFixed(6)} ${n[1].toFixed(6)} ${n[2].toFixed(6)}`);
      const v0 = vertexIndexBase;
      const v1 = vertexIndexBase + 1;
      const v2 = vertexIndexBase + 2;
      const vn = normalIndexBase;
      lines.push(`f ${v0}//${vn} ${v1}//${vn} ${v2}//${vn}`);
      vertexIndexBase += 3;
      normalIndexBase += 1;
    }
  }

  return `${lines.join("\n")}\n`;
}
