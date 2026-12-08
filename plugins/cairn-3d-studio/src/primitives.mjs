// Pure-JS watertight manifold primitive builders with validated segment caps and PBR materials.

import {
  dot3,
  norm3,
  polygonArea,
  polygonNormal,
  sub3,
  vec3,
} from "./math.mjs";

export const MAX_RADIAL_SEGMENTS = 32;

const DEFAULT_MATERIAL = Object.freeze({
  name: "default",
  baseColorFactor: [0.72, 0.76, 0.82, 1.0],
  metallicFactor: 0.25,
  roughnessFactor: 0.45,
  emissiveFactor: [0, 0, 0],
});

function clamp01(value, fallback) {
  if (value === undefined || value === null) return fallback;
  const n = Number(value);
  if (!Number.isFinite(n))
    throw new RangeError("Material factor must be finite");
  return Math.max(0, Math.min(1, n));
}

function clampColor(arr, len, fallback) {
  if (arr === undefined || arr === null) return [...fallback];
  if (!Array.isArray(arr) || arr.length < len) {
    throw new RangeError(`Expected color array of length ${len}`);
  }
  const out = [];
  for (let i = 0; i < len; i++) {
    out.push(clamp01(arr[i], fallback[i]));
  }
  return out;
}

/** Normalize and validate a glTF-compatible PBR material descriptor. */
export function normalizeMaterial(mat = {}) {
  const src = mat ?? {};
  const baseColorFactor =
    src.baseColorFactor !== undefined
      ? src.baseColorFactor.length === 3
        ? [
            ...clampColor(
              src.baseColorFactor,
              3,
              DEFAULT_MATERIAL.baseColorFactor,
            ),
            1.0,
          ]
        : clampColor(src.baseColorFactor, 4, DEFAULT_MATERIAL.baseColorFactor)
      : [...DEFAULT_MATERIAL.baseColorFactor];
  return {
    name:
      typeof src.name === "string" && src.name.trim()
        ? src.name.trim()
        : DEFAULT_MATERIAL.name,
    baseColorFactor,
    metallicFactor: clamp01(
      src.metallicFactor,
      DEFAULT_MATERIAL.metallicFactor,
    ),
    roughnessFactor: clamp01(
      src.roughnessFactor,
      DEFAULT_MATERIAL.roughnessFactor,
    ),
    emissiveFactor: clampColor(
      src.emissiveFactor,
      3,
      DEFAULT_MATERIAL.emissiveFactor,
    ),
  };
}

/** Validate radial/latitudinal segment count against MAX_RADIAL_SEGMENTS. */
export function validateSegments(
  value,
  defaultValue,
  min = 3,
  max = MAX_RADIAL_SEGMENTS,
) {
  const raw = value === undefined || value === null ? defaultValue : value;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new RangeError(
      `segments must be an integer between ${min} and ${max} (received ${raw})`,
    );
  }
  return n;
}

function requirePositive(value, name) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) {
    throw new RangeError(`${name} must be a positive finite number`);
  }
  return n;
}

function makePolygon(vertices, material, expectedNormal) {
  const computed = polygonNormal(vertices);
  const oriented =
    expectedNormal && dot3(computed, expectedNormal) < 0
      ? [...vertices].reverse()
      : vertices;
  const normal = expectedNormal ? polygonNormal(oriented) : computed;
  return {
    vertices: oriented,
    normal,
    material,
  };
}

/** Build an axis-aligned box centered at the origin. */
export function createBox(params = {}, materialInput = undefined) {
  const width = requirePositive(params.width ?? params.size?.[0] ?? 1, "width");
  const height = requirePositive(
    params.height ?? params.size?.[1] ?? 1,
    "height",
  );
  const depth = requirePositive(params.depth ?? params.size?.[2] ?? 1, "depth");
  const material = normalizeMaterial(materialInput ?? params.material);

  const hx = width * 0.5;
  const hy = height * 0.5;
  const hz = depth * 0.5;

  const corners = [
    vec3(-hx, -hy, -hz), // 0: L B Back
    vec3(hx, -hy, -hz), // 1: R B Back
    vec3(hx, hy, -hz), // 2: R T Back
    vec3(-hx, hy, -hz), // 3: L T Back
    vec3(-hx, -hy, hz), // 4: L B Front
    vec3(hx, -hy, hz), // 5: R B Front
    vec3(hx, hy, hz), // 6: R T Front
    vec3(-hx, hy, hz), // 7: L T Front
  ];

  const faces = [
    { idx: [4, 5, 6, 7], n: [0, 0, 1] }, // +Z
    { idx: [1, 0, 3, 2], n: [0, 0, -1] }, // -Z
    { idx: [5, 1, 2, 6], n: [1, 0, 0] }, // +X
    { idx: [0, 4, 7, 3], n: [-1, 0, 0] }, // -X
    { idx: [7, 6, 2, 3], n: [0, 1, 0] }, // +Y
    { idx: [0, 1, 5, 4], n: [0, -1, 0] }, // -Y
  ];

  const polygons = faces.map((f) =>
    makePolygon(
      f.idx.map((i) => corners[i]),
      material,
      f.n,
    ),
  );
  return { polygons, material, kind: "box" };
}

