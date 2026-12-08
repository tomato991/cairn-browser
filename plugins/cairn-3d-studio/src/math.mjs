// Float64 3D math primitives: Vec3, Mat4 (column-major), Plane, AABB, and winding helpers.

export const EPS = 1e-5;

export const COPLANAR = 0;
export const FRONT = 1;
export const BACK = 2;
export const SPANNING = 3;

/** Construct a 3D vector as a plain 3-element number array. */
export function vec3(x = 0, y = 0, z = 0) {
  return [Number(x), Number(y), Number(z)];
}

/** Normalize [x,y,z] or {x,y,z} input into a 3-element vector. */
export function toVec3(v, fallback = [0, 0, 0]) {
  if (v === undefined || v === null) return [...fallback];
  if (Array.isArray(v) || ArrayBuffer.isView(v)) {
    if (v.length < 3)
      throw new RangeError("Expected 3D vector with 3 components");
    const out = [Number(v[0]), Number(v[1]), Number(v[2])];
    if (!out.every(Number.isFinite))
      throw new RangeError("Vector components must be finite");
    return out;
  }
  if (typeof v === "object") {
    const out = [Number(v.x ?? 0), Number(v.y ?? 0), Number(v.z ?? 0)];
    if (!out.every(Number.isFinite))
      throw new RangeError("Vector components must be finite");
    return out;
  }
  throw new TypeError("Invalid 3D vector");
}

