import test from "node:test";
import assert from "node:assert/strict";

import {
  MAX_RADIAL_SEGMENTS,
  buildPrimitive,
  createBox,
  createCone,
  createCylinder,
  createExtrude,
  createSphere,
  createTorus,
} from "../src/primitives.mjs";
import {
  MAX_POLYGONS,
  computeAabb,
  computeManifoldStats,
  computeSignedVolume,
  csgIntersect,
  csgSubtract,
  csgUnion,
  tessellateMesh,
  transformMesh,
  weldTJunctions,
} from "../src/csg.mjs";
import { exportGlb, exportObj, exportStl } from "../src/exporters.mjs";
import { StudioScene, loadDemoScene } from "../src/scene.mjs";

test("all 6 primitives build closed watertight manifolds with positive signed volume", () => {
  const cases = [
    ["box", { width: 2, height: 3, depth: 4 }, 24],
    [
      "sphere",
      { radius: 1, widthSegments: 16, heightSegments: 12 },
      (4 / 3) * Math.PI,
    ],
    [
      "cylinder",
      { radius: 0.5, height: 2, radialSegments: 24 },
      Math.PI * 0.25 * 2,
    ],
    [
      "cone",
      { radius: 0.6, height: 1.5, radialSegments: 24 },
      (1 / 3) * Math.PI * 0.36 * 1.5,
    ],
    [
      "torus",
      {
        majorRadius: 1,
        minorRadius: 0.25,
        radialSegments: 20,
        tubularSegments: 12,
      },
      2 * Math.PI * Math.PI * 1 * 0.0625,
    ],
    [
      "extrude",
      {
        // Concave L-shaped polygon: area = (2*2) - (1*1) = 3, height = 2 => volume = 6
        polygon: [
          [0, 0],
          [2, 0],
          [2, 1],
          [1, 1],
          [1, 2],
          [0, 2],
        ],
        height: 2,
      },
      6,
    ],
  ];

  for (const [type, params, expectedVol] of cases) {
    const mesh = buildPrimitive(type, params);
    const stats = computeManifoldStats(mesh);
    const vol = computeSignedVolume(mesh);

    assert.equal(
      stats.boundaryEdges,
      0,
      `${type} should have 0 boundary edges`,
    );
    assert.equal(
      stats.nonManifoldEdges,
      0,
      `${type} should have 0 non-manifold edges`,
    );
    assert.equal(stats.isWatertight, true, `${type} should be watertight`);
    assert.ok(vol > 0, `${type} signed volume must be positive`);
    const relErr = Math.abs(vol - expectedVol) / expectedVol;
    assert.ok(
      relErr < 0.08,
      `${type} volume ${vol} should approximate ${expectedVol} (relErr=${relErr})`,
    );
  }
});

test("primitive segment caps reject values outside [min, MAX_RADIAL_SEGMENTS]", () => {
  assert.equal(MAX_RADIAL_SEGMENTS, 32);
  assert.throws(() => createCylinder({ radialSegments: 33 }), RangeError);
  assert.throws(() => createCylinder({ radialSegments: 2 }), RangeError);
  assert.throws(() => createSphere({ widthSegments: 64 }), RangeError);
  assert.throws(() => createCone({ radialSegments: 0 }), RangeError);
  assert.throws(() => createTorus({ tubularSegments: 40 }), RangeError);
  assert.throws(() => createBox({ width: -1 }), RangeError);
  assert.throws(
    () =>
      createExtrude({
        polygon: [
          [0, 0],
          [1, 0],
        ],
        height: 1,
      }),
    RangeError,
  );
});

test("BSP CSG union, subtract, and intersect preserve exact volumes and manifoldness", () => {
  const boxA = createBox({ width: 2, height: 2, depth: 2 });
  const boxB = transformMesh(createBox({ width: 2, height: 2, depth: 2 }), {
    position: [1, 0, 0],
  });

  const u = weldTJunctions(csgUnion(boxA, boxB));
  const s = weldTJunctions(csgSubtract(boxA, boxB));
  const i = weldTJunctions(csgIntersect(boxA, boxB));

  assert.ok(Math.abs(computeSignedVolume(u) - 12.0) < 1e-4);
  assert.ok(Math.abs(computeSignedVolume(s) - 4.0) < 1e-4);
  assert.ok(Math.abs(computeSignedVolume(i) - 4.0) < 1e-4);

  for (const [label, res] of [
    ["union", u],
    ["subtract", s],
    ["intersect", i],
  ]) {
    const stats = computeManifoldStats(res);
    assert.equal(
      stats.boundaryEdges,
      0,
      `${label} should have 0 boundary edges`,
    );
    assert.equal(stats.isWatertight, true, `${label} should be watertight`);
  }

  // Box minus centered cylinder bore
  const cyl = createCylinder({ radius: 0.4, height: 3, radialSegments: 16 });
  const cylVol = computeSignedVolume(cyl) * (2 / 3); // height overlap inside 2x2x2 box is 2
  const drilled = weldTJunctions(csgSubtract(boxA, cyl));
  const drilledVol = computeSignedVolume(drilled);
  assert.ok(Math.abs(drilledVol - (8.0 - cylVol)) < 1e-3);
  assert.equal(computeManifoldStats(drilled).isWatertight, true);
});

