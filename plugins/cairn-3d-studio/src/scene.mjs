// In-memory 3D Studio scene graph with CSG operations, revision tracking, and demo assembly.

import {
  aabbSize,
  emptyAabb,
  mat4FromTransform,
  mat4Identity,
  mergeAabb,
  toVec3,
} from "./math.mjs";
import { buildPrimitive, normalizeMaterial } from "./primitives.mjs";
import {
  computeAabb,
  computeManifoldStatsFromTriangles,
  computeSignedVolumeFromTriangles,
  runCsgOp,
  tessellateMesh,
  transformMesh,
  weldTJunctions,
} from "./csg.mjs";

function cloneTransform(t = {}) {
  const rotation =
    t.rotation !== undefined
      ? toVec3(t.rotation, [0, 0, 0])
      : t.rotationDeg !== undefined
        ? toVec3(t.rotationDeg, [0, 0, 0]).map((d) => (d * Math.PI) / 180)
        : [0, 0, 0];
  return {
    position: toVec3(t.position, [0, 0, 0]),
    rotation,
    scale: toVec3(t.scale, [1, 1, 1]),
  };
}

function isIdentityTransform(t) {
  return (
    t.position[0] === 0 &&
    t.position[1] === 0 &&
    t.position[2] === 0 &&
    t.rotation[0] === 0 &&
    t.rotation[1] === 0 &&
    t.rotation[2] === 0 &&
    t.scale[0] === 1 &&
    t.scale[1] === 1 &&
    t.scale[2] === 1
  );
}

function validateNodeId(id) {
  if (typeof id !== "string" || !id.trim()) {
    throw new RangeError("Node id must be a non-empty string");
  }
  return id.trim();
}

function freezeSnapshot(value) {
  if (
    value === null ||
    typeof value !== "object" ||
    ArrayBuffer.isView(value)
  ) {
    return value;
  }
  if (Object.isFrozen(value)) return value;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      freezeSnapshot(value[i]);
    }
  } else {
    for (const key of Object.keys(value)) {
      freezeSnapshot(value[key]);
    }
  }
  return Object.freeze(value);
}

function cloneMaterialSnapshot(mat) {
  return {
    name: mat.name,
    baseColorFactor: [...mat.baseColorFactor],
    metallicFactor: mat.metallicFactor,
    roughnessFactor: mat.roughnessFactor,
    emissiveFactor: [...mat.emissiveFactor],
  };
}

function cloneTransformSnapshot(t) {
  return {
    position: [...t.position],
    rotation: [...t.rotation],
    scale: [...t.scale],
  };
}

export class StudioScene {
  constructor() {
    this.nodes = new Map();
    this.revision = 1;
    this.lastEngine = "builtin-csg";
    this._listeners = new Set();
    this._clearCache();
  }

  _clearCache() {
    this._cache = {
      revision: this.revision,
      inspect: null,
      worldMeshes: null,
      localNodes: null,
      glb: null,
      stl: null,
      obj: null,
      jsonBuffer: null,
      jsonBufferThree: null,
    };
  }

  /** Subscribe to scene mutations; returns an unsubscribe function. */
  onChange(listener) {
    this._listeners.add(listener);
    return () => {
      this._listeners.delete(listener);
    };
  }

  _bumpRevision(reason = "update") {
    this.revision += 1;
    this._clearCache();
    const payload = { revision: this.revision, reason };
    for (const listener of this._listeners) {
      try {
        listener(payload);
      } catch {
        // Listener errors must never corrupt scene mutations.
      }
    }
    return this.revision;
  }

  /** Remove all nodes and bump revision. */
  clear() {
    this.nodes.clear();
    this._bumpRevision("clear");
  }

  /** Create or replace a named primitive node. */
  addPrimitive(id, type, params = {}, transform = {}, material = undefined) {
    const nodeId = validateNodeId(id);
    const mat = normalizeMaterial(
      material ?? params?.material ?? { name: nodeId },
    );
    const mesh = buildPrimitive(type, params, mat);
    const xform = cloneTransform(transform);
    const node = {
      id: nodeId,
      kind: "primitive",
      mesh,
      transform: xform,
      material: mat,
      visible: true,
      meta: { primitive: type, params: { ...params } },
    };
    this.nodes.set(nodeId, node);
    this._bumpRevision("addPrimitive");
    return node;
  }

