// Pure-JS BSP-tree Boolean CSG (union, subtract, intersect), tessellation, and manifold metrics.

import {
  EPS,
  cross3,
  dist3,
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

/** Boolean union of two closed meshes (A ∪ B). */
export function csgUnion(meshA, meshB) {
  validateMeshInput(meshA, "meshA");
  validateMeshInput(meshB, "meshB");
  const a = new BSPNode(meshA.polygons.map(clonePolygon));
  const b = new BSPNode(meshB.polygons.map(clonePolygon));
  a.clipTo(b);
  b.clipTo(a);
  b.invert();
  b.clipTo(a);
  b.invert();
  a.build(b.allPolygons());
  const polygons = a.allPolygons();
  assertPolygonBudget(polygons.length);
  return { polygons, material: meshA.material ?? meshB.material };
}

/** Boolean subtraction (A - B). */
export function csgSubtract(meshA, meshB) {
  validateMeshInput(meshA, "meshA");
  validateMeshInput(meshB, "meshB");
  const a = new BSPNode(meshA.polygons.map(clonePolygon));
  const b = new BSPNode(meshB.polygons.map(clonePolygon));
  a.invert();
  a.clipTo(b);
  b.clipTo(a);
  b.invert();
  b.clipTo(a);
  b.invert();
  a.build(b.allPolygons());
  a.invert();
  const polygons = a.allPolygons();
  assertPolygonBudget(polygons.length);
  return { polygons, material: meshA.material };
}

/** Boolean intersection (A ∩ B). */
export function csgIntersect(meshA, meshB) {
  validateMeshInput(meshA, "meshA");
  validateMeshInput(meshB, "meshB");
  const a = new BSPNode(meshA.polygons.map(clonePolygon));
  const b = new BSPNode(meshB.polygons.map(clonePolygon));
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

/** Compute exact signed volume of a closed mesh via divergence theorem. */
export function computeSignedVolume(mesh) {
  const tris = tessellateMesh(mesh);
  let sum = 0;
  for (const tri of tris) {
    const [a, b, c] = tri.vertices;
    sum += dot3(a, cross3(b, c));
  }
  return sum / 6;
}

function quantKey(v, scale = 1e4) {
  const x = Math.round(v[0] * scale) || 0;
  const y = Math.round(v[1] * scale) || 0;
  const z = Math.round(v[2] * scale) || 0;
  return `${x},${y},${z}`;
}

/**
 * Compute edge-manifold statistics on a tessellated mesh.
 * Quantizes vertices to 1e-4 to identify shared seams cleanly.
 */
export function computeManifoldStats(mesh) {
  const tris = tessellateMesh(mesh);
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
    const ids = tri.vertices.map(getVid);
    if (ids[0] === ids[1] || ids[1] === ids[2] || ids[2] === ids[0]) continue;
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
    polygonCount: mesh.polygons.length,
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

/** Weld T-junctions in a mesh by recursively bisecting triangle edges that pass through another vertex. */
export function weldTJunctions(mesh, eps = 1e-5) {
  const tris = tessellateMesh(mesh);
  if (tris.length === 0) return mesh;

  const uniqueVerts = [];
  const seen = new Map();
  for (const tri of tris) {
    for (const v of tri.vertices) {
      const key = quantKey(v, 1e5);
      if (!seen.has(key)) {
        seen.set(key, v);
        uniqueVerts.push(v);
      }
    }
  }

  const findEdgeMidpoint = (p0, p1) => {
    const dir = sub3(p1, p0);
    const lenSq = dot3(dir, dir);
    if (lenSq <= 1e-12) return null;
    const minX = Math.min(p0[0], p1[0]) - eps;
    const maxX = Math.max(p0[0], p1[0]) + eps;
    const minY = Math.min(p0[1], p1[1]) - eps;
    const maxY = Math.max(p0[1], p1[1]) + eps;
    const minZ = Math.min(p0[2], p1[2]) - eps;
    const maxZ = Math.max(p0[2], p1[2]) + eps;

    let bestV = null;
    let bestScore = Infinity;
    for (const v of uniqueVerts) {
      if (
        v[0] < minX ||
        v[0] > maxX ||
        v[1] < minY ||
        v[1] > maxY ||
        v[2] < minZ ||
        v[2] > maxZ
      ) {
        continue;
      }
      const t = dot3(sub3(v, p0), dir) / lenSq;
      if (t <= 1e-4 || t >= 1 - 1e-4) continue;
      const proj = [p0[0] + dir[0] * t, p0[1] + dir[1] * t, p0[2] + dir[2] * t];
      if (dist3(v, proj) <= eps) {
        const score = Math.abs(t - 0.5);
        if (score < bestScore) {
          bestScore = score;
          bestV = v;
        }
      }
    }
    return bestV;
  };

  const outPolys = [];
  const queue = tris.map((t) => ({
    vertices: t.vertices,
    normal: t.normal,
    material: t.material,
    depth: 0,
  }));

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