export function add3(a, b) {
  return [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
}

export function sub3(a, b) {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

export function scale3(a, s) {
  return [a[0] * s, a[1] * s, a[2] * s];
}

export function neg3(a) {
  return [-a[0], -a[1], -a[2]];
}

export function dot3(a, b) {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

export function cross3(a, b) {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}

export function lenSq3(a) {
  return a[0] * a[0] + a[1] * a[1] + a[2] * a[2];
}

export function len3(a) {
  return Math.hypot(a[0], a[1], a[2]);
}

export function norm3(a) {
  const l = Math.hypot(a[0], a[1], a[2]);
  if (l <= 1e-12) return [0, 0, 0];
  return [a[0] / l, a[1] / l, a[2] / l];
}

export function lerp3(a, b, t) {
  return [
    a[0] + (b[0] - a[0]) * t,
    a[1] + (b[1] - a[1]) * t,
    a[2] + (b[2] - a[2]) * t,
  ];
}

export function dist3(a, b) {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

export function approxEq3(a, b, eps = EPS) {
  return (
    Math.abs(a[0] - b[0]) <= eps &&
    Math.abs(a[1] - b[1]) <= eps &&
    Math.abs(a[2] - b[2]) <= eps
  );
}

/** Return a column-major Float64Array 4x4 identity matrix. */
export function mat4Identity() {
  const m = new Float64Array(16);
  m[0] = 1;
  m[5] = 1;
  m[10] = 1;
  m[15] = 1;
  return m;
}

/** Multiply two column-major 4x4 matrices (a * b). */
export function mat4Multiply(a, b) {
  const out = new Float64Array(16);
  for (let col = 0; col < 4; col++) {
    const b0 = b[col * 4];
    const b1 = b[col * 4 + 1];
    const b2 = b[col * 4 + 2];
    const b3 = b[col * 4 + 3];
    out[col * 4] = a[0] * b0 + a[4] * b1 + a[8] * b2 + a[12] * b3;
    out[col * 4 + 1] = a[1] * b0 + a[5] * b1 + a[9] * b2 + a[13] * b3;
    out[col * 4 + 2] = a[2] * b0 + a[6] * b1 + a[10] * b2 + a[14] * b3;
    out[col * 4 + 3] = a[3] * b0 + a[7] * b1 + a[11] * b2 + a[15] * b3;
  }
  return out;
}

export function mat4Translate(x, y, z) {
  const m = mat4Identity();
  m[12] = x;
  m[13] = y;
  m[14] = z;
  return m;
}

export function mat4Scale(sx, sy, sz) {
  const m = new Float64Array(16);
  m[0] = sx;
  m[5] = sy;
  m[10] = sz;
  m[15] = 1;
  return m;
}

export function mat4RotateX(rad) {
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  const m = mat4Identity();
  m[5] = c;
  m[6] = s;
  m[9] = -s;
  m[10] = c;
  return m;
}

export function mat4RotateY(rad) {
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  const m = mat4Identity();
  m[0] = c;
  m[2] = -s;
  m[8] = s;
  m[10] = c;
  return m;
}

export function mat4RotateZ(rad) {
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  const m = mat4Identity();
  m[0] = c;
  m[1] = s;
  m[4] = -s;
  m[5] = c;
  return m;
}

/** Compose intrinsic/extrinsic XYZ rotation: Rz * Ry * Rx. */
export function mat4RotateXYZ(rx = 0, ry = 0, rz = 0) {
  return mat4Multiply(
    mat4RotateZ(rz),
    mat4Multiply(mat4RotateY(ry), mat4RotateX(rx)),
  );
}

/** Build column-major TRS matrix from { position, rotation, rotationDeg, scale }. */
export function mat4FromTransform(transform = {}) {
  const pos = toVec3(transform.position, [0, 0, 0]);
  const scale = toVec3(transform.scale, [1, 1, 1]);
  let rot = [0, 0, 0];
  if (transform.rotation !== undefined) {
    rot = toVec3(transform.rotation, [0, 0, 0]);
  } else if (transform.rotationDeg !== undefined) {
    const deg = toVec3(transform.rotationDeg, [0, 0, 0]);
    const k = Math.PI / 180;
    rot = [deg[0] * k, deg[1] * k, deg[2] * k];
  }
  const t = mat4Translate(pos[0], pos[1], pos[2]);
  const r = mat4RotateXYZ(rot[0], rot[1], rot[2]);
  const s = mat4Scale(scale[0], scale[1], scale[2]);
  return mat4Multiply(t, mat4Multiply(r, s));
}

/** Determinant of the upper-left 3x3 linear submatrix. */
export function mat4Det3(m) {
  const a00 = m[0],
    a01 = m[4],
    a02 = m[8];
  const a10 = m[1],
    a11 = m[5],
    a12 = m[9];
  const a20 = m[2],
    a21 = m[6],
    a22 = m[10];
  return (
    a00 * (a11 * a22 - a12 * a21) -
    a01 * (a10 * a22 - a12 * a20) +
    a02 * (a10 * a21 - a11 * a20)
  );
}

/** Transform a 3D point with a column-major 4x4 matrix. */
export function transformPoint(m, p) {
  const x = p[0],
    y = p[1],
    z = p[2];
  const w = m[3] * x + m[7] * y + m[11] * z + m[15];
  const invW = Math.abs(w) > 1e-12 ? 1 / w : 1;
  return [
    (m[0] * x + m[4] * y + m[8] * z + m[12]) * invW,
    (m[1] * x + m[5] * y + m[9] * z + m[13]) * invW,
    (m[2] * x + m[6] * y + m[10] * z + m[14]) * invW,
  ];
}

/** Transform a unit normal using the inverse-transpose of the upper 3x3 submatrix. */
export function transformNormal(m, n) {
  const a00 = m[0],
    a01 = m[4],
    a02 = m[8];
  const a10 = m[1],
    a11 = m[5],
    a12 = m[9];
  const a20 = m[2],
    a21 = m[6],
    a22 = m[10];

  const c00 = a11 * a22 - a12 * a21;
  const c01 = -(a10 * a22 - a12 * a20);
  const c02 = a10 * a21 - a11 * a20;
  const c10 = -(a01 * a22 - a02 * a21);
  const c11 = a00 * a22 - a02 * a20;
  const c12 = -(a00 * a21 - a01 * a20);
  const c20 = a01 * a12 - a02 * a11;
  const c21 = -(a00 * a12 - a02 * a10);
  const c22 = a00 * a11 - a01 * a10;

  const det = a00 * c00 + a01 * c01 + a02 * c02;
  if (Math.abs(det) <= 1e-15) return norm3(n);
  const sign = det < 0 ? -1 : 1;
  return norm3([
    sign * (c00 * n[0] + c01 * n[1] + c02 * n[2]),
    sign * (c10 * n[0] + c11 * n[1] + c12 * n[2]),
    sign * (c20 * n[0] + c21 * n[1] + c22 * n[2]),
  ]);
}

/** Compute Newell polygon normal for robust CCW winding evaluation. */
export function polygonNormal(vertices) {
  let nx = 0;
  let ny = 0;
  let nz = 0;
  const n = vertices.length;
  for (let i = 0; i < n; i++) {
    const cur = vertices[i];
    const nxt = vertices[(i + 1) % n];
    nx += (cur[1] - nxt[1]) * (cur[2] + nxt[2]);
    ny += (cur[2] - nxt[2]) * (cur[0] + nxt[0]);
    nz += (cur[0] - nxt[0]) * (cur[1] + nxt[1]);
  }
  return norm3([nx, ny, nz]);
}

/** Compute polygon area magnitude from Newell vector. */
export function polygonArea(vertices) {
  let nx = 0;
  let ny = 0;
  let nz = 0;
  const n = vertices.length;
  for (let i = 0; i < n; i++) {
    const cur = vertices[i];
    const nxt = vertices[(i + 1) % n];
    nx += (cur[1] - nxt[1]) * (cur[2] + nxt[2]);
    ny += (cur[2] - nxt[2]) * (cur[0] + nxt[0]);
    nz += (cur[0] - nxt[0]) * (cur[1] + nxt[1]);
  }
  return 0.5 * Math.hypot(nx, ny, nz);
}

/** Ensure polygon vertex order matches expected outward normal. */
export function ensureOutwardWinding(vertices, expectedNormal) {
  const n = polygonNormal(vertices);
  if (dot3(n, expectedNormal) < 0) {
    return [...vertices].reverse();
  }
  return vertices;
}

/** Construct a plane { normal, w } from three non-collinear points. */
export function planeFromPoints(a, b, c) {
  const n = norm3(cross3(sub3(b, a), sub3(c, a)));
  if (lenSq3(n) <= 1e-12) return null;
  return { normal: n, w: dot3(n, a) };
}

export function planeFlip(plane) {
  return { normal: neg3(plane.normal), w: -plane.w };
}

export function classifyPoint(plane, point, eps = EPS) {
  const t = dot3(plane.normal, point) - plane.w;
  if (t < -eps) return BACK;
  if (t > eps) return FRONT;
  return COPLANAR;
}

/** Clean consecutive duplicate vertices from a polygon ring. */
function dedupRing(verts, eps = 1e-7) {
  const epsSq = eps * eps;
  const out = [];
  for (let i = 0; i < verts.length; i++) {
    const v = verts[i];
    if (out.length === 0) {
      out.push(v);
    } else {
      const prev = out[out.length - 1];
      const dx = prev[0] - v[0];
      const dy = prev[1] - v[1];
      const dz = prev[2] - v[2];
      if (dx * dx + dy * dy + dz * dz > epsSq) {
        out.push(v);
      }
    }
  }
  if (out.length > 1) {
    const first = out[0];
    const last = out[out.length - 1];
    const dx = first[0] - last[0];
    const dy = first[1] - last[1];
    const dz = first[2] - last[2];
    if (dx * dx + dy * dy + dz * dz <= epsSq) {
      out.pop();
    }
  }
  return out;
}

/**
 * Split a convex polygon by a plane into coplanarFront, coplanarBack, front, and back lists.
 * Preserves polygon material metadata.
 */
export function splitPolygon(
  plane,
  polygon,
  coplanarFront,
  coplanarBack,
  front,
  back,
  eps = EPS,
) {
  const verts = polygon.vertices;
  const len = verts.length;
  const pn = plane.normal;
  const nx = pn[0];
  const ny = pn[1];
  const nz = pn[2];
  const pw = plane.w;

  let polygonType = 0;
  for (let i = 0; i < len; i++) {
    const v = verts[i];
    const t = nx * v[0] + ny * v[1] + nz * v[2] - pw;
    polygonType |= t < -eps ? BACK : t > eps ? FRONT : COPLANAR;
  }

  switch (polygonType) {
    case COPLANAR:
      if (dot3(pn, polygon.normal) > 0) {
        coplanarFront.push(polygon);
      } else {
        coplanarBack.push(polygon);
      }
      break;
    case FRONT:
      front.push(polygon);
      break;
    case BACK:
      back.push(polygon);
      break;
    case SPANNING: {
      const f = [];
      const b = [];
      for (let i = 0; i < len; i++) {
        const j = i + 1 < len ? i + 1 : 0;
        const vi = verts[i];
        const vj = verts[j];
        const di = nx * vi[0] + ny * vi[1] + nz * vi[2] - pw;
        const dj = nx * vj[0] + ny * vj[1] + nz * vj[2] - pw;
        const ti = di < -eps ? BACK : di > eps ? FRONT : COPLANAR;
        const tj = dj < -eps ? BACK : dj > eps ? FRONT : COPLANAR;
        if (ti !== BACK) f.push(vi);
        if (ti !== FRONT) b.push(vi);
        if ((ti | tj) === SPANNING) {
          const denom =
            nx * (vj[0] - vi[0]) + ny * (vj[1] - vi[1]) + nz * (vj[2] - vi[2]);
          const t = Math.abs(denom) > 1e-12 ? -di / denom : 0.5;
          const clampedT = t < 0 ? 0 : t > 1 ? 1 : t;
          const v = [
            vi[0] + (vj[0] - vi[0]) * clampedT,
            vi[1] + (vj[1] - vi[1]) * clampedT,
            vi[2] + (vj[2] - vi[2]) * clampedT,
          ];
          f.push(v);
          b.push(v);
        }
      }
      const fClean = dedupRing(f);
      const bClean = dedupRing(b);
      if (fClean.length >= 3 && polygonArea(fClean) > 1e-10) {
        front.push({
          vertices: fClean,
          normal: polygon.normal,
          material: polygon.material,
        });
      }
      if (bClean.length >= 3 && polygonArea(bClean) > 1e-10) {
        back.push({
          vertices: bClean,
          normal: polygon.normal,
          material: polygon.material,
        });
      }
      break;
    }
  }
}

export function emptyAabb() {
  return {
    min: [Infinity, Infinity, Infinity],
    max: [-Infinity, -Infinity, -Infinity],
  };
}

export function expandAabbPoint(box, p) {
  if (p[0] < box.min[0]) box.min[0] = p[0];
  if (p[1] < box.min[1]) box.min[1] = p[1];
  if (p[2] < box.min[2]) box.min[2] = p[2];
  if (p[0] > box.max[0]) box.max[0] = p[0];
  if (p[1] > box.max[1]) box.max[1] = p[1];
  if (p[2] > box.max[2]) box.max[2] = p[2];
  return box;
}

export function mergeAabb(a, b) {
  if (!Number.isFinite(a.min[0])) return { min: [...b.min], max: [...b.max] };
  if (!Number.isFinite(b.min[0])) return { min: [...a.min], max: [...a.max] };
  return {
    min: [
      Math.min(a.min[0], b.min[0]),
      Math.min(a.min[1], b.min[1]),
      Math.min(a.min[2], b.min[2]),
    ],
    max: [
      Math.max(a.max[0], b.max[0]),
      Math.max(a.max[1], b.max[1]),
      Math.max(a.max[2], b.max[2]),
    ],
  };
}

export function aabbSize(box) {
  if (!Number.isFinite(box.min[0])) return [0, 0, 0];
  return [
    box.max[0] - box.min[0],
    box.max[1] - box.min[1],
    box.max[2] - box.min[2],
  ];
}

export function aabbCenter(box) {
  if (!Number.isFinite(box.min[0])) return [0, 0, 0];
  return [
    0.5 * (box.min[0] + box.max[0]),
    0.5 * (box.min[1] + box.max[1]),
    0.5 * (box.min[2] + box.max[2]),
  ];
}
