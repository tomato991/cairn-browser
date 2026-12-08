import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import vm from "node:vm";
import { McpRuntime } from "../../dist/src/mcp/runtime.js";
import { TOOLS, assertSafeToolSurface } from "../../dist/src/mcp/tools.js";

const prevStateDir = process.env.EGO_BROWSER_STATE_DIR;
const testStateDir = await mkdtemp(join(tmpdir(), "cairn-threejs-mcp-test-"));
process.env.EGO_BROWSER_STATE_DIR = testStateDir;

after(async () => {
  if (prevStateDir === undefined) {
    delete process.env.EGO_BROWSER_STATE_DIR;
  } else {
    process.env.EGO_BROWSER_STATE_DIR = prevStateDir;
  }
  await rm(testStateDir, { recursive: true, force: true });
});

// Minimal 1x1 PNG buffer (valid IHDR width=1, height=1)
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

function parseUntrustedPayload(result) {
  assert.match(result.text, /^\[untrusted page content\]\nthreejs_devtools:\n/);
  const jsonText = result.text.replace(
    /^\[untrusted page content\]\nthreejs_devtools:\n/,
    "",
  );
  return JSON.parse(jsonText);
}

function makeRuntimeForSandbox(sandbox, opts = {}) {
  const cdpCalls = [];
  const screenshotCalls = [];
  const page = {
    async cdp(method, params) {
      cdpCalls.push({ method, params });
      if (method !== "Runtime.evaluate") {
        throw new Error(`Unexpected CDP method: ${method}`);
      }
      try {
        const value = vm.runInNewContext(params.expression, sandbox);
        const resolved = params.awaitPromise ? await value : value;
        return { result: { value: resolved } };
      } catch (err) {
        return {
          exceptionDetails: {
            text: err instanceof Error ? err.message : String(err),
          },
        };
      }
    },
    async screenshot(options) {
      screenshotCalls.push(options);
      const bytes = opts.oversizedScreenshot
        ? Buffer.concat([TINY_PNG, Buffer.alloc(1024 * 1024 + 64, 0)])
        : TINY_PNG;
      await writeFile(options.path, bytes);
    },
  };
  const task = {
    spaceId: 1,
    name: "studio",
    page: () => page,
    pages: async () => [{ label: "p1" }],
  };
  const runtime = new McpRuntime({ env: opts.env ?? {} });
  runtime.ready = true;
  runtime.space = task;
  runtime.pageLabel = "p1";
  return { runtime, cdpCalls, screenshotCalls };
}