  /** Add a prebuilt mesh node directly. */
  addMesh(id, mesh, transform = {}, material = undefined, meta = {}) {
    const nodeId = validateNodeId(id);
    const mat = normalizeMaterial(
      material ?? mesh.material ?? { name: nodeId },
    );
    const node = {
      id: nodeId,
      kind: meta.kind ?? "mesh",
      mesh: { ...mesh, material: mat },
      transform: cloneTransform(transform),
      material: mat,
      visible: true,
      meta,
    };
    this.nodes.set(nodeId, node);
    this._bumpRevision("addMesh");
    return node;
  }

  /** Remove a node by id. */
  removeNode(id) {
    const nodeId = validateNodeId(id);
    const existed = this.nodes.delete(nodeId);
    if (!existed) throw new RangeError(`Scene node not found: ${nodeId}`);
    this._bumpRevision("removeNode");
    return true;
  }

  /** Retrieve a node or throw if missing. */
  getNode(id) {
    const nodeId = validateNodeId(id);
    const node = this.nodes.get(nodeId);
    if (!node) throw new RangeError(`Scene node not found: ${nodeId}`);
    return node;
  }

  /** Update a node's transform. */
  setTransform(id, transformPatch = {}) {
    const node = this.getNode(id);
    const next = {
      position:
        transformPatch.position !== undefined
          ? toVec3(transformPatch.position)
          : [...node.transform.position],
      rotation:
        transformPatch.rotation !== undefined
          ? toVec3(transformPatch.rotation)
          : transformPatch.rotationDeg !== undefined
            ? toVec3(transformPatch.rotationDeg).map((d) => (d * Math.PI) / 180)
            : [...node.transform.rotation],
      scale:
        transformPatch.scale !== undefined
          ? toVec3(transformPatch.scale)
          : [...node.transform.scale],
    };
    node.transform = next;
    this._bumpRevision("setTransform");
    return node;
  }

  /** Update a node's PBR material properties. */
  setMaterial(id, materialPatch = {}) {
    const node = this.getNode(id);
    const merged = normalizeMaterial({
      ...node.material,
      ...materialPatch,
    });
    node.material = merged;
    node.mesh = {
      ...node.mesh,
      material: merged,
      polygons: node.mesh.polygons.map((p) => ({ ...p, material: merged })),
    };
    this._bumpRevision("setMaterial");
    return node;
  }

  /** Perform a Boolean CSG operation between two existing scene nodes. */
  booleanOp({
    id,
    op,
    targetId,
    toolId,
    material = undefined,
    removeInputs = true,
  }) {
    const resultId = validateNodeId(id);
    const target = this.getNode(targetId);
    const tool = this.getNode(toolId);
    if (target.id === tool.id) {
      throw new RangeError("targetId and toolId must refer to distinct nodes");
    }

    const worldTarget = isIdentityTransform(target.transform)
      ? target.mesh
      : transformMesh(target.mesh, target.transform);
    const worldTool = isIdentityTransform(tool.transform)
      ? tool.mesh
      : transformMesh(tool.mesh, tool.transform);

    const rawResult = runCsgOp(op, worldTarget, worldTool);
    const welded = weldTJunctions(rawResult);
    const mat = normalizeMaterial(
      material ?? target.material ?? { name: resultId },
    );
    const polygons = welded.polygons.map((p) => ({ ...p, material: mat }));

    if (removeInputs) {
      this.nodes.delete(target.id);
      this.nodes.delete(tool.id);
    }

    const node = {
      id: resultId,
      kind: "csg",
      mesh: { polygons, material: mat },
      transform: cloneTransform({}),
      material: mat,
      visible: true,
      meta: { op, targetId: target.id, toolId: tool.id },
    };
    this.nodes.set(resultId, node);
    this.lastEngine = "builtin-csg";
    this._bumpRevision(`boolean:${op}`);
    return node;
  }

  /** Return world-transformed meshes for visible nodes (or a single nodeId). */
  toWorldMeshes(nodeId = undefined) {
    if (
      nodeId === undefined &&
      this._cache.revision === this.revision &&
      this._cache.worldMeshes
    ) {
      return this._cache.worldMeshes;
    }
    const list = nodeId ? [this.getNode(nodeId)] : [...this.nodes.values()];
    const out = [];
    for (let i = 0; i < list.length; i++) {
      const n = list[i];
      if (!n.visible) continue;
      const mesh = isIdentityTransform(n.transform)
        ? n.mesh
        : transformMesh(n.mesh, n.transform);
      const entry = {
        id: n.id,
        material: n.material,
        mesh,
        triangles: tessellateMesh(mesh),
      };
      if (nodeId === undefined) Object.freeze(entry);
      out.push(entry);
    }
    if (nodeId === undefined) {
      Object.freeze(out);
      this._cache.worldMeshes = out;
    }
    return out;
  }

