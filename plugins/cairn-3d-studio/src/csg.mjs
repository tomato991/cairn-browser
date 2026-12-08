// Pure-JS BSP-tree Boolean CSG (union, subtract, intersect), tessellation, and manifold metrics.

import {
  EPS,
  cross3,
  dot3,
  emptyAabb,
  expandAabbPoint,
  mat4Det3,
  mat4FromTransform,
  neg3,
  norm3,
  planeFlip,
  planeFromPoints,
  polygonArea,
  polygonNormal,
  splitPolygon,
  sub3,
  transformNormal,
  transformPoint,
} from "./math.mjs";

export const MAX_POLYGONS = 40_000;

function clonePolygon(poly) {
  return {
    vertices: poly.vertices.map((v) => [v[0], v[1], v[2]]),
    normal: [poly.normal[0], poly.normal[1], poly.normal[2]],
    material: poly.material,
  };
}

function flipPolygon(poly) {
  return {
    vertices: [...poly.vertices].reverse(),
    normal: neg3(poly.normal),
    material: poly.material,
  };
}

function polygonPlane(poly) {
  const verts = poly.vertices;
  if (verts.length < 3) return null;
  for (let i = 2; i < verts.length; i++) {
    const p = planeFromPoints(verts[0], verts[i - 1], verts[i]);
    if (p) {
      if (dot3(p.normal, poly.normal) < 0) return planeFlip(p);
      return p;
    }
  }
  return null;
}

/** Pick a balanced splitting plane from up to 5 evenly-spaced candidates. */
function chooseSplitPlane(polygons) {
  if (polygons.length <= 8) {
    for (const p of polygons) {
      const plane = polygonPlane(p);
      if (plane) return plane;
    }
    return null;
  }
  const step = Math.max(1, Math.floor(polygons.length / 5));
  let bestPlane = null;
  let bestScore = Infinity;
  for (let idx = 0; idx < polygons.length; idx += step) {
    const plane = polygonPlane(polygons[idx]);
    if (!plane) continue;
    let front = 0;
    let back = 0;
    let spanning = 0;
    const sampleStep = Math.max(1, Math.floor(polygons.length / 32));
    for (let j = 0; j < polygons.length; j += sampleStep) {
      let f = false;
      let b = false;
      for (const v of polygons[j].vertices) {
        const t = dot3(plane.normal, v) - plane.w;
        if (t > EPS) f = true;
        else if (t < -EPS) b = true;
      }
      if (f && b) spanning++;
      else if (f) front++;
      else if (b) back++;
    }
    const score = Math.abs(front - back) + 2 * spanning;
    if (score < bestScore) {
      bestScore = score;
      bestPlane = plane;
    }
  }
  if (bestPlane) return bestPlane;
  for (const p of polygons) {
    const plane = polygonPlane(p);
    if (plane) return plane;
  }
  return null;
}

function assertPolygonBudget(count) {
  if (count > MAX_POLYGONS) {
    throw new RangeError(
      `CSG polygon limit exceeded: ${count} > MAX_POLYGONS (${MAX_POLYGONS})`,
    );
  }
}

export class BSPNode {
  constructor(polygons = null) {
    this.plane = null;
    this.front = null;
    this.back = null;
    this.polygons = [];
    if (polygons && polygons.length > 0) {
      this.build(polygons);
    }
  }

  clone() {
    const root = new BSPNode();
    const stack = [[this, root]];
    while (stack.length > 0) {
      const [src, dst] = stack.pop();
      dst.plane = src.plane
        ? { normal: [...src.plane.normal], w: src.plane.w }
        : null;
      dst.polygons = src.polygons.map(clonePolygon);
      if (src.front) {
        dst.front = new BSPNode();
        stack.push([src.front, dst.front]);
      }
      if (src.back) {
        dst.back = new BSPNode();
        stack.push([src.back, dst.back]);
      }
    }
    return root;
  }

  invert() {
    const stack = [this];
    while (stack.length > 0) {
      const node = stack.pop();
      for (let i = 0; i < node.polygons.length; i++) {
        node.polygons[i] = flipPolygon(node.polygons[i]);
      }
      if (node.plane) node.plane = planeFlip(node.plane);
      const tmp = node.front;
      node.front = node.back;
      node.back = tmp;
      if (node.front) stack.push(node.front);
      if (node.back) stack.push(node.back);
    }
    return this;
  }