/** Build a watertight UV sphere centered at the origin. */
export function createSphere(params = {}, materialInput = undefined) {
  const radius = requirePositive(params.radius ?? 0.5, "radius");
  const widthSegments = validateSegments(
    params.widthSegments ?? params.segments,
    16,
    4,
  );
  const heightSegments = validateSegments(
    params.heightSegments ??
      params.rings ??
      Math.min(
        MAX_RADIAL_SEGMENTS,
        Math.max(4, Math.floor(widthSegments * 0.75)),
      ),
    12,
    3,
  );
  const material = normalizeMaterial(materialInput ?? params.material);

  const rings = [];
  const southPole = vec3(0, -radius, 0);
  const northPole = vec3(0, radius, 0);

  for (let iy = 1; iy < heightSegments; iy++) {
    const phi = (iy / heightSegments) * Math.PI - Math.PI * 0.5;
    const y = radius * Math.sin(phi);
    const r = radius * Math.cos(phi);
    const ring = [];
    for (let ix = 0; ix < widthSegments; ix++) {
      const theta = (ix / widthSegments) * Math.PI * 2;
      ring.push(vec3(r * Math.cos(theta), y, -r * Math.sin(theta)));
    }
    rings.push(ring);
  }

  const polygons = [];
  // Bottom cap fan around south pole
  const bottomRing = rings[0];
  for (let ix = 0; ix < widthSegments; ix++) {
    const nxt = (ix + 1) % widthSegments;
    const verts = [southPole, bottomRing[nxt], bottomRing[ix]];
    polygons.push(makePolygon(verts, material, norm3(verts[1])));
  }

  // Middle quad bands
  for (let iy = 0; iy < rings.length - 1; iy++) {
    const r0 = rings[iy];
    const r1 = rings[iy + 1];
    for (let ix = 0; ix < widthSegments; ix++) {
      const nxt = (ix + 1) % widthSegments;
      const verts = [r0[ix], r0[nxt], r1[nxt], r1[ix]];
      const avg = norm3([
        r0[ix][0] + r0[nxt][0] + r1[nxt][0] + r1[ix][0],
        r0[ix][1] + r0[nxt][1] + r1[nxt][1] + r1[ix][1],
        r0[ix][2] + r0[nxt][2] + r1[nxt][2] + r1[ix][2],
      ]);
      polygons.push(makePolygon(verts, material, avg));
    }
  }

  // Top cap fan around north pole
  const topRing = rings[rings.length - 1];
  for (let ix = 0; ix < widthSegments; ix++) {
    const nxt = (ix + 1) % widthSegments;
    const verts = [topRing[ix], topRing[nxt], northPole];
    polygons.push(makePolygon(verts, material, norm3(verts[0])));
  }

  return { polygons, material, kind: "sphere" };
}

/** Build a watertight cylinder along the Y axis centered at the origin. */
export function createCylinder(params = {}, materialInput = undefined) {
  const radiusTop = requirePositive(
    params.radiusTop ?? params.radius ?? 0.5,
    "radiusTop",
  );
  const radiusBottom = requirePositive(
    params.radiusBottom ?? params.radius ?? 0.5,
    "radiusBottom",
  );
  const height = requirePositive(params.height ?? 1, "height");
  const radialSegments = validateSegments(
    params.radialSegments ?? params.segments,
    16,
    3,
  );
  const material = normalizeMaterial(materialInput ?? params.material);

  const hy = height * 0.5;
  const topCenter = vec3(0, hy, 0);
  const bottomCenter = vec3(0, -hy, 0);

  const topRing = [];
  const bottomRing = [];
  for (let i = 0; i < radialSegments; i++) {
    const theta = (i / radialSegments) * Math.PI * 2;
    const c = Math.cos(theta);
    const s = Math.sin(theta);
    topRing.push(vec3(radiusTop * c, hy, -radiusTop * s));
    bottomRing.push(vec3(radiusBottom * c, -hy, -radiusBottom * s));
  }

  const polygons = [];
  for (let i = 0; i < radialSegments; i++) {
    const nxt = (i + 1) % radialSegments;
    // Top cap triangle
    polygons.push(
      makePolygon([topCenter, topRing[i], topRing[nxt]], material, [0, 1, 0]),
    );
    // Bottom cap triangle
    polygons.push(
      makePolygon(
        [bottomCenter, bottomRing[nxt], bottomRing[i]],
        material,
        [0, -1, 0],
      ),
    );
    // Side quad
    const midOut = norm3([
      bottomRing[i][0] + bottomRing[nxt][0],
      0,
      bottomRing[i][2] + bottomRing[nxt][2],
    ]);
    polygons.push(
      makePolygon(
        [bottomRing[i], bottomRing[nxt], topRing[nxt], topRing[i]],
        material,
        midOut,
      ),
    );
  }

  return { polygons, material, kind: "cylinder" };
}

