import test from "node:test";
import assert from "node:assert/strict";

import {
  BSPNode,
  computeAabb,
  computeManifoldStats,
  computeSignedVolume,
  csgIntersect,
  csgSubtract,
  csgUnion,
  transformMesh,
  weldTJunctions,
} from "../src/csg.mjs";
import {
  createBox,
  createCone,
  createCylinder,
  createExtrude,
} from "../src/primitives.mjs";
import { exportGlb, exportObj, exportStl } from "../src/exporters.mjs";
import { createPreviewServer } from "../src/preview-server.mjs";
import { StudioScene, loadDemoScene } from "../src/scene.mjs";

function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function clonePolygonsForRef(mesh) {
  return mesh.polygons.map((p) => ({
    vertices: p.vertices.map((v) => [v[0], v[1], v[2]]),
    normal: [p.normal[0], p.normal[1], p.normal[2]],
    material: p.material,
  }));
}

function refCsg(op, meshA, meshB) {
  const a = new BSPNode(clonePolygonsForRef(meshA));
  const b = new BSPNode(clonePolygonsForRef(meshB));
  if (op === "union") {
    a.clipTo(b);
    b.clipTo(a);
    b.invert();
    b.clipTo(a);
    b.invert();
    a.build(b.allPolygons());
    return { polygons: a.allPolygons(), material: meshA.material };
  }
  if (op === "subtract") {
    a.invert();
    a.clipTo(b);
    b.clipTo(a);
    b.invert();
    b.clipTo(a);
    b.invert();
    a.build(b.allPolygons());
    a.invert();
    return { polygons: a.allPolygons(), material: meshA.material };
  }
  a.invert();
  b.clipTo(a);
  b.invert();
  a.clipTo(b);
  b.clipTo(a);
  a.build(b.allPolygons());
  a.invert();
  return { polygons: a.allPolygons(), material: meshA.material };
}

function buildRandomSolid(rng, kindIdx) {
  const kind = kindIdx % 4;
  if (kind === 0) {
    return createBox({
      width: 0.8 + rng() * 1.4,
      height: 0.8 + rng() * 1.4,
      depth: 0.8 + rng() * 1.4,
    });
  }
  if (kind === 1) {
    return createCylinder({
      radius: 0.35 + rng() * 0.45,
      height: 0.9 + rng() * 1.4,
      radialSegments: 8 + Math.floor(rng() * 5) * 2,
    });
  }
  if (kind === 2) {
    return createCone({
      radius: 0.4 + rng() * 0.45,
      height: 0.9 + rng() * 1.4,
      radialSegments: 8 + Math.floor(rng() * 5) * 2,
    });
  }
  return createExtrude({
    polygon: [
      [-0.6, -0.6],
      [0.6, -0.6],
      [0.6, 0.0],
      [0.0, 0.0],
      [0.0, 0.6],
      [-0.6, 0.6],
    ],
    height: 0.8 + rng() * 0.8,
  });
}

function assertAabbClose(actual, expected, label) {
  for (let i = 0; i < 3; i++) {
    assert.ok(
      Math.abs(actual.min[i] - expected.min[i]) < 1e-4,
      `${label} min[${i}] mismatch: ${actual.min[i]} vs ${expected.min[i]}`,
    );
    assert.ok(
      Math.abs(actual.max[i] - expected.max[i]) < 1e-4,
      `${label} max[${i}] mismatch: ${actual.max[i]} vs ${expected.max[i]}`,
    );
  }
}