  clipPolygons(polygons) {
    const output = [];
    const stack = [[this, polygons]];
    let budgetCount = polygons.length;
    assertPolygonBudget(budgetCount);

    while (stack.length > 0) {
      const [node, list] = stack.pop();
      if (list.length === 0) continue;
      if (!node.plane) {
        for (const p of list) output.push(p);
        continue;
      }
      const front = [];
      const back = [];
      for (let i = 0; i < list.length; i++) {
        splitPolygon(node.plane, list[i], front, back, front, back);
      }
      budgetCount += Math.max(0, front.length + back.length - list.length);
      assertPolygonBudget(budgetCount);
      if (node.front) {
        stack.push([node.front, front]);
      } else {
        for (const p of front) output.push(p);
      }
      if (node.back) {
        stack.push([node.back, back]);
      }
    }
    return output;
  }

  clipTo(bsp) {
    const stack = [this];
    while (stack.length > 0) {
      const node = stack.pop();
      node.polygons = bsp.clipPolygons(node.polygons);
      if (node.front) stack.push(node.front);
      if (node.back) stack.push(node.back);
    }
  }

  allPolygons() {
    const out = [];
    const stack = [this];
    while (stack.length > 0) {
      const node = stack.pop();
      for (let i = 0; i < node.polygons.length; i++) {
        out.push(node.polygons[i]);
      }
      if (node.front) stack.push(node.front);
      if (node.back) stack.push(node.back);
    }
    assertPolygonBudget(out.length);
    return out;
  }

  build(initialPolygons) {
    assertPolygonBudget(initialPolygons.length);
    const stack = [[this, initialPolygons]];
    let totalCount = initialPolygons.length;

    while (stack.length > 0) {
      const [node, polygons] = stack.pop();
      if (!polygons || polygons.length === 0) continue;
      if (!node.plane) {
        node.plane = chooseSplitPlane(polygons);
      }
      if (!node.plane) {
        for (const p of polygons) node.polygons.push(p);
        continue;
      }

      const front = [];
      const back = [];
      for (let i = 0; i < polygons.length; i++) {
        splitPolygon(
          node.plane,
          polygons[i],
          node.polygons,
          node.polygons,
          front,
          back,
        );
      }
      totalCount += Math.max(0, front.length + back.length - polygons.length);
      assertPolygonBudget(totalCount);

      if (front.length > 0) {
        if (!node.front) node.front = new BSPNode();
        stack.push([node.front, front]);
      }
      if (back.length > 0) {
        if (!node.back) node.back = new BSPNode();
        stack.push([node.back, back]);
      }
    }
  }
}

/** Transform a mesh's polygons by a transform spec or column-major 4x4 matrix. */
export function transformMesh(mesh, transformOrMatrix) {
  const m =
    transformOrMatrix instanceof Float64Array
      ? transformOrMatrix
      : mat4FromTransform(transformOrMatrix);
  const flipWinding = mat4Det3(m) < 0;
  const polygons = mesh.polygons.map((poly) => {
    const verts = poly.vertices.map((v) => transformPoint(m, v));
    const ordered = flipWinding ? [...verts].reverse() : verts;
    const normal = transformNormal(m, poly.normal);
    return {
      vertices: ordered,
      normal: flipWinding ? neg3(normal) : normal,
      material: poly.material ?? mesh.material,
    };
  });
  return { polygons, material: mesh.material };
}

function validateMeshInput(mesh, label) {
  if (!mesh || !Array.isArray(mesh.polygons)) {
    throw new TypeError(`${label} must be a mesh with a polygons array`);
  }
  assertPolygonBudget(mesh.polygons.length);
}

function padAabb(box, pad = 1e-4) {
  return {
    min: [box.min[0] - pad, box.min[1] - pad, box.min[2] - pad],
    max: [box.max[0] + pad, box.max[1] + pad, box.max[2] + pad],
  };
}

function aabbOverlaps(a, b) {
  return (
    a.max[0] >= b.min[0] &&
    a.min[0] <= b.max[0] &&
    a.max[1] >= b.min[1] &&
    a.min[1] <= b.max[1] &&
    a.max[2] >= b.min[2] &&
    a.min[2] <= b.max[2]
  );
}