  /** Return local meshes + 4x4 column-major matrices for glTF export. */
  toLocalNodes(nodeId = undefined) {
    if (
      nodeId === undefined &&
      this._cache.revision === this.revision &&
      this._cache.localNodes
    ) {
      return this._cache.localNodes;
    }
    const list = nodeId ? [this.getNode(nodeId)] : [...this.nodes.values()];
    const out = [];
    for (let i = 0; i < list.length; i++) {
      const n = list[i];
      if (!n.visible) continue;
      const isIdent = isIdentityTransform(n.transform);
      const entry = {
        id: n.id,
        material: n.material,
        mesh: n.mesh,
        matrix: isIdent ? mat4Identity() : mat4FromTransform(n.transform),
        isIdentity: isIdent,
        triangles: tessellateMesh(n.mesh),
      };
      if (nodeId === undefined) Object.freeze(entry);
      out.push(entry);
    }
    if (nodeId === undefined) {
      Object.freeze(out);
      this._cache.localNodes = out;
    }
    return out;
  }

  /** Return a revision-cached JSON Buffer for /scene.json responses. */
  getJsonBuffer(threeAdapterAvailable = false) {
    const useThree = Boolean(threeAdapterAvailable);
    const slot = useThree ? "jsonBufferThree" : "jsonBuffer";
    if (this._cache.revision === this.revision && this._cache[slot]) {
      return this._cache[slot];
    }
    const buf = Buffer.from(
      JSON.stringify({
        ...this.inspect(),
        threeAdapterAvailable: useThree,
      }),
      "utf8",
    );
    this._cache[slot] = buf;
    return buf;
  }

  /** Compute full inspection metrics for the scene and every node. */
  inspect() {
    if (this._cache.revision === this.revision && this._cache.inspect) {
      return this._cache.inspect;
    }
    let sceneAabb = emptyAabb();
    let totalTriangles = 0;
    let totalVertices = 0;
    const nodeSummaries = [];

    for (const node of this.nodes.values()) {
      const worldMesh = isIdentityTransform(node.transform)
        ? node.mesh
        : transformMesh(node.mesh, node.transform);
      const aabb = computeAabb(worldMesh);
      const tris = tessellateMesh(worldMesh);
      const manifold = computeManifoldStatsFromTriangles(
        tris,
        worldMesh.polygons.length,
      );
      const signedVolume = computeSignedVolumeFromTriangles(tris);
      if (node.visible) {
        sceneAabb = mergeAabb(sceneAabb, aabb);
        totalTriangles += manifold.triangleCount;
        totalVertices += manifold.vertexCount;
      }
      nodeSummaries.push({
        id: node.id,
        kind: node.kind,
        visible: node.visible,
        triangleCount: manifold.triangleCount,
        vertexCount: manifold.vertexCount,
        signedVolume: Number(signedVolume.toFixed(6)),
        manifold,
        aabb,
        size: aabbSize(aabb),
        material: cloneMaterialSnapshot(node.material),
        transform: cloneTransformSnapshot(node.transform),
        meta: node.meta ? { ...node.meta } : node.meta,
      });
    }

    const result = freezeSnapshot({
      revision: this.revision,
      engine: this.lastEngine,
      nodeCount: nodeSummaries.length,
      totalTriangles,
      totalVertices,
      aabb: Number.isFinite(sceneAabb.min[0])
        ? sceneAabb
        : { min: [0, 0, 0], max: [0, 0, 0] },
      size: Number.isFinite(sceneAabb.min[0]) ? aabbSize(sceneAabb) : [0, 0, 0],
      nodes: nodeSummaries,
    });
    this._cache.inspect = result;
    return result;
  }
}

/**
 * Populate a StudioScene with a multi-material CSG mechanical mounting assembly
 * centered near the origin for immediate WebGL2 studio preview.
 */