test("seeded 50-case CSG property suite verifies watertightness and reference equivalence", () => {
  const rng = mulberry32(0xc4123d50);
  const ops = [
    ["union", csgUnion],
    ["subtract", csgSubtract],
    ["intersect", csgIntersect],
  ];

  for (let i = 0; i < 50; i++) {
    const regime = i % 3; // 0: overlapping, 1: disjoint, 2: grazing
    let meshA;
    let meshB;

    if (regime === 0) {
      meshA = transformMesh(buildRandomSolid(rng, i), {
        position: [(rng() - 0.5) * 0.3, (rng() - 0.5) * 0.3, 0],
        rotation: [0, rng() * Math.PI * 0.25, 0],
      });
      meshB = transformMesh(buildRandomSolid(rng, i + 1), {
        position: [0.35 + (rng() - 0.5) * 0.3, (rng() - 0.5) * 0.25, 0],
      });
    } else if (regime === 1) {
      meshA = transformMesh(buildRandomSolid(rng, i), {
        position: [-2.8 - rng() * 0.6, 0, 0],
      });
      meshB = transformMesh(buildRandomSolid(rng, i + 2), {
        position: [2.8 + rng() * 0.6, 0, 0],
      });
    } else {
      // Grazing: two axis-aligned boxes sharing exactly the x = wA / 2 face
      const wA = 0.8 + rng() * 0.8;
      const wB = 0.8 + rng() * 0.8;
      const h = 0.8 + rng() * 0.8;
      const d = 0.8 + rng() * 0.8;
      meshA = createBox({ width: wA, height: h, depth: d });
      meshB = transformMesh(
        createBox({ width: wB, height: h * 0.8, depth: d * 0.8 }),
        { position: [0.5 * (wA + wB), 0, 0] },
      );
    }

    const [opName, opFn] = ops[i % ops.length];
    const actualRaw = opFn(meshA, meshB);
    const refRaw = refCsg(opName, meshA, meshB);

    const actual = actualRaw.polygons.length > 0 ? weldTJunctions(actualRaw) : actualRaw;
    const ref = refRaw.polygons.length > 0 ? weldTJunctions(refRaw) : refRaw;

    const refVol = ref.polygons.length > 0 ? computeSignedVolume(ref) : 0;
    const actVol = actual.polygons.length > 0 ? computeSignedVolume(actual) : 0;

    assert.ok(
      Math.abs(actVol - refVol) < 1e-4,
      `case ${i} (${opName}, regime=${regime}) volume mismatch: ${actVol} vs ${refVol}`,
    );

    if (ref.polygons.length === 0 || refVol <= 1e-7) {
      assert.ok(
        actVol <= 1e-7,
        `case ${i} (${opName}, regime=${regime}) expected empty/zero-volume result`,
      );
      continue;
    }

    const stats = computeManifoldStats(actual);
    assert.equal(
      stats.boundaryEdges,
      0,
      `case ${i} (${opName}, regime=${regime}) open/boundary edges=${stats.boundaryEdges}`,
    );
    assert.equal(
      stats.nonManifoldEdges,
      0,
      `case ${i} (${opName}, regime=${regime}) nonManifoldEdges=${stats.nonManifoldEdges}`,
    );
    assert.equal(
      stats.isWatertight,
      true,
      `case ${i} (${opName}, regime=${regime}) must be watertight`,
    );
    assert.ok(
      actVol > 0,
      `case ${i} (${opName}, regime=${regime}) signedVolume must be > 0`,
    );
    assertAabbClose(
      computeAabb(actual),
      computeAabb(ref),
      `case ${i} (${opName})`,
    );
  }
});

test("CSG broad-phase handles strictly nested solids identically to reference BSP", () => {
  const outer = createBox({ width: 4, height: 4, depth: 4 });
  const inner = createBox({ width: 1, height: 1, depth: 1 });

  const u = weldTJunctions(csgUnion(outer, inner));
  const s = weldTJunctions(csgSubtract(outer, inner));
  const i = weldTJunctions(csgIntersect(outer, inner));

  assert.ok(Math.abs(computeSignedVolume(u) - 64) < 1e-4);
  assert.ok(Math.abs(computeSignedVolume(s) - 63) < 1e-4);
  assert.ok(Math.abs(computeSignedVolume(i) - 1) < 1e-4);

  for (const [label, mesh] of [
    ["nested-union", u],
    ["nested-subtract", s],
    ["nested-intersect", i],
  ]) {
    const stats = computeManifoldStats(mesh);
    assert.equal(stats.boundaryEdges, 0, `${label} boundaryEdges`);
    assert.equal(stats.nonManifoldEdges, 0, `${label} nonManifoldEdges`);
    assert.equal(stats.isWatertight, true, `${label} isWatertight`);
  }
});