function clipRingPlane(verts, axis, limit, keepGreater) {
  const n = verts.length;
  if (n === 0) return verts;
  const out = [];
  for (let i = 0; i < n; i++) {
    const a = verts[i];
    const b = verts[i + 1 < n ? i + 1 : 0];
    const da = keepGreater ? a[axis] - limit : limit - a[axis];
    const db = keepGreater ? b[axis] - limit : limit - b[axis];
    const aIn = da >= 0;
    const bIn = db >= 0;
    if (aIn) out.push(a);
    if (aIn !== bIn) {
      const t = da / (da - db);
      out.push([
        a[0] + (b[0] - a[0]) * t,
        a[1] + (b[1] - a[1]) * t,
        a[2] + (b[2] - a[2]) * t,
      ]);
    }
  }
  return out;
}

function polygonIntersectsAabb(
  verts,
  bMinX,
  bMinY,
  bMinZ,
  bMaxX,
  bMaxY,
  bMaxZ,
) {
  for (let i = 0; i < verts.length; i++) {
    const v = verts[i];
    if (
      v[0] >= bMinX &&
      v[0] <= bMaxX &&
      v[1] >= bMinY &&
      v[1] <= bMaxY &&
      v[2] >= bMinZ &&
      v[2] <= bMaxZ
    ) {
      return true;
    }
  }
  let ring = verts;
  ring = clipRingPlane(ring, 0, bMinX, true);
  if (ring.length === 0) return false;
  ring = clipRingPlane(ring, 0, bMaxX, false);
  if (ring.length === 0) return false;
  ring = clipRingPlane(ring, 1, bMinY, true);
  if (ring.length === 0) return false;
  ring = clipRingPlane(ring, 1, bMaxY, false);
  if (ring.length === 0) return false;
  ring = clipRingPlane(ring, 2, bMinZ, true);
  if (ring.length === 0) return false;
  ring = clipRingPlane(ring, 2, bMaxZ, false);
  return ring.length > 0;
}

function partitionPolygonsByAabb(polygons, box) {
  const bMinX = box.min[0];
  const bMinY = box.min[1];
  const bMinZ = box.min[2];
  const bMaxX = box.max[0];
  const bMaxY = box.max[1];
  const bMaxZ = box.max[2];
  const exterior = [];
  const overlapping = [];
  for (let i = 0; i < polygons.length; i++) {
    const poly = polygons[i];
    const verts = poly.vertices;
    let minX = Infinity;
    let minY = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let maxZ = -Infinity;
    for (let j = 0; j < verts.length; j++) {
      const v = verts[j];
      if (v[0] < minX) minX = v[0];
      if (v[1] < minY) minY = v[1];
      if (v[2] < minZ) minZ = v[2];
      if (v[0] > maxX) maxX = v[0];
      if (v[1] > maxY) maxY = v[1];
      if (v[2] > maxZ) maxZ = v[2];
    }
    if (
      maxX < bMinX ||
      minX > bMaxX ||
      maxY < bMinY ||
      minY > bMaxY ||
      maxZ < bMinZ ||
      minZ > bMaxZ ||
      !polygonIntersectsAabb(verts, bMinX, bMinY, bMinZ, bMaxX, bMaxY, bMaxZ)
    ) {
      exterior.push(poly);
    } else {
      overlapping.push(poly);
    }
  }
  return { exterior, overlapping };
}

function prepareBroadPhase(meshA, meshB) {
  if (meshA.polygons.length === 0 || meshB.polygons.length === 0) {
    return { disjoint: true };
  }
  const paddedA = padAabb(computeAabb(meshA));
  const paddedB = padAabb(computeAabb(meshB));
  if (!aabbOverlaps(paddedA, paddedB)) {
    return { disjoint: true };
  }
  const partA = partitionPolygonsByAabb(meshA.polygons, paddedB);
  const partB = partitionPolygonsByAabb(meshB.polygons, paddedA);
  // Nested solid with zero boundary overlap requires the enclosing shell's planes for inside/outside clipping.
  const extA = partA.overlapping.length === 0 ? [] : partA.exterior;
  const ovA =
    partA.overlapping.length === 0 ? meshA.polygons : partA.overlapping;
  const extB = partB.overlapping.length === 0 ? [] : partB.exterior;
  const ovB =
    partB.overlapping.length === 0 ? meshB.polygons : partB.overlapping;
  return { disjoint: false, extA, ovA, extB, ovB };
}