function makeColor(hex) {
  let current = hex.replace(/^#/, "").toLowerCase();
  return {
    getHexString() {
      return current;
    },
    set(val) {
      current = String(val).replace(/^#/, "").toLowerCase();
    },
  };
}

function makeVec3(x, y, z) {
  return {
    x,
    y,
    z,
    set(nx, ny, nz) {
      this.x = nx;
      this.y = ny;
      this.z = nz;
    },
  };
}

test("threejs_devtools passes assertSafeToolSurface and exposes closed schema", () => {
  assert.doesNotThrow(() => assertSafeToolSurface());
  const tool = TOOLS.find((t) => t.name === "threejs_devtools");
  assert.ok(tool);
  assert.equal(tool.annotations.readOnlyHint, true);
  assert.equal(tool.inputSchema.additionalProperties, false);
});

test("threejs_devtools handles all 7 actions against window.__cairnThreeDevTools", async () => {
  let renderRequests = 0;
  let drawCountTotal = 12;
  const studioDevTools = {
    version: "1.0.0",
    adapter: "cairn-studio",
    detect() {
      return {
        detected: true,
        adapter: "cairn-studio",
        threeRevision: null,
        renderer: "webgl2-native",
        hasScene: true,
        hasRenderer: true,
        hasCamera: true,
        capabilities: [
          "inspect",
          "material_patch",
          "light_tune",
          "camera_pose",
          "perf_stats",
          "capture_frame",
        ],
      };
    },
    inspect({ maxNodes, maxDepth }) {
      return {
        truncated: false,
        totalVisited: 2,
        nodes: [
          {
            uuid: "root-1",
            name: `max-${maxNodes}-${maxDepth}`,
            type: "Scene",
            depth: 0,
            parentUuid: null,
            visible: true,
            position: [0, 0, 0],
            rotation: [0, 0, 0],
            scale: [1, 1, 1],
          },
          {
            uuid: "mesh-1",
            name: "StudioCube",
            type: "Mesh",
            depth: 1,
            parentUuid: "root-1",
            visible: true,
            position: [0, 0.5, 0],
            rotation: [0, 0, 0],
            scale: [1, 1, 1],
          },
        ],
        lights: [],
        cameras: [],
      };
    },
    patchMaterial(req) {
      return {
        ok: true,
        targetUuid: req.targetUuid ?? "mesh-1",
        targetName: req.targetName ?? "StudioCube",
        before: { color: "#ffffff", roughness: 0.5 },
        after: {
          color: req.material.color ?? "#ffffff",
          roughness: req.material.roughness ?? 0.5,
        },
      };
    },
    tuneLight(req) {
      return {
        ok: true,
        targetUuid: req.targetUuid ?? "light-1",
        targetName: req.targetName ?? "KeyLight",
        before: { intensity: 1.5 },
        after: {
          intensity: req.light.intensity ?? 1.5,
          castShadow: Boolean(req.light.castShadow),
        },
      };
    },
    setCameraPose(req) {
      return {
        ok: true,
        position: req.position ?? [0, 2, 5],
        lookAt: req.lookAt ?? [0, 0, 0],
        fov: req.fov ?? 45,
        near: req.near ?? 0.1,
        far: req.far ?? 100,
        matrixWorld: Array(16).fill(0),
        projectionMatrix: Array(16).fill(0),
      };
    },
    getPerfStats() {
      return {
        calls: 5,
        triangles: 1200,
        points: 0,
        lines: 0,
        geometries: 4,
        textures: 2,
        programs: 2,
        drawCountTotal,
        viewport: { width: 800, height: 600, dpr: 1 },
      };
    },
    requestRender() {
      renderRequests += 1;
      drawCountTotal += 1;
    },
  };

  const canvas = {
    tagName: "CANVAS",
    getBoundingClientRect: () => ({
      left: 12,
      top: 24,
      width: 640,
      height: 480,
    }),
  };
  const sandbox = {
    window: { __cairnThreeDevTools: studioDevTools, devicePixelRatio: 2 },
    document: {
      querySelector: (sel) => (sel === "#viewport" ? canvas : null),
      querySelectorAll: () => [canvas],
    },
    requestAnimationFrame: (cb) => setTimeout(() => cb(16), 2),
    setTimeout,
    clearTimeout,
  };

  const { runtime, screenshotCalls } = makeRuntimeForSandbox(sandbox);

  const detected = parseUntrustedPayload(
    await runtime.call("threejs_devtools", { action: "detect" }, {}),
  );
  assert.equal(detected.detected, true);
  assert.equal(detected.adapter, "cairn-studio");

  const inspected = parseUntrustedPayload(
    await runtime.call(
      "threejs_devtools",
      { action: "inspect", maxNodes: 50, maxDepth: 4 },
      {},
    ),
  );
  assert.equal(inspected.nodes[0].name, "max-50-4");

  const patched = parseUntrustedPayload(
    await runtime.call(
      "threejs_devtools",
      {
        action: "material_patch",
        targetName: "StudioCube",
        material: { color: "#11aa22", roughness: 0.25 },
      },
      {},
    ),
  );
  assert.equal(patched.ok, true);
  assert.equal(patched.after.color, "#11aa22");
  assert.equal(renderRequests, 1);

  const lit = parseUntrustedPayload(
    await runtime.call(
      "threejs_devtools",
      {
        action: "light_tune",
        targetName: "KeyLight",
        light: { intensity: 3.5, castShadow: true },
      },
      {},
    ),
  );
  assert.equal(lit.ok, true);
  assert.equal(lit.after.intensity, 3.5);
  assert.equal(renderRequests, 2);

  const posed = parseUntrustedPayload(
    await runtime.call(
      "threejs_devtools",
      {
        action: "camera_pose",
        position: [3, 4, 5],
        lookAt: [0, 0.5, 0],
        fov: 50,
        near: 0.2,
        far: 200,
      },
      {},
    ),
  );
  assert.equal(posed.ok, true);
  assert.deepEqual(posed.position, [3, 4, 5]);
  assert.equal(posed.fov, 50);
  assert.equal(renderRequests, 3);

  const statsIdle = parseUntrustedPayload(
    await runtime.call(
      "threejs_devtools",
      { action: "perf_stats", sampleIdleFrames: true },
      {},
    ),
  );
  assert.equal(statsIdle.sampledIdleFrames, true);
  assert.equal(statsIdle.idleDrawDelta, 0);

  const shot = await runtime.call(
    "threejs_devtools",
    { action: "capture_frame", canvasSelector: "#viewport", inline: true },
    {},
  );
  assert.equal(shot.isError, undefined);
  const shotMeta = JSON.parse(shot.text);
  assert.equal(shotMeta.canvasFound, true);
  assert.deepEqual(shotMeta.clip, { x: 12, y: 24, width: 640, height: 480 });
  assert.equal(shotMeta.width, 1);
  assert.equal(shotMeta.height, 1);
  assert.equal(shot.image.mimeType, "image/png");
  assert.equal(shot.image.data, TINY_PNG.toString("base64"));
  assert.equal(screenshotCalls.length, 1);

  const shotsDirStat = await stat(join(testStateDir, "mcp", "shots"));
  assert.equal(shotsDirStat.mode & 0o777, 0o700);
});

test("threejs_devtools inspects R3F and THREE scenes safely with cycles, NaN transforms, string truncation, and 128KB cap", async () => {
  let invalidateCount = 0;
  const bigName = "N".repeat(400);
  const root = {
    uuid: "scene-1",
    name: "MainScene",
    type: "Scene",
    visible: true,
    position: makeVec3(0, 0, 0),
    rotation: makeVec3(0, 0, 0),
    scale: makeVec3(1, 1, 1),
    children: [],
  };
  const mesh = {
    uuid: "mesh-hero",
    name: bigName,
    type: "Mesh",
    visible: true,
    position: makeVec3(Number.NaN, Number.POSITIVE_INFINITY, 2),
    rotation: makeVec3(0, 0, 0),
    scale: makeVec3(1, 1, 1),
    material: {
      uuid: "mat-1",
      name: "PBR",
      type: "MeshStandardMaterial",
      color: makeColor("#ff0000"),
      emissive: makeColor("#000000"),
      metalness: 0.2,
      roughness: 0.8,
      opacity: 1,
      transparent: false,
      wireframe: false,
    },
    geometry: {
      type: "BoxGeometry",
      attributes: { position: { count: 24 } },
      index: { count: 36 },
    },
    children: [root], // Circular reference back to scene!
  };
  const light = {
    uuid: "dir-1",
    name: "Sun",
    type: "DirectionalLight",
    isLight: true,
    color: makeColor("#ffffff"),
    intensity: 1,
    position: makeVec3(5, 10, 5),
    castShadow: false,
    children: [],
    updateMatrixWorld() {},
  };
  root.children.push(mesh, light);

  const camera = {
    uuid: "cam-1",
    name: "MainCam",
    type: "PerspectiveCamera",
    isCamera: true,
    position: makeVec3(0, 2, 6),
    fov: 45,
    near: 0.1,
    far: 1000,
    matrixWorld: { elements: Float32Array.from({ length: 16 }, (_, i) => i) },
    projectionMatrix: {
      elements: Float32Array.from({ length: 16 }, (_, i) => i * 2),
    },
    lookAt() {},
    updateProjectionMatrix() {},
    updateMatrixWorld() {},
  };

  const r3fCanvas = {
    tagName: "CANVAS",
    __r3f: {
      store: {
        getState: () => ({
          scene: root,
          camera,
          gl: {
            info: {
              render: {
                calls: 3,
                triangles: 12,
                points: 0,
                lines: 0,
                frame: 7,
              },
              memory: { geometries: 1, textures: 0 },
              programs: [{}],
            },
            getContext: () => ({}),
          },
          invalidate: () => {
            invalidateCount += 1;
          },
        }),
      },
    },
    getBoundingClientRect: () => ({
      left: 0,
      top: 0,
      width: 1280,
      height: 720,
    }),
  };

  const sandbox = {
    window: { THREE: { REVISION: "186" }, devicePixelRatio: 1 },
    document: { querySelectorAll: () => [r3fCanvas] },
    setTimeout,
    clearTimeout,
  };
  const { runtime } = makeRuntimeForSandbox(sandbox);

  const detected = parseUntrustedPayload(
    await runtime.call("threejs_devtools", { action: "detect" }, {}),
  );
  assert.equal(detected.detected, true);
  assert.equal(detected.adapter, "r3f");
  assert.equal(detected.threeRevision, "186");

  const inspected = parseUntrustedPayload(
    await runtime.call("threejs_devtools", { action: "inspect" }, {}),
  );
  assert.equal(inspected.truncated, false);
  assert.equal(inspected.totalVisited, 3);
  assert.equal(inspected.nodes[1].name.length, 256);
  assert.deepEqual(inspected.nodes[1].position, [null, null, 2]);
  assert.equal(inspected.lights.length, 1);
  assert.equal(inspected.cameras.length, 1);

  // Patch R3F material & verify invalidate() called
  const matPatch = parseUntrustedPayload(
    await runtime.call(
      "threejs_devtools",
      {
        action: "material_patch",
        targetUuid: "mesh-hero",
        material: { color: "#00ffaa", metalness: 0.9, wireframe: true },
      },
      {},
    ),
  );
  assert.equal(matPatch.ok, true);
  assert.equal(matPatch.after.color, "#00ffaa");
  assert.equal(matPatch.after.wireframe, true);
  assert.equal(invalidateCount, 1);

  // Add 450 heavy nodes with 256-char names to exceed 128KB budget
  for (let i = 0; i < 450; i++) {
    root.children.push({
      uuid: `heavy-node-${i}-${"x".repeat(64)}`,
      name: `Heavy_${i}_${"A".repeat(240)}`,
      type: "Mesh",
      visible: true,
      position: makeVec3(i, i, i),
      rotation: makeVec3(0, 0, 0),
      scale: makeVec3(1, 1, 1),
      material: {
        uuid: `mat-${i}`,
        name: `Mat_${"B".repeat(240)}`,
        type: "MeshStandardMaterial",
        color: makeColor("#abcdef"),
        emissive: makeColor("#000000"),
        metalness: 0.5,
        roughness: 0.5,
        opacity: 1,
        transparent: false,
        wireframe: false,
      },
      children: [],
    });
  }
  const bigRes = await runtime.call(
    "threejs_devtools",
    { action: "inspect", maxNodes: 500 },
    {},
  );
  const bigJson = bigRes.text.replace(
    /^\[untrusted page content\]\nthreejs_devtools:\n/,
    "",
  );
  assert.ok(Buffer.byteLength(bigJson, "utf8") <= 128 * 1024);
  const bigParsed = JSON.parse(bigJson);
  assert.equal(bigParsed.truncated, true);
  assert.ok(bigParsed.nodes.length < 453);
});

test("threejs_devtools handles __THREE_DEVTOOLS__, non-3D pages, stalled rAF cap, oversized screenshots, and EGO_MCP_READONLY=1", async () => {
  // 1. Non-3D page
  const emptySandbox = {
    window: {},
    document: { querySelectorAll: () => [] },
    setTimeout,
    clearTimeout,
  };
  const { runtime: emptyRuntime } = makeRuntimeForSandbox(emptySandbox);
  const no3d = parseUntrustedPayload(
    await emptyRuntime.call("threejs_devtools", { action: "detect" }, {}),
  );
  assert.equal(no3d.detected, false);
  assert.equal(no3d.adapter, "none");
  assert.equal(no3d.hasScene, false);

  // 2. __THREE_DEVTOOLS__ + stalled requestAnimationFrame (500ms cap) + oversized capture_frame
  const scene = {
    uuid: "dt-scene",
    name: "DTScene",
    type: "Scene",
    position: makeVec3(0, 0, 0),
    rotation: makeVec3(0, 0, 0),
    scale: makeVec3(1, 1, 1),
    children: [],
  };
  const renderer = {
    info: {
      render: { calls: 1, triangles: 2, frame: 99 },
      memory: { geometries: 1, textures: 1 },
      programs: [],
    },
    render() {},
    getContext: () => ({}),
  };
  const dtSandbox = {
    window: {
      __THREE_DEVTOOLS__: {
        scenes: new Set([scene]),
        renderers: new Set([renderer]),
      },
      devicePixelRatio: 1,
    },
    document: { querySelectorAll: () => [] },
    requestAnimationFrame: () => 1, // never fires -> 500ms hard cap kicks in
    setTimeout,
    clearTimeout,
  };
  const { runtime: dtRuntime } = makeRuntimeForSandbox(dtSandbox, {
    oversizedScreenshot: true,
  });
  const dtDetect = parseUntrustedPayload(
    await dtRuntime.call("threejs_devtools", { action: "detect" }, {}),
  );
  assert.equal(dtDetect.detected, true);
  assert.equal(dtDetect.adapter, "three-devtools");

  const startMs = Date.now();
  const stalledStats = parseUntrustedPayload(
    await dtRuntime.call(
      "threejs_devtools",
      { action: "perf_stats", sampleIdleFrames: true },
      {},
    ),
  );
  const elapsed = Date.now() - startMs;
  assert.ok(
    elapsed >= 450 && elapsed < 1500,
    `Expected ~500ms cap, got ${elapsed}ms`,
  );
  assert.equal(stalledStats.idleDrawDelta, 0);

  const largeShot = await dtRuntime.call(
    "threejs_devtools",
    { action: "capture_frame", inline: true },
    {},
  );
  assert.equal(largeShot.image, undefined);
  assert.match(largeShot.text, /image larger than 1MB/);

  // 3. EGO_MCP_READONLY=1 blocks mutating actions with EGO_POLICY_DENIED, allows read-only
  const { runtime: roRuntime, cdpCalls } = makeRuntimeForSandbox(dtSandbox, {
    env: { EGO_MCP_READONLY: "1" },
  });
  for (const [action, extra] of [
    ["material_patch", { material: { color: "#ffffff" } }],
    ["light_tune", { light: { intensity: 1 } }],
    ["camera_pose", { fov: 60 }],
  ]) {
    const denied = await roRuntime.call(
      "threejs_devtools",
      { action, ...extra },
      {},
    );
    assert.equal(denied.isError, true, action);
    assert.match(denied.text, /^\[EGO_POLICY_DENIED\]/, action);
  }
  assert.equal(cdpCalls.length, 0);

  const roDetect = parseUntrustedPayload(
    await roRuntime.call("threejs_devtools", { action: "detect" }, {}),
  );
  assert.equal(roDetect.detected, true);

  // 4. Input validation errors
  const badColor = await dtRuntime.call(
    "threejs_devtools",
    { action: "material_patch", material: { color: "red" } },
    {},
  );
  assert.equal(badColor.isError, true);
  assert.match(badColor.text, /^\[EGO_INVALID_ARGUMENT\]/);

  const badCam = await dtRuntime.call(
    "threejs_devtools",
    { action: "camera_pose", near: 10, far: 5 },
    {},
  );
  assert.equal(badCam.isError, true);
  assert.match(badCam.text, /^\[EGO_INVALID_ARGUMENT\]/);
});

test("threejs_devtools clips scrolled off-screen canvases safely and strips prototype-polluting keys", async () => {
  // 1. Partially off-screen canvas (left=-100, top=-50, width=300, height=200) -> visible 200x150 at (0,0)
  const partialCanvas = {
    tagName: "CANVAS",
    getBoundingClientRect: () => ({
      left: -100,
      top: -50,
      width: 300,
      height: 200,
    }),
  };
  const partialSandbox = {
    window: {},
    document: {
      querySelector: () => partialCanvas,
      querySelectorAll: () => [partialCanvas],
    },
    setTimeout,
    clearTimeout,
  };
  const { runtime: partialRt, screenshotCalls: partialShots } =
    makeRuntimeForSandbox(partialSandbox);
  const partialRes = await partialRt.call(
    "threejs_devtools",
    { action: "capture_frame" },
    {},
  );
  const partialMeta = JSON.parse(partialRes.text);
  assert.equal(partialMeta.canvasFound, true);
  assert.deepEqual(partialMeta.clip, { x: 0, y: 0, width: 200, height: 150 });
  assert.deepEqual(partialShots[0].clip, {
    x: 0,
    y: 0,
    width: 200,
    height: 150,
  });

  // 2. Completely off-screen canvas (left=-400, width=300) -> positiveArea: false, no clip
  const offscreenCanvas = {
    tagName: "CANVAS",
    getBoundingClientRect: () => ({
      left: -400,
      top: 10,
      width: 300,
      height: 200,
    }),
  };
  const offscreenSandbox = {
    window: {},
    document: {
      querySelector: () => offscreenCanvas,
      querySelectorAll: () => [offscreenCanvas],
    },
    setTimeout,
    clearTimeout,
  };
  const { runtime: offscreenRt, screenshotCalls: offscreenShots } =
    makeRuntimeForSandbox(offscreenSandbox);
  const offscreenRes = await offscreenRt.call(
    "threejs_devtools",
    { action: "capture_frame" },
    {},
  );
  const offscreenMeta = JSON.parse(offscreenRes.text);
  assert.equal(offscreenMeta.canvasFound, true);
  assert.equal(offscreenMeta.clip, undefined);
  assert.equal(offscreenShots[0].clip, undefined);

  // 3. Prototype-pollution guard in sanitizeJsonValue strips __proto__, constructor, prototype
  const protoNode = {};
  Object.defineProperty(protoNode, "__proto__", {
    value: { polluted: true },
    enumerable: true,
  });
  Object.defineProperty(protoNode, "constructor", {
    value: { evil: true },
    enumerable: true,
  });
  Object.defineProperty(protoNode, "prototype", {
    value: { bad: true },
    enumerable: true,
  });
  protoNode.safe = "ok";

  const protoSandbox = {
    window: {
      __cairnThreeDevTools: {
        version: "1.0.0",
        adapter: "cairn-studio",
        detect: () => protoNode,
      },
    },
    document: { querySelectorAll: () => [] },
    setTimeout,
    clearTimeout,
  };
  const { runtime: protoRt } = makeRuntimeForSandbox(protoSandbox);
  const protoRes = parseUntrustedPayload(
    await protoRt.call("threejs_devtools", { action: "detect" }, {}),
  );
  assert.equal(protoRes.safe, "ok");
  assert.equal(Object.hasOwn(protoRes, "__proto__"), false);
  assert.equal(Object.hasOwn(protoRes, "constructor"), false);
  assert.equal(Object.hasOwn(protoRes, "prototype"), false);
  assert.equal({}.polluted, undefined);
});

test("threejs_devtools qa_audit passes on cairn-studio and detects GROUND_CLIP / BLANK_FRAME on external scenes", async () => {
  // 1. cairn-studio qaAudit delegation + readOnly allowed
  const studioSandbox = {
    window: {
      __cairnThreeDevTools: {
        version: "2.2.0",
        adapter: "cairn-studio",
        detect: () => ({ detected: true, adapter: "cairn-studio" }),
        qaAudit: () => ({
          ok: true,
          gpuRenderer: "ANGLE (NVIDIA GeForce RTX)",
          isSoftwareRenderer: false,
          canvasSize: [1280, 720],
          luminance: {
            meanLuma: 84.5,
            p95: 198,
            pctClippedGt245: 1.2,
            isBlank: false,
            leftRightBalance: 0.04,
          },
          nodes: [
            {
              uuid: "hero-1",
              name: "hero-prism",
              ndcMin: [-0.4, -0.5],
              ndcMax: [0.4, 0.5],
              minWorldY: 0,
              edgeClipped: false,
              hudOverlap: false,
              groundClipped: false,
            },
          ],
          issues: [],
          passed: true,
        }),
      },
    },
    document: { querySelectorAll: () => [] },
    setTimeout,
    clearTimeout,
  };
  const { runtime: roStudio } = makeRuntimeForSandbox(studioSandbox, {
    env: { EGO_MCP_READONLY: "1" },
  });
  const studioQa = parseUntrustedPayload(
    await roStudio.call("threejs_devtools", { action: "qa_audit" }, {}),
  );
  assert.equal(studioQa.ok, true);
  assert.equal(studioQa.passed, true);
  assert.equal(studioQa.issues.length, 0);

  // 2. External Three.js fallback: GROUND_CLIP + BLANK_FRAME detection with suggestedPatch
  const identity16 = Float32Array.from([
    1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1,
  ]);
  const externalScene = {
    uuid: "ext-scene",
    name: "Scene",
    type: "Scene",
    visible: true,
    children: [
      {
        uuid: "sunken-hero",
        name: "SunkenHero",
        type: "Mesh",
        isMesh: true,
        visible: true,
        position: makeVec3(0, -1, 0),
        scale: makeVec3(1, 1, 1),
        geometry: {
          boundingBox: {
            min: { x: -0.2, y: -0.5, z: -0.2 },
            max: { x: 0.2, y: 0.5, z: 0.2 },
          },
        },
        matrixWorld: {
          elements: Float32Array.from([
            1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, -1, 0, 1,
          ]),
        },
        children: [],
      },
    ],
  };
  const externalCam = {
    uuid: "ext-cam",
    isCamera: true,
    projectionMatrix: { elements: identity16 },
    matrixWorldInverse: { elements: identity16 },
  };
  const blankPixels = new Uint8ClampedArray(16 * 16 * 4);
  for (let i = 3; i < blankPixels.length; i += 4) blankPixels[i] = 255;
  const mockCanvas = {
    tagName: "CANVAS",
    width: 64,
    height: 64,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 64, height: 64 }),
    getContext: (type) =>
      type === "webgl2"
        ? {
            RENDERER: 0x1f01,
            getExtension: () => null,
            getParameter: () => "Google SwiftShader",
          }
        : null,
  };
  const extSandbox = {
    window: {
      __THREE_SCENE__: externalScene,
      camera: externalCam,
      THREE: { REVISION: "186" },
    },
    document: {
      querySelectorAll: () => [mockCanvas],
      createElement: () => ({
        width: 16,
        height: 16,
        getContext: () => ({
          drawImage() {},
          getImageData: () => ({ data: blankPixels }),
        }),
      }),
    },
    setTimeout,
    clearTimeout,
  };
  const { runtime: extRt } = makeRuntimeForSandbox(extSandbox);
  const extQa = parseUntrustedPayload(
    await extRt.call("threejs_devtools", { action: "qa_audit" }, {}),
  );
  assert.equal(extQa.ok, true);
  assert.equal(extQa.isSoftwareRenderer, true);
  assert.equal(extQa.luminance.isBlank, true);
  assert.equal(extQa.passed, false);
  const blankIssue = extQa.issues.find((i) => i.code === "BLANK_FRAME");
  assert.ok(blankIssue);
  assert.equal(blankIssue.severity, "error");
  const groundIssue = extQa.issues.find((i) => i.code === "GROUND_CLIP");
  assert.ok(groundIssue);
  assert.equal(groundIssue.targetName, "SunkenHero");
  assert.ok(groundIssue.suggestedPatch.deltaY > 1);
  assert.equal(extQa.nodes[0].groundClipped, true);
});