/** Build a watertight cone along the Y axis centered at the origin. */
export function createCone(params = {}, materialInput = undefined) {
  const radius = requirePositive(params.radius ?? 0.5, "radius");
  const height = requirePositive(params.height ?? 1, "height");
  const radialSegments = validateSegments(
    params.radialSegments ?? params.segments,
    16,
    3,
  );
  const material = normalizeMaterial(materialInput ?? params.material);

  const hy = height * 0.5;
  const apex = vec3(0, hy, 0);
  const bottomCenter = vec3(0, -hy, 0);
  const ring = [];
  for (let i = 0; i < radialSegments; i++) {
    const theta = (i / radialSegments) * Math.PI * 2;
    ring.push(vec3(radius * Math.cos(theta), -hy, -radius * Math.sin(theta)));
  }

  const polygons = [];
  for (let i = 0; i < radialSegments; i++) {
    const nxt = (i + 1) % radialSegments;
    polygons.push(
      makePolygon([bottomCenter, ring[nxt], ring[i]], material, [0, -1, 0]),
    );
    const sideHint = norm3([
      ring[i][0] + ring[nxt][0],
      radius / height,
      ring[i][2] + ring[nxt][2],
    ]);
    polygons.push(makePolygon([ring[i], ring[nxt], apex], material, sideHint));
  }

  return { polygons, material, kind: "cone" };
}

/** Build a watertight torus in the XY plane centered at the origin. */
export function createTorus(params = {}, materialInput = undefined) {
  const majorRadius = requirePositive(
    params.majorRadius ?? params.radius ?? 0.6,
    "majorRadius",
  );
  const minorRadius = requirePositive(
    params.minorRadius ?? params.tube ?? 0.18,
    "minorRadius",
  );
  if (minorRadius >= majorRadius) {
    throw new RangeError(
      "minorRadius must be strictly smaller than majorRadius",
    );
  }
  const radialSegments = validateSegments(
    params.radialSegments ?? params.segments,
    24,
    3,
  );
  const tubularSegments = validateSegments(
    params.tubularSegments ?? params.tubeSegments,
    12,
    3,
  );
  const material = normalizeMaterial(materialInput ?? params.material);

  const rings = [];
  for (let j = 0; j < radialSegments; j++) {
    const u = (j / radialSegments) * Math.PI * 2;
    const cu = Math.cos(u);
    const su = Math.sin(u);
    const ring = [];
    for (let i = 0; i < tubularSegments; i++) {
      const v = (i / tubularSegments) * Math.PI * 2;
      const cv = Math.cos(v);
      const sv = Math.sin(v);
      const r = majorRadius + minorRadius * cv;
      ring.push(vec3(r * cu, r * su, minorRadius * sv));
    }
    rings.push(ring);
  }

  const polygons = [];
  for (let j = 0; j < radialSegments; j++) {
    const jn = (j + 1) % radialSegments;
    const uMid = ((j + 0.5) / radialSegments) * Math.PI * 2;
    const ringCenter = [
      majorRadius * Math.cos(uMid),
      majorRadius * Math.sin(uMid),
      0,
    ];
    for (let i = 0; i < tubularSegments; i++) {
      const inxt = (i + 1) % tubularSegments;
      const v00 = rings[j][i];
      const v10 = rings[jn][i];
      const v11 = rings[jn][inxt];
      const v01 = rings[j][inxt];
      const quadCenter = [
        0.25 * (v00[0] + v10[0] + v11[0] + v01[0]),
        0.25 * (v00[1] + v10[1] + v11[1] + v01[1]),
        0.25 * (v00[2] + v10[2] + v11[2] + v01[2]),
      ];
      const outward = norm3(sub3(quadCenter, ringCenter));
      polygons.push(makePolygon([v00, v10, v11, v01], material, outward));
    }
  }

  return { polygons, material, kind: "torus" };
}