/** Boolean union of two closed meshes (A ∪ B). */
export function csgUnion(meshA, meshB) {
  validateMeshInput(meshA, "meshA");
  validateMeshInput(meshB, "meshB");
  const bp = prepareBroadPhase(meshA, meshB);
  if (bp.disjoint) {
    const polygons = [...meshA.polygons, ...meshB.polygons];
    assertPolygonBudget(polygons.length);
    return { polygons, material: meshA.material ?? meshB.material };
  }
  const a = new BSPNode(bp.ovA);
  const b = new BSPNode(bp.ovB);
  a.clipTo(b);
  b.clipTo(a);
  b.invert();
  b.clipTo(a);
  b.invert();
  a.build(b.allPolygons());
  const bspPolys = a.allPolygons();
  const polygons = [...bp.extA, ...bp.extB, ...bspPolys];
  assertPolygonBudget(polygons.length);
  return { polygons, material: meshA.material ?? meshB.material };
}

/** Boolean subtraction (A - B). */
export function csgSubtract(meshA, meshB) {
  validateMeshInput(meshA, "meshA");
  validateMeshInput(meshB, "meshB");
  const bp = prepareBroadPhase(meshA, meshB);
  if (bp.disjoint) {
    const polygons = [...meshA.polygons];
    assertPolygonBudget(polygons.length);
    return { polygons, material: meshA.material };
  }
  const a = new BSPNode(bp.ovA);
  const b = new BSPNode(bp.ovB);
  a.invert();
  a.clipTo(b);
  b.clipTo(a);
  b.invert();
  b.clipTo(a);
  b.invert();
  a.build(b.allPolygons());
  a.invert();
  const bspPolys = a.allPolygons();
  const polygons = [...bp.extA, ...bspPolys];
  assertPolygonBudget(polygons.length);
  return { polygons, material: meshA.material };
}

/** Boolean intersection (A ∩ B). */
export function csgIntersect(meshA, meshB) {
  validateMeshInput(meshA, "meshA");
  validateMeshInput(meshB, "meshB");
  const bp = prepareBroadPhase(meshA, meshB);
  if (bp.disjoint) {
    return { polygons: [], material: meshA.material ?? meshB.material };
  }
  const a = new BSPNode(bp.ovA);
  const b = new BSPNode(bp.ovB);
  a.invert();
  b.clipTo(a);
  b.invert();
  a.clipTo(b);
  b.clipTo(a);
  a.build(b.allPolygons());
  a.invert();
  const polygons = a.allPolygons();
  assertPolygonBudget(polygons.length);
  return { polygons, material: meshA.material ?? meshB.material };
}

/** Dispatch CSG operation by name. */
export function runCsgOp(op, meshA, meshB) {
  switch (op) {
    case "union":
      return csgUnion(meshA, meshB);
    case "subtract":
    case "difference":
      return csgSubtract(meshA, meshB);
    case "intersect":
    case "intersection":
      return csgIntersect(meshA, meshB);
    default:
      throw new RangeError(`Unsupported CSG operation: ${op}`);
  }
}

/** Tessellate convex polygons via triangle fan, preserving material and outward normals. */
export function tessellateMesh(mesh) {
  const triangles = [];
  for (const poly of mesh.polygons) {
    const v = poly.vertices;
    if (v.length < 3) continue;
    const polyN = polygonNormal(v);
    const n = dot3(polyN, poly.normal) < 0 ? neg3(polyN) : polyN;
    for (let i = 1; i + 1 < v.length; i++) {
      const a = v[0];
      const b = v[i];
      const c = v[i + 1];
      const triN = cross3(sub3(b, a), sub3(c, a));
      const area2 = Math.hypot(triN[0], triN[1], triN[2]);
      if (area2 <= 1e-11) continue;
      triangles.push({
        vertices: [a, b, c],
        normal: norm3(dot3(triN, n) < 0 ? neg3(triN) : triN),
        material: poly.material ?? mesh.material,
      });
    }
  }
  return triangles;
}

/** Compute tight world-space AABB over mesh polygons. */
export function computeAabb(mesh) {
  const box = emptyAabb();
  for (const poly of mesh.polygons) {
    for (const v of poly.vertices) {
      expandAabbPoint(box, v);
    }
  }
  return box;
}