test("StudioScene caches snapshots and invalidates across every mutator", () => {
  const scene = loadDemoScene(new StudioScene());

  const inspect1 = scene.inspect();
  const inspect2 = scene.inspect();
  assert.equal(inspect1, inspect2);
  assert.equal(Object.isFrozen(inspect1), true);
  assert.throws(() => {
    inspect1.nodeCount = 999;
  }, TypeError);

  const world1 = scene.toWorldMeshes();
  const world2 = scene.toWorldMeshes();
  assert.equal(world1, world2);

  const local1 = scene.toLocalNodes();
  const local2 = scene.toLocalNodes();
  assert.equal(local1, local2);

  const glb1 = exportGlb(scene);
  const glb2 = exportGlb(scene);
  assert.equal(glb1, glb2);

  const stl1 = exportStl(scene);
  const stl2 = exportStl(scene);
  assert.equal(stl1, stl2);

  const obj1 = exportObj(scene);
  const obj2 = exportObj(scene);
  assert.equal(obj1, obj2);

  const assertInvalidated = (label, fn, { geometryChanged = true } = {}) => {
    const prevRev = scene.revision;
    const prevInspect = scene.inspect();
    const prevWorld = scene.toWorldMeshes();
    const prevLocal = scene.toLocalNodes();
    const prevGlb = exportGlb(scene);
    const prevStl = exportStl(scene);
    const prevObj = exportObj(scene);

    fn();

    assert.equal(
      scene.revision,
      prevRev + 1,
      `${label} must increment revision`,
    );
    assert.notEqual(
      scene.inspect(),
      prevInspect,
      `${label} must invalidate inspect cache`,
    );
    assert.notEqual(
      scene.toWorldMeshes(),
      prevWorld,
      `${label} must invalidate toWorldMeshes cache`,
    );
    assert.notEqual(
      scene.toLocalNodes(),
      prevLocal,
      `${label} must invalidate toLocalNodes cache`,
    );
    if (scene.nodes.size > 0) {
      const nextGlb = exportGlb(scene);
      const nextStl = exportStl(scene);
      const nextObj = exportObj(scene);
      assert.notEqual(nextGlb, prevGlb, `${label} must invalidate GLB cache`);
      assert.notEqual(nextStl, prevStl, `${label} must invalidate STL cache`);
      assert.equal(exportGlb(scene), nextGlb, `${label} re-caches GLB`);
      assert.equal(exportStl(scene), nextStl, `${label} re-caches STL`);
      assert.equal(exportObj(scene), nextObj, `${label} re-caches OBJ`);
      if (geometryChanged) {
        assert.notEqual(nextObj, prevObj, `${label} must update OBJ output`);
      }
    }
  };

  assertInvalidated("addPrimitive", () => {
    scene.addPrimitive("extra_box", "box", { width: 0.4, height: 0.4, depth: 0.4 });
  });
  assertInvalidated("addMesh", () => {
    scene.addMesh("raw_box", createBox({ width: 0.3, height: 0.3, depth: 0.3 }), {
      position: [1.5, 0, 0],
    });
  });
  assertInvalidated("setTransform", () => {
    scene.setTransform("extra_box", { position: [0.5, 0.2, 0] });
  });
  assertInvalidated(
    "setMaterial",
    () => {
      scene.setMaterial("extra_box", {
        metallicFactor: 0.5,
        roughnessFactor: 0.4,
      });
    },
    { geometryChanged: false },
  );
  assert.equal(
    scene.inspect().nodes.find((n) => n.id === "extra_box").material
      .metallicFactor,
    0.5,
  );
  assertInvalidated("booleanOp", () => {
    scene.booleanOp({
      id: "merged_extra",
      op: "union",
      targetId: "extra_box",
      toolId: "raw_box",
    });
  });
  assertInvalidated("removeNode", () => {
    scene.removeNode("merged_extra");
  });
  assertInvalidated("clear", () => {
    scene.clear();
  });

  assert.equal(scene.inspect().nodeCount, 0);
  assert.throws(() => exportGlb(scene), RangeError);
  assert.throws(() => exportStl(scene), RangeError);
  assert.throws(() => exportObj(scene), RangeError);
});

test("preview-server emits revision ETag and handles 304 Not Modified for /scene.json and /scene.glb", async () => {
  const scene = loadDemoScene(new StudioScene());
  const srv = await createPreviewServer({ scene });
  try {
    const expectedEtag = `"rev-${scene.revision}"`;

    for (const [pathname, contentType] of [
      ["/scene.json", "application/json; charset=utf-8"],
      ["/scene.glb", "model/gltf-binary"],
    ]) {
      const res200 = await fetch(`${srv.url}${pathname}`);
      assert.equal(res200.status, 200);
      assert.equal(res200.headers.get("content-type"), contentType);
      assert.equal(res200.headers.get("etag"), expectedEtag);
      assert.equal(res200.headers.get("cache-control"), "no-cache");
      const fullBody = Buffer.from(await res200.arrayBuffer());
      assert.ok(fullBody.byteLength > 0);

      const res304 = await fetch(`${srv.url}${pathname}`, {
        headers: { "If-None-Match": expectedEtag },
      });
      assert.equal(res304.status, 304);
      assert.equal(res304.headers.get("etag"), expectedEtag);
      assert.equal(res304.headers.get("cache-control"), "no-cache");
      const emptyBody = Buffer.from(await res304.arrayBuffer());
      assert.equal(emptyBody.byteLength, 0);

      const resWeak304 = await fetch(`${srv.url}${pathname}`, {
        headers: { "If-None-Match": `W/${expectedEtag}` },
      });
      assert.equal(resWeak304.status, 304);

      const resStale = await fetch(`${srv.url}${pathname}`, {
        headers: { "If-None-Match": '"rev-0"' },
      });
      assert.equal(resStale.status, 200);
    }

    // Mutate scene and verify stale ETag returns 200 with updated revision ETag
    scene.addPrimitive("probe_cube", "box", { width: 0.2, height: 0.2, depth: 0.2 });
    const nextEtag = `"rev-${scene.revision}"`;
    assert.notEqual(nextEtag, expectedEtag);

    for (const pathname of ["/scene.json", "/scene.glb"]) {
      const resUpdated = await fetch(`${srv.url}${pathname}`, {
        headers: { "If-None-Match": expectedEtag },
      });
      assert.equal(resUpdated.status, 200);
      assert.equal(resUpdated.headers.get("etag"), nextEtag);
      await resUpdated.arrayBuffer();

      const resNext304 = await fetch(`${srv.url}${pathname}`, {
        headers: { "If-None-Match": nextEtag },
      });
      assert.equal(resNext304.status, 304);
      assert.equal((await resNext304.arrayBuffer()).byteLength, 0);
    }
  } finally {
    await srv.close();
  }
});