function signedArea2D(pts) {
  let area = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    area += a[0] * b[1] - b[0] * a[1];
  }
  return area * 0.5;
}

function pointInTri2D(p, a, b, c) {
  const c1 = (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]);
  const c2 = (c[0] - b[0]) * (p[1] - b[1]) - (c[1] - b[1]) * (p[0] - b[0]);
  const c3 = (a[0] - c[0]) * (p[1] - c[1]) - (a[1] - c[1]) * (p[0] - c[0]);
  return c1 >= -1e-9 && c2 >= -1e-9 && c3 >= -1e-9;
}

/** Ear-clipping triangulator for simple CCW 2D polygons. */
function triangulate2D(pts) {
  const indices = pts.map((_, i) => i);
  const tris = [];
  let guard = 0;
  const maxIter = pts.length * pts.length + 10;
  while (indices.length > 3 && guard++ < maxIter) {
    let clipped = false;
    for (let k = 0; k < indices.length; k++) {
      const i0 = indices[(k - 1 + indices.length) % indices.length];
      const i1 = indices[k];
      const i2 = indices[(k + 1) % indices.length];
      const a = pts[i0];
      const b = pts[i1];
      const c = pts[i2];
      const cross =
        (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
      if (cross <= 1e-10) continue;
      let contains = false;
      for (let m = 0; m < indices.length; m++) {
        const im = indices[m];
        if (im === i0 || im === i1 || im === i2) continue;
        if (pointInTri2D(pts[im], a, b, c)) {
          contains = true;
          break;
        }
      }
      if (!contains) {
        tris.push([i0, i1, i2]);
        indices.splice(k, 1);
        clipped = true;
        break;
      }
    }
    if (!clipped) {
      throw new RangeError(
        "Failed to triangulate self-intersecting or degenerate 2D polygon",
      );
    }
  }
  if (indices.length === 3) {
    tris.push([indices[0], indices[1], indices[2]]);
  }
  return tris;
}

/** Extrude a simple 2D polygon along Z centered at the origin. */
export function createExtrude(params = {}, materialInput = undefined) {
  const rawPts = params.polygon ?? params.points;
  if (!Array.isArray(rawPts) || rawPts.length < 3) {
    throw new RangeError(
      "extrude requires a 2D polygon with at least 3 points",
    );
  }
  const height = requirePositive(params.height ?? params.depth ?? 1, "height");
  const material = normalizeMaterial(materialInput ?? params.material);

  let pts = rawPts.map((p) => {
    const x = Number(Array.isArray(p) ? p[0] : p?.x);
    const y = Number(Array.isArray(p) ? p[1] : p?.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      throw new RangeError("2D polygon coordinates must be finite");
    }
    return [x, y];
  });
  const area = signedArea2D(pts);
  if (Math.abs(area) <= 1e-9) {
    throw new RangeError("2D polygon has zero area");
  }
  if (area < 0) {
    pts = [...pts].reverse();
  }

  const tris = triangulate2D(pts);
  const hz = height * 0.5;
  const topVerts = pts.map(([x, y]) => vec3(x, y, hz));
  const botVerts = pts.map(([x, y]) => vec3(x, y, -hz));

  const polygons = [];
  for (const [i0, i1, i2] of tris) {
    const topTri = [topVerts[i0], topVerts[i1], topVerts[i2]];
    if (polygonArea(topTri) > 1e-10) {
      polygons.push(makePolygon(topTri, material, [0, 0, 1]));
    }
    const botTri = [botVerts[i0], botVerts[i2], botVerts[i1]];
    if (polygonArea(botTri) > 1e-10) {
      polygons.push(makePolygon(botTri, material, [0, 0, -1]));
    }
  }

  for (let i = 0; i < pts.length; i++) {
    const nxt = (i + 1) % pts.length;
    const dx = pts[nxt][0] - pts[i][0];
    const dy = pts[nxt][1] - pts[i][1];
    const sideNormal = norm3([dy, -dx, 0]);
    polygons.push(
      makePolygon(
        [botVerts[i], botVerts[nxt], topVerts[nxt], topVerts[i]],
        material,
        sideNormal,
      ),
    );
  }

  return { polygons, material, kind: "extrude" };
}

/** Dispatch primitive creation by type name. */
export function buildPrimitive(type, params = {}, material = undefined) {
  switch (type) {
    case "box":
      return createBox(params, material);
    case "sphere":
      return createSphere(params, material);
    case "cylinder":
      return createCylinder(params, material);
    case "cone":
      return createCone(params, material);
    case "torus":
      return createTorus(params, material);
    case "extrude":
      return createExtrude(params, material);
    default:
      throw new RangeError(`Unsupported primitive type: ${type}`);
  }
}