/** Compute exact signed volume of a closed mesh (or pre-tessellated triangles) via divergence theorem. */
export function computeSignedVolumeFromTriangles(tris) {
  let sum = 0;
  for (let i = 0; i < tris.length; i++) {
    const [a, b, c] = tris[i].vertices;
    sum +=
      a[0] * (b[1] * c[2] - b[2] * c[1]) +
      a[1] * (b[2] * c[0] - b[0] * c[2]) +
      a[2] * (b[0] * c[1] - b[1] * c[0]);
  }
  return sum / 6;
}

/** Compute exact signed volume of a closed mesh via divergence theorem. */
export function computeSignedVolume(mesh) {
  return computeSignedVolumeFromTriangles(tessellateMesh(mesh));
}

function quantKey(v, scale = 1e4) {
  const x = Math.round(v[0] * scale) || 0;
  const y = Math.round(v[1] * scale) || 0;
  const z = Math.round(v[2] * scale) || 0;
  return `${x},${y},${z}`;
}

/** Compute edge-manifold statistics on pre-tessellated triangles. */
export function computeManifoldStatsFromTriangles(
  tris,
  polygonCount = tris.length,
) {
  const vertexIds = new Map();
  let nextVid = 0;
  const getVid = (v) => {
    const key = quantKey(v);
    let id = vertexIds.get(key);
    if (id === undefined) {
      id = nextVid++;
      vertexIds.set(key, id);
    }
    return id;
  };

  const undirectedEdges = new Map();
  const directedEdges = new Set();
  let duplicateDirectedEdges = 0;

  for (const tri of tris) {
    const v0 = getVid(tri.vertices[0]);
    const v1 = getVid(tri.vertices[1]);
    const v2 = getVid(tri.vertices[2]);
    if (v0 === v1 || v1 === v2 || v2 === v0) continue;
    const ids = [v0, v1, v2];
    for (let k = 0; k < 3; k++) {
      const a = ids[k];
      const b = ids[(k + 1) % 3];
      const dirKey = `${a}->${b}`;
      if (directedEdges.has(dirKey)) {
        duplicateDirectedEdges++;
      } else {
        directedEdges.add(dirKey);
      }
      const lo = a < b ? a : b;
      const hi = a < b ? b : a;
      const eKey = `${lo}:${hi}`;
      undirectedEdges.set(eKey, (undirectedEdges.get(eKey) ?? 0) + 1);
    }
  }

  let boundaryEdges = 0;
  let nonManifoldEdges = 0;
  for (const count of undirectedEdges.values()) {
    if (count === 1) boundaryEdges++;
    else if (count > 2) nonManifoldEdges++;
  }

  return {
    polygonCount,
    triangleCount: tris.length,
    vertexCount: vertexIds.size,
    edgeCount: undirectedEdges.size,
    boundaryEdges,
    nonManifoldEdges: nonManifoldEdges + duplicateDirectedEdges,
    isWatertight:
      tris.length > 0 &&
      boundaryEdges === 0 &&
      nonManifoldEdges === 0 &&
      duplicateDirectedEdges === 0,
  };
}

/**
 * Compute edge-manifold statistics on a tessellated mesh.
 * Quantizes vertices to 1e-4 to identify shared seams cleanly.
 */
export function computeManifoldStats(mesh) {
  return computeManifoldStatsFromTriangles(
    tessellateMesh(mesh),
    mesh.polygons.length,
  );
}