export function loadDemoScene(scene = new StudioScene()) {
  scene.clear();

  const plateMat = {
    name: "anodized_slate",
    baseColorFactor: [0.54, 0.61, 0.71, 1.0],
    metallicFactor: 0.85,
    roughnessFactor: 0.28,
  };
  const sealMat = {
    name: "emerald_anodized",
    baseColorFactor: [0.13, 0.77, 0.37, 1.0],
    metallicFactor: 0.82,
    roughnessFactor: 0.22,
    emissiveFactor: [0.02, 0.09, 0.04],
  };
  const pinMat = {
    name: "brushed_brass",
    baseColorFactor: [0.92, 0.72, 0.31, 1.0],
    metallicFactor: 0.92,
    roughnessFactor: 0.2,
  };
  const collarMat = {
    name: "gunmetal_steel",
    baseColorFactor: [0.3, 0.38, 0.52, 1.0],
    metallicFactor: 0.8,
    roughnessFactor: 0.3,
  };

  scene.addPrimitive(
    "base_block",
    "box",
    { width: 2.2, height: 0.34, depth: 1.6 },
    {},
    plateMat,
  );
  scene.addPrimitive(
    "top_boss",
    "cylinder",
    { radius: 0.62, height: 0.42, radialSegments: 24 },
    { position: [0, 0.14, 0] },
    plateMat,
  );
  scene.booleanOp({
    id: "mounting_plate",
    op: "union",
    targetId: "base_block",
    toolId: "top_boss",
    material: plateMat,
  });

  scene.addPrimitive(
    "center_bore",
    "cylinder",
    { radius: 0.36, height: 1.2, radialSegments: 24 },
    { position: [0, 0.05, 0] },
  );
  scene.booleanOp({
    id: "mounting_plate",
    op: "subtract",
    targetId: "mounting_plate",
    toolId: "center_bore",
    material: plateMat,
  });

  const boltOffsets = [
    [-0.84, 0, -0.54],
    [0.84, 0, -0.54],
    [-0.84, 0, 0.54],
    [0.84, 0, 0.54],
  ];
  for (let i = 0; i < boltOffsets.length; i++) {
    const holeId = `bolt_${i}`;
    scene.addPrimitive(
      holeId,
      "cylinder",
      { radius: 0.1, height: 0.8, radialSegments: 12 },
      { position: boltOffsets[i] },
    );
    scene.booleanOp({
      id: "mounting_plate",
      op: "subtract",
      targetId: "mounting_plate",
      toolId: holeId,
      material: plateMat,
    });
  }

  scene.addPrimitive(
    "seal_ring",
    "torus",
    {
      majorRadius: 0.53,
      minorRadius: 0.048,
      radialSegments: 24,
      tubularSegments: 12,
    },
    { position: [0, 0.4, 0], rotation: [Math.PI * 0.5, 0, 0] },
    sealMat,
  );

  scene.addPrimitive(
    "pin_shaft",
    "cylinder",
    { radius: 0.2, height: 0.86, radialSegments: 20 },
    { position: [0, 0.14, 0] },
    pinMat,
  );
  scene.addPrimitive(
    "pin_tip",
    "cone",
    { radius: 0.2, height: 0.22, radialSegments: 20 },
    { position: [0, 0.68, 0] },
    pinMat,
  );
  scene.booleanOp({
    id: "locator_pin",
    op: "union",
    targetId: "pin_shaft",
    toolId: "pin_tip",
    material: pinMat,
  });

  // CSG-bored hexagonal retaining collar seated visibly on the top boss around locator_pin
  const hexPts = [];
  for (let i = 0; i < 6; i++) {
    const a = (i / 6) * Math.PI * 2;
    hexPts.push([0.42 * Math.cos(a), 0.42 * Math.sin(a)]);
  }
  scene.addPrimitive(
    "collar_blank",
    "extrude",
    { polygon: hexPts, height: 0.15 },
    { position: [0, 0.43, 0], rotation: [Math.PI * 0.5, 0, 0] },
    collarMat,
  );
  scene.addPrimitive(
    "collar_bore",
    "cylinder",
    { radius: 0.22, height: 0.4, radialSegments: 20 },
    { position: [0, 0.43, 0] },
  );
  scene.booleanOp({
    id: "clamp_collar",
    op: "subtract",
    targetId: "collar_blank",
    toolId: "collar_bore",
    material: collarMat,
  });

  return scene;
}