test("threejs_devtools studio_action drives arena ops, enforces load_glb_path jail, and respects readOnly", async () => {
  const studioCalls = [];
  const studioSandbox = {
    window: {
      __cairnThreeDevTools: {
        version: "2.2.0",
        adapter: "cairn-studio",
        detect: () => ({ detected: true, adapter: "cairn-studio" }),
        studioAction: (req) => {
          studioCalls.push(req);
          return { ok: true, studioOp: req.studioOp, label: req.label ?? null };
        },
      },
    },
    document: { querySelectorAll: () => [] },
    setTimeout,
    clearTimeout,
  };
  const { runtime } = makeRuntimeForSandbox(studioSandbox);

  for (const args of [
    { action: "studio_action", studioOp: "set_layout", layout: "split-arena" },
    { action: "studio_action", studioOp: "set_hud", visible: false },
    { action: "studio_action", studioOp: "set_hud", visible: true },
    {
      action: "studio_action",
      studioOp: "load_scene_preset",
      preset: "urban-cyberpunk",
    },
    { action: "studio_action", studioOp: "deploy_battle" },
    { action: "studio_action", studioOp: "seek_timeline", timeSec: 2.5 },
    {
      action: "studio_action",
      studioOp: "set_timers",
      leftSec: 1.2,
      rightSec: 3.4,
      leftLabel: "Three.js",
      rightLabel: "Blender",
    },
    { action: "studio_action", studioOp: "get_status" },
  ]) {
    const res = parseUntrustedPayload(
      await runtime.call("threejs_devtools", args, {}),
    );
    assert.equal(res.ok, true);
    assert.equal(res.studioOp, args.studioOp);
  }

  // set_hud defaults visible to false when omitted and rejects non-boolean values
  const defaultHudRes = parseUntrustedPayload(
    await runtime.call(
      "threejs_devtools",
      { action: "studio_action", studioOp: "set_hud" },
      {},
    ),
  );
  assert.equal(defaultHudRes.ok, true);
  assert.equal(studioCalls.at(-1).studioOp, "set_hud");
  assert.equal(studioCalls.at(-1).visible, false);

  const badHudRes = await runtime.call(
    "threejs_devtools",
    { action: "studio_action", studioOp: "set_hud", visible: "false" },
    {},
  );
  assert.equal(badHudRes.isError, true);
  assert.match(badHudRes.text, /^\[EGO_INVALID_ARGUMENT\]/);

  // Valid load_glb_path from CAIRN_3D_EXPORT_ROOT converts .glb to base64
  const exportRoot = await mkdtemp(join(testStateDir, "exports-"));
  const glbBytes = Buffer.from(
    "glTF\x02\x00\x00\x00\x14\x00\x00\x00",
    "latin1",
  );
  const validGlb = join(exportRoot, "raijin.glb");
  await writeFile(validGlb, glbBytes);
  const prevExportRoot = process.env.CAIRN_3D_EXPORT_ROOT;
  process.env.CAIRN_3D_EXPORT_ROOT = exportRoot;
  try {
    const loaded = parseUntrustedPayload(
      await runtime.call(
        "threejs_devtools",
        {
          action: "studio_action",
          studioOp: "load_glb_path",
          glbPath: validGlb,
          elapsedSec: 1.8,
        },
        {},
      ),
    );
    assert.equal(loaded.ok, true);
    assert.equal(loaded.studioOp, "load_glb_base64");
    const lastCall = studioCalls.at(-1);
    assert.equal(lastCall.studioOp, "load_glb_base64");
    assert.equal(lastCall.glbBase64, glbBytes.toString("base64"));
    assert.equal(lastCall.label, "raijin.glb");
    assert.equal(lastCall.elapsedSec, 1.8);

    // Reject traversal, outside path, wrong extension, and symlink escape
    const outsideGlb = join("/tmp", `outside-${Date.now()}.glb`);
    await writeFile(outsideGlb, glbBytes);
    const badTxt = join(exportRoot, "bad.txt");
    await writeFile(badTxt, "not-glb");
    const linkGlb = join(exportRoot, "link.glb");
    await symlink(outsideGlb, linkGlb);
    try {
      for (const badPath of [
        join(exportRoot, "..", "escape.glb"),
        outsideGlb,
        badTxt,
        linkGlb,
      ]) {
        const errRes = await runtime.call(
          "threejs_devtools",
          {
            action: "studio_action",
            studioOp: "load_glb_path",
            glbPath: badPath,
          },
          {},
        );
        assert.equal(errRes.isError, true, badPath);
        assert.match(errRes.text, /^\[EGO_INVALID_ARGUMENT\]/, badPath);
      }
    } finally {
      await rm(outsideGlb, { force: true });
    }
  } finally {
    if (prevExportRoot === undefined) {
      delete process.env.CAIRN_3D_EXPORT_ROOT;
    } else {
      process.env.CAIRN_3D_EXPORT_ROOT = prevExportRoot;
    }
  }

  // Read-only policy blocks studio_action
  const { runtime: roRuntime } = makeRuntimeForSandbox(studioSandbox, {
    env: { EGO_MCP_READONLY: "1" },
  });
  const denied = await roRuntime.call(
    "threejs_devtools",
    { action: "studio_action", studioOp: "deploy_battle" },
    {},
  );
  assert.equal(denied.isError, true);
  assert.match(denied.text, /^\[EGO_POLICY_DENIED\]/);
});