/** Weld T-junctions in a mesh by recursively bisecting triangle edges that pass through another vertex. */
export function weldTJunctions(mesh, eps = 1e-5) {
  const tris = tessellateMesh(mesh);
  if (tris.length === 0) return mesh;

  const uniqueVerts = [];
  const seen = new Map();
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;

  for (let i = 0; i < tris.length; i++) {
    const verts = tris[i].vertices;
    for (let j = 0; j < 3; j++) {
      const v = verts[j];
      const key = quantKey(v, 1e5);
      if (!seen.has(key)) {
        seen.set(key, v);
        uniqueVerts.push(v);
        if (v[0] < minX) minX = v[0];
        if (v[1] < minY) minY = v[1];
        if (v[2] < minZ) minZ = v[2];
        if (v[0] > maxX) maxX = v[0];
        if (v[1] > maxY) maxY = v[1];
        if (v[2] > maxZ) maxZ = v[2];
      }
    }
  }

  const epsSq = eps * eps;
  const useGrid = uniqueVerts.length > 24;
  let findEdgeMidpoint;

  if (!useGrid) {
    findEdgeMidpoint = (p0, p1) => {
      const p0x = p0[0],
        p0y = p0[1],
        p0z = p0[2];
      const dx = p1[0] - p0x,
        dy = p1[1] - p0y,
        dz = p1[2] - p0z;
      const lenSq = dx * dx + dy * dy + dz * dz;
      if (lenSq <= 1e-12) return null;
      const eMinX = (p0x < p1[0] ? p0x : p1[0]) - eps;
      const eMaxX = (p0x > p1[0] ? p0x : p1[0]) + eps;
      const eMinY = (p0y < p1[1] ? p0y : p1[1]) - eps;
      const eMaxY = (p0y > p1[1] ? p0y : p1[1]) + eps;
      const eMinZ = (p0z < p1[2] ? p0z : p1[2]) - eps;
      const eMaxZ = (p0z > p1[2] ? p0z : p1[2]) + eps;

      let bestV = null;
      let bestScore = Infinity;
      for (let i = 0; i < uniqueVerts.length; i++) {
        const v = uniqueVerts[i];
        const vx = v[0],
          vy = v[1],
          vz = v[2];
        if (
          vx < eMinX ||
          vx > eMaxX ||
          vy < eMinY ||
          vy > eMaxY ||
          vz < eMinZ ||
          vz > eMaxZ
        ) {
          continue;
        }
        const t = ((vx - p0x) * dx + (vy - p0y) * dy + (vz - p0z) * dz) / lenSq;
        if (t <= 1e-4 || t >= 1 - 1e-4) continue;
        const rx = vx - (p0x + dx * t);
        const ry = vy - (p0y + dy * t);
        const rz = vz - (p0z + dz * t);
        if (rx * rx + ry * ry + rz * rz <= epsSq) {
          const score = Math.abs(t - 0.5);
          if (score < bestScore) {
            bestScore = score;
            bestV = v;
          }
        }
      }
      return bestV;
    };
  } else {
    const diag = Math.hypot(maxX - minX, maxY - minY, maxZ - minZ);
    const cellSize = Math.max(eps * 100, diag / 16);
    const invCell = 1 / cellSize;
    const ox = minX - cellSize;
    const oy = minY - cellSize;
    const oz = minZ - cellSize;
    const grid = new Map();
    const epsCell = eps * invCell;

    for (let i = 0; i < uniqueVerts.length; i++) {
      const v = uniqueVerts[i];
      const fx = (v[0] - ox) * invCell;
      const fy = (v[1] - oy) * invCell;
      const fz = (v[2] - oz) * invCell;
      const cx0 = Math.floor(fx - epsCell);
      const cx1 = Math.floor(fx + epsCell);
      const cy0 = Math.floor(fy - epsCell);
      const cy1 = Math.floor(fy + epsCell);
      const cz0 = Math.floor(fz - epsCell);
      const cz1 = Math.floor(fz + epsCell);
      for (let cx = cx0; cx <= cx1; cx++) {
        for (let cy = cy0; cy <= cy1; cy++) {
          for (let cz = cz0; cz <= cz1; cz++) {
            const key = cx | (cy << 10) | (cz << 20);
            let bucket = grid.get(key);
            if (!bucket) {
              bucket = [];
              grid.set(key, bucket);
            }
            bucket.push(v);
          }
        }
      }
    }

    findEdgeMidpoint = (p0, p1) => {
      const p0x = p0[0],
        p0y = p0[1],
        p0z = p0[2];
      const dx = p1[0] - p0x,
        dy = p1[1] - p0y,
        dz = p1[2] - p0z;
      const lenSq = dx * dx + dy * dy + dz * dz;
      if (lenSq <= 1e-12) return null;

      const x0 = (p0x - ox) * invCell;
      const y0 = (p0y - oy) * invCell;
      const z0 = (p0z - oz) * invCell;
      const x1 = (p1[0] - ox) * invCell;
      const y1 = (p1[1] - oy) * invCell;
      const z1 = (p1[2] - oz) * invCell;

      let cx = Math.floor(x0);
      let cy = Math.floor(y0);
      let cz = Math.floor(z0);
      const endX = Math.floor(x1);
      const endY = Math.floor(y1);
      const endZ = Math.floor(z1);

      const sdx = x1 - x0;
      const sdy = y1 - y0;
      const sdz = z1 - z0;
      const stepX = sdx > 0 ? 1 : sdx < 0 ? -1 : 0;
      const stepY = sdy > 0 ? 1 : sdy < 0 ? -1 : 0;
      const stepZ = sdz > 0 ? 1 : sdz < 0 ? -1 : 0;
      const tDeltaX = stepX !== 0 ? Math.abs(1 / sdx) : Infinity;
      const tDeltaY = stepY !== 0 ? Math.abs(1 / sdy) : Infinity;
      const tDeltaZ = stepZ !== 0 ? Math.abs(1 / sdz) : Infinity;
      let tMaxX =
        stepX > 0
          ? (cx + 1 - x0) * tDeltaX
          : stepX < 0
            ? (x0 - cx) * tDeltaX
            : Infinity;
      let tMaxY =
        stepY > 0
          ? (cy + 1 - y0) * tDeltaY
          : stepY < 0
            ? (y0 - cy) * tDeltaY
            : Infinity;
      let tMaxZ =
        stepZ > 0
          ? (cz + 1 - z0) * tDeltaZ
          : stepZ < 0
            ? (z0 - cz) * tDeltaZ
            : Infinity;

      let bestV = null;
      let bestScore = Infinity;

      for (let steps = 0; steps < 96; steps++) {
        const bucket = grid.get(cx | (cy << 10) | (cz << 20));
        if (bucket) {
          for (let i = 0; i < bucket.length; i++) {
            const v = bucket[i];
            const vx = v[0],
              vy = v[1],
              vz = v[2];
            const t =
              ((vx - p0x) * dx + (vy - p0y) * dy + (vz - p0z) * dz) / lenSq;
            if (t <= 1e-4 || t >= 1 - 1e-4) continue;
            const rx = vx - (p0x + dx * t);
            const ry = vy - (p0y + dy * t);
            const rz = vz - (p0z + dz * t);
            if (rx * rx + ry * ry + rz * rz <= epsSq) {
              const score = Math.abs(t - 0.5);
              if (score < bestScore) {
                bestScore = score;
                bestV = v;
              }
            }
          }
        }
        if (cx === endX && cy === endY && cz === endZ) break;
        if (tMaxX <= tMaxY && tMaxX <= tMaxZ) {
          if (tMaxX > 1 + 1e-6) break;
          cx += stepX;
          tMaxX += tDeltaX;
        } else if (tMaxY <= tMaxZ) {
          if (tMaxY > 1 + 1e-6) break;
          cy += stepY;
          tMaxY += tDeltaY;
        } else {
          if (tMaxZ > 1 + 1e-6) break;
          cz += stepZ;
          tMaxZ += tDeltaZ;
        }
      }
      return bestV;
    };
  }

  const outPolys = [];
  const queue = new Array(tris.length);
  for (let i = 0; i < tris.length; i++) {
    const t = tris[i];
    queue[i] = {
      vertices: t.vertices,
      normal: t.normal,
      material: t.material,
      depth: 0,
    };
  }

  while (queue.length > 0) {
    const item = queue.pop();
    const [a, b, c] = item.vertices;
    if (item.depth < 16) {
      const mAB = findEdgeMidpoint(a, b);
      if (mAB) {
        queue.push({
          vertices: [a, mAB, c],
          normal: item.normal,
          material: item.material,
          depth: item.depth + 1,
        });
        queue.push({
          vertices: [mAB, b, c],
          normal: item.normal,
          material: item.material,
          depth: item.depth + 1,
        });
        continue;
      }
      const mBC = findEdgeMidpoint(b, c);
      if (mBC) {
        queue.push({
          vertices: [a, b, mBC],
          normal: item.normal,
          material: item.material,
          depth: item.depth + 1,
        });
        queue.push({
          vertices: [a, mBC, c],
          normal: item.normal,
          material: item.material,
          depth: item.depth + 1,
        });
        continue;
      }
      const mCA = findEdgeMidpoint(c, a);
      if (mCA) {
        queue.push({
          vertices: [a, b, mCA],
          normal: item.normal,
          material: item.material,
          depth: item.depth + 1,
        });
        queue.push({
          vertices: [mCA, b, c],
          normal: item.normal,
          material: item.material,
          depth: item.depth + 1,
        });
        continue;
      }
    }
    if (polygonArea(item.vertices) > 1e-10) {
      outPolys.push({
        vertices: item.vertices,
        normal: item.normal,
        material: item.material,
      });
    }
  }
  return { polygons: outPolys, material: mesh.material };
}