test("CSG MAX_POLYGONS runaway protection throws clear error", () => {
  assert.equal(MAX_POLYGONS, 40_000);
  const hugePolyList = new Array(MAX_POLYGONS + 1).fill({
    vertices: [
      [0, 0, 0],
      [1, 0, 0],
      [0, 1, 0],
    ],
    normal: [0, 0, 1],
  });
  const small = createBox({ width: 1, height: 1, depth: 1 });
  assert.throws(
    () => csgUnion({ polygons: hugePolyList }, small),
    /MAX_POLYGONS/,
  );
});

test("loadDemoScene builds multi-material mechanical showcase assembly", () => {
  const scene = loadDemoScene();
  const info = scene.inspect();
  assert.equal(info.nodeCount, 4);
  assert.deepEqual(
    info.nodes.map((n) => n.id),
    ["mounting_plate", "seal_ring", "locator_pin", "clamp_collar"],
  );
  assert.ok(info.totalTriangles > 200);
  const plate = info.nodes.find((n) => n.id === "mounting_plate");
  assert.ok(plate.signedVolume > 0);
  assert.equal(plate.manifold.isWatertight, true);
  assert.ok(info.size[0] > 1.5 && info.size[1] > 0.5 && info.size[2] > 1.0);
});

test("exportGlb produces spec-compliant binary glTF 2.0 with exact bounds and 4B alignment", () => {
  const scene = loadDemoScene();
  const glb = exportGlb(scene);

  assert.ok(Buffer.isBuffer(glb));
  assert.equal(glb.readUInt32LE(0), 0x46546c67); // "glTF"
  assert.equal(glb.readUInt32LE(4), 2); // version 2
  assert.equal(glb.readUInt32LE(8), glb.byteLength);

  const jsonLen = glb.readUInt32LE(12);
  const jsonType = glb.readUInt32LE(16);
  assert.equal(jsonType, 0x4e4f534a); // "JSON"
  assert.equal(jsonLen % 4, 0);

  const binHeaderOffset = 20 + jsonLen;
  const binLen = glb.readUInt32LE(binHeaderOffset);
  const binType = glb.readUInt32LE(binHeaderOffset + 4);
  assert.equal(binType, 0x004e4942); // "BIN\0"
  assert.equal(binLen % 4, 0);
  assert.equal(binHeaderOffset + 8 + binLen, glb.byteLength);

  const jsonStr = glb
    .subarray(20, 20 + jsonLen)
    .toString("utf8")
    .trimEnd();
  const gltf = JSON.parse(jsonStr);
  assert.equal(gltf.asset.version, "2.0");
  assert.equal(gltf.nodes.length, 4);
  assert.equal(gltf.meshes.length, 4);
  assert.equal(gltf.materials.length, 4);

  const binBuf = glb.subarray(binHeaderOffset + 8);
  for (const mesh of gltf.meshes) {
    const prim = mesh.primitives[0];
    const posAcc = gltf.accessors[prim.attributes.POSITION];
    const normAcc = gltf.accessors[prim.attributes.NORMAL];
    const idxAcc = gltf.accessors[prim.indices];
    assert.equal(posAcc.type, "VEC3");
    assert.equal(posAcc.componentType, 5126);
    assert.equal(normAcc.componentType, 5126);
    assert.equal(idxAcc.componentType, 5125); // UNSIGNED_INT
    assert.equal(posAcc.min.length, 3);
    assert.equal(posAcc.max.length, 3);

    // Check every Float32 vertex lies strictly inside [min, max]
    const posView = gltf.bufferViews[posAcc.bufferView];
    const floats = new Float32Array(
      binBuf.buffer,
      binBuf.byteOffset + posView.byteOffset,
      posAcc.count * 3,
    );
    for (let i = 0; i < posAcc.count; i++) {
      for (let k = 0; k < 3; k++) {
        const val = floats[i * 3 + k];
        assert.ok(val >= posAcc.min[k] && val <= posAcc.max[k]);
      }
    }
  }
});

test("exportStl and exportObj match exact triangle counts and format specs", () => {
  const scene = loadDemoScene();
  const info = scene.inspect();
  const stl = exportStl(scene);

  assert.equal(stl.byteLength, 84 + 50 * info.totalTriangles);
  assert.equal(stl.readUInt32LE(80), info.totalTriangles);

  // Spot check first and last STL triangle normals are unit-length finite vectors
  for (const triIdx of [0, info.totalTriangles - 1]) {
    const off = 84 + triIdx * 50;
    const nx = stl.readFloatLE(off);
    const ny = stl.readFloatLE(off + 4);
    const nz = stl.readFloatLE(off + 8);
    const len = Math.hypot(nx, ny, nz);
    assert.ok(Math.abs(len - 1) < 1e-4);
  }

  const obj = exportObj(scene);
  const objLines = obj.trim().split("\n");
  const oLines = objLines.filter((l) => l.startsWith("o "));
  const vLines = objLines.filter((l) => l.startsWith("v "));
  const vnLines = objLines.filter((l) => l.startsWith("vn "));
  const fLines = objLines.filter((l) => l.startsWith("f "));
  assert.equal(oLines.length, 4);
  assert.equal(fLines.length, info.totalTriangles);
  assert.equal(vnLines.length, info.totalTriangles);
  assert.equal(vLines.length, info.totalTriangles * 3);

  // Verify single-mesh export overload works too
  const singleBox = createBox({ width: 1, height: 1, depth: 1 });
  const singleTris = tessellateMesh(singleBox).length;
  assert.equal(exportStl(singleBox).byteLength, 84 + 50 * singleTris);
  assert.equal(computeAabb(singleBox).min[0], -0.5);
});