test("threejs_devtools record_video writes .webm inside runtimeStateDir, guards paths, blocks readOnly, and falls back without ffmpeg", async () => {
  const fakeWebm = Buffer.from("1a45dfa3webm-mock-payload-bytes", "utf8");
  const recCalls = [];
  const recorderSandbox = {
    window: {
      __cairnThreeDevTools: {
        version: "2.2.0",
        adapter: "cairn-studio",
        detect: () => ({ detected: true, adapter: "cairn-studio" }),
        recorder: {
          async start(opts) {
            recCalls.push({ op: "start", opts });
            return {
              ok: true,
              mimeType: "video/webm;codecs=vp9,opus",
              hasAudioTrack: true,
            };
          },
          async stop() {
            recCalls.push({ op: "stop" });
            return {
              ok: true,
              mimeType: "video/webm;codecs=vp9,opus",
              durationMs: 520,
              bytes: fakeWebm.byteLength,
              hasAudioTrack: true,
              dataBase64: fakeWebm.toString("base64"),
            };
          },
          async recordTimeline(opts) {
            recCalls.push({ op: "recordTimeline", opts });
            return {
              ok: true,
              mimeType: "video/webm;codecs=vp8,opus",
              durationMs: opts.durationMs,
              bytes: fakeWebm.byteLength,
              hasAudioTrack: true,
              dataBase64: fakeWebm.toString("base64"),
            };
          },
        },
      },
    },
    document: { querySelectorAll: () => [] },
    setTimeout,
    clearTimeout,
  };
  const { runtime } = makeRuntimeForSandbox(recorderSandbox);

  // start & stop
  const started = parseUntrustedPayload(
    await runtime.call(
      "threejs_devtools",
      {
        action: "record_video",
        recordMode: "start",
        fps: 30,
        durationMs: 2000,
      },
      {},
    ),
  );
  assert.equal(started.ok, true);
  assert.equal(started.recordMode, "start");
  assert.equal(started.hasAudioTrack, true);

  const stopped = parseUntrustedPayload(
    await runtime.call(
      "threejs_devtools",
      { action: "record_video", recordMode: "stop" },
      {},
    ),
  );
  assert.equal(stopped.ok, true);
  assert.equal(stopped.bytes, fakeWebm.byteLength);
  assert.ok(stopped.webmPath.startsWith(join(testStateDir, "mcp", "videos")));
  assert.deepEqual(await readFile(stopped.webmPath), fakeWebm);

  // record_timeline with remuxMp4: true and empty PATH (ffmpeg absent -> graceful fallback)
  const emptyBinDir = await mkdtemp(join(testStateDir, "no-ffmpeg-"));
  await mkdir(join(testStateDir, "mcp", "videos"), { recursive: true });
  const customOut = join(testStateDir, "mcp", "videos", "custom-run.webm");
  const prevPath = process.env.PATH;
  process.env.PATH = emptyBinDir;
  try {
    const timelineRes = parseUntrustedPayload(
      await runtime.call(
        "threejs_devtools",
        {
          action: "record_video",
          recordMode: "record_timeline",
          durationMs: 1000,
          fps: 30,
          remuxMp4: true,
          outputPath: customOut,
        },
        {},
      ),
    );
    assert.equal(timelineRes.ok, true);
    assert.equal(timelineRes.remuxed, false);
    assert.match(timelineRes.remuxNote, /ffmpeg/);
    assert.deepEqual(await readFile(timelineRes.webmPath), fakeWebm);
  } finally {
    process.env.PATH = prevPath;
  }

  // Reject path escape & wrong extension
  for (const badOut of [
    join(testStateDir, "..", "escape.webm"),
    "/tmp/outside-video.webm",
    join(testStateDir, "mcp", "videos", "bad.mp4"),
  ]) {
    const escaped = await runtime.call(
      "threejs_devtools",
      {
        action: "record_video",
        recordMode: "record_timeline",
        outputPath: badOut,
      },
      {},
    );
    assert.equal(escaped.isError, true, badOut);
    assert.match(escaped.text, /^\[EGO_INVALID_ARGUMENT\]/, badOut);
  }

  // Read-only policy blocks record_video
  const { runtime: roRuntime } = makeRuntimeForSandbox(recorderSandbox, {
    env: { EGO_MCP_READONLY: "1" },
  });
  const denied = await roRuntime.call(
    "threejs_devtools",
    { action: "record_video", recordMode: "record_timeline" },
    {},
  );
  assert.equal(denied.isError, true);
  assert.match(denied.text, /^\[EGO_POLICY_DENIED\]/);

  // Reject symlink at outputPath (.webm) and symlink at derived .mp4 target when remuxMp4: true
  const videoDir = join(testStateDir, "mcp", "videos");
  await mkdir(videoDir, { recursive: true });
  const outsideTarget = join("/tmp", `symlink-target-${Date.now()}.bin`);
  const symWebm = join(videoDir, "sym-out.webm");
  await symlink(outsideTarget, symWebm);
  const symWebmRes = await runtime.call(
    "threejs_devtools",
    {
      action: "record_video",
      recordMode: "record_timeline",
      outputPath: symWebm,
    },
    {},
  );
  assert.equal(symWebmRes.isError, true);
  assert.match(symWebmRes.text, /^\[EGO_INVALID_ARGUMENT\]/);

  const goodWebm = join(videoDir, "sym-mp4-test.webm");
  const symMp4 = join(videoDir, "sym-mp4-test.mp4");
  await symlink(outsideTarget, symMp4);
  const symMp4Res = await runtime.call(
    "threejs_devtools",
    {
      action: "record_video",
      recordMode: "record_timeline",
      remuxMp4: true,
      outputPath: goodWebm,
    },
    {},
  );
  assert.equal(symMp4Res.isError, true);
  assert.match(symMp4Res.text, /^\[EGO_INVALID_ARGUMENT\]/);

  // Reject oversized dataBase64 (> 64 MiB limit) without writing to disk
  const hugeSandbox = {
    window: {
      __cairnThreeDevTools: {
        version: "2.2.0",
        adapter: "cairn-studio",
        detect: () => ({ detected: true, adapter: "cairn-studio" }),
        recorder: {
          async recordTimeline() {
            return {
              ok: true,
              mimeType: "video/webm",
              durationMs: 250,
              bytes: 65 * 1024 * 1024,
              hasAudioTrack: false,
              dataBase64: "A".repeat(90 * 1024 * 1024),
            };
          },
        },
      },
    },
    document: { querySelectorAll: () => [] },
    setTimeout,
    clearTimeout,
  };
  const { runtime: hugeRt } = makeRuntimeForSandbox(hugeSandbox);
  const hugeOut = join(videoDir, "too-big.webm");
  const hugeRes = await hugeRt.call(
    "threejs_devtools",
    {
      action: "record_video",
      recordMode: "record_timeline",
      outputPath: hugeOut,
    },
    {},
  );
  assert.equal(hugeRes.isError, true);
  assert.match(hugeRes.text, /^\[EGO_INVALID_ARGUMENT\]/);

  // Inline fallback MediaRecorder: chunked >64KB base64 + onerror handling
  const bigChunk = new Uint8Array(70 * 1024);
  bigChunk.fill(0x41);
  let forceMrError = false;
  class MockMediaRecorder {
    static isTypeSupported() {
      return true;
    }
    constructor() {
      this.state = "inactive";
      this.ondataavailable = null;
      this.onstop = null;
      this.onerror = null;
    }
    start() {
      this.state = "recording";
      if (forceMrError && this.onerror) {
        this.onerror({ error: new Error("encoder failure") });
      } else if (this.ondataavailable) {
        this.ondataavailable({
          data: { size: bigChunk.byteLength, chunk: bigChunk },
        });
      }
    }
    stop() {
      this.state = "inactive";
      if (this.onstop) this.onstop();
    }
  }
  class MockBlob {
    constructor(parts) {
      this.buf = parts[0]?.chunk ?? new Uint8Array(0);
    }
    async arrayBuffer() {
      return this.buf.buffer.slice(
        this.buf.byteOffset,
        this.buf.byteOffset + this.buf.byteLength,
      );
    }
  }
  const fallbackCanvas = {
    tagName: "CANVAS",
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 320, height: 240 }),
    getContext: () => ({}),
    captureStream: () => ({ getTracks: () => [{ stop() {} }] }),
  };
  const fallbackSandbox = {
    window: {},
    document: { querySelectorAll: () => [fallbackCanvas] },
    MediaRecorder: MockMediaRecorder,
    Blob: MockBlob,
    btoa: (str) => Buffer.from(str, "latin1").toString("base64"),
    setTimeout,
    clearTimeout,
  };
  const { runtime: fbRt } = makeRuntimeForSandbox(fallbackSandbox);
  const fbOk = parseUntrustedPayload(
    await fbRt.call(
      "threejs_devtools",
      {
        action: "record_video",
        recordMode: "record_timeline",
        durationMs: 250,
        includeAudio: false,
      },
      {},
    ),
  );
  assert.equal(fbOk.ok, true);
  assert.equal(fbOk.bytes, bigChunk.byteLength);

  forceMrError = true;
  const fbErrRes = await fbRt.call(
    "threejs_devtools",
    {
      action: "record_video",
      recordMode: "record_timeline",
      durationMs: 250,
      includeAudio: false,
    },
    {},
  );
  assert.equal(fbErrRes.isError, true);
  const fbErrPayload = parseUntrustedPayload(fbErrRes);
  assert.match(fbErrPayload.error, /encoder failure/);
});
