import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import vm from "node:vm";
import { buildShell, loadEsbuild } from "../../scripts/build.mjs";

const testDir = dirname(fileURLToPath(import.meta.url));
const pkgRoot = dirname(dirname(testDir));
const tempDirs = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop(), { recursive: true, force: true });
  }
});

async function loadGlbCodec() {
  const dir = await mkdtemp(join(tmpdir(), "cairn-glb-codec-"));
  tempDirs.push(dir);
  const esbuild = await loadEsbuild();
  const outPath = join(dir, "glb-codec.mjs");
  await esbuild.build({
    entryPoints: [join(pkgRoot, "src", "studio", "glb-codec.ts")],
    outfile: outPath,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    logLevel: "silent",
  });
  return await import(pathToFileURL(outPath).href);
}

function buildCustomGlb(gltf, binBytes) {
  const jsonBytes = new TextEncoder().encode(JSON.stringify(gltf));
  const jsonPad = (4 - (jsonBytes.byteLength % 4)) % 4;
  const jsonLen = jsonBytes.byteLength + jsonPad;
  const binPad = (4 - (binBytes.byteLength % 4)) % 4;
  const binLen = binBytes.byteLength + binPad;
  const totalLen = 12 + 8 + jsonLen + 8 + binLen;
  const buf = new Uint8Array(totalLen);
  const view = new DataView(buf.buffer);
  view.setUint32(0, 0x46546c67, true);
  view.setUint32(4, 2, true);
  view.setUint32(8, totalLen, true);
  view.setUint32(12, jsonLen, true);
  view.setUint32(16, 0x4e4f534a, true);
  buf.set(jsonBytes, 20);
  for (let i = 0; i < jsonPad; i += 1) buf[20 + jsonBytes.byteLength + i] = 0x20;
  const binOff = 20 + jsonLen;
  view.setUint32(binOff, binLen, true);
  view.setUint32(binOff + 4, 0x004e4942, true);
  buf.set(binBytes, binOff + 8);
  return buf;
}

function makeFakeGlbHierarchy() {
  const gltf = {
    asset: { version: "2.0", generator: "blender-test" },
    scene: 0,
    scenes: [{ name: "Scene", nodes: [0] }],
    nodes: [
      { name: "pelvis", translation: [0, 1.0, 0], children: [1, 4], mesh: 0 },
      { name: "torso", translation: [0, 0.5, 0], children: [2, 3], mesh: 0 },
      { name: "arm_l", translation: [-0.6, 0.2, 0], children: [5], mesh: 0 },
      { name: "arm_r", translation: [0.6, 0.2, 0], children: [6], mesh: 0 },
      { name: "leg_l", translation: [-0.3, -0.5, 0], mesh: 0 },
      { name: "wings", translation: [0, 0.3, -0.3], mesh: 0 },
      { name: "weapon_r", translation: [0.1, -0.4, 0.4], mesh: 0 },
    ],
    meshes: [
      {
        name: "UnitBox",
        primitives: [
          {
            attributes: { POSITION: 0 },
            indices: 1,
            material: 0,
          },
        ],
      },
    ],
    materials: [
      {
        name: "armor_white",
        pbrMetallicRoughness: {
          baseColorFactor: [0.8, 0.85, 0.9, 1.0],
          metallicFactor: 0.75,
          roughnessFactor: 0.25,
        },
        emissiveFactor: [0.0, 0.2, 0.3],
      },
    ],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: 36 },
      { buffer: 0, byteOffset: 36, byteLength: 6 },
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 3, type: "VEC3" },
      { bufferView: 1, componentType: 5123, count: 3, type: "SCALAR" },
    ],
    buffers: [{ byteLength: 44 }],
  };

  const jsonBytes = new TextEncoder().encode(JSON.stringify(gltf));
  const jsonPad = (4 - (jsonBytes.byteLength % 4)) % 4;
  const jsonLen = jsonBytes.byteLength + jsonPad;
  const binLen = 44;
  const totalLen = 12 + 8 + jsonLen + 8 + binLen;
  const buf = new Uint8Array(totalLen);
  const view = new DataView(buf.buffer);

  view.setUint32(0, 0x46546c67, true);
  view.setUint32(4, 2, true);
  view.setUint32(8, totalLen, true);
  view.setUint32(12, jsonLen, true);
  view.setUint32(16, 0x4e4f534a, true);
  buf.set(jsonBytes, 20);
  for (let i = 0; i < jsonPad; i += 1) buf[20 + jsonBytes.byteLength + i] = 0x20;

  const binOff = 20 + jsonLen;
  view.setUint32(binOff, binLen, true);
  view.setUint32(binOff + 4, 0x004e4942, true);
  const posOff = binOff + 8;
  const verts = [0, 0, 0, 0.5, 0, 0, 0, 0.5, 0];
  for (let i = 0; i < verts.length; i += 1) {
    view.setFloat32(posOff + i * 4, verts[i], true);
  }
  const idxOff = posOff + 36;
  view.setUint16(idxOff, 0, true);
  view.setUint16(idxOff + 2, 1, true);
  view.setUint16(idxOff + 4, 2, true);

  return buf;
}

test("dist/studio/3d-studio.{html,css,js} emit v2 split-arena DOM and strict CSP", async () => {
  await buildShell();
  const distStudioDir = join(pkgRoot, "dist", "studio");
  const html = await readFile(join(distStudioDir, "3d-studio.html"), "utf8");
  const css = await readFile(join(distStudioDir, "3d-studio.css"), "utf8");
  const js = await readFile(join(distStudioDir, "3d-studio.js"), "utf8");

  assert.ok(
    html.includes("media-src 'self' blob:"),
    "3d-studio.html CSP must include media-src 'self' blob:",
  );
  assert.ok(html.includes("connect-src 'none'"));
  assert.ok(html.includes("object-src 'none'"));
  assert.equal(/(https?:\/\/|cdn\.jsdelivr|unpkg\.com)/i.test(html + css + js), false);

  for (const id of [
    "btn-split-arena",
    "select-scene-preset",
    "input-import-glb",
    "btn-import-glb",
    "btn-deploy-battle",
    "btn-record-studio",
    "viewport-stage",
    "arena-preview-viewport",
    "arena-left-timer",
    "arena-right-timer",
    "arena-glb-telemetry",
    "studio-recording-download",
  ]) {
    assert.ok(html.includes(`id="${id}"`), `Missing element #${id} in 3d-studio.html`);
  }
  assert.ok(html.includes('data-layout="single"'), "Default viewport layout must be single");
  assert.ok(css.includes('[data-layout="split-arena"]'));
});

test("parseGlbBytes round-trips buildGlbBytes, preserves rig hierarchy, and rejects malformed buffers", async () => {
  const codec = await loadGlbCodec();

  const glbBytes = codec.buildGlbBytes([
    {
      uuid: "n1",
      name: "hero-torso",
      type: "Mesh",
      visible: true,
      position: [1.25, 2.5, -0.5],
      rotation: [0.1, 0.5, -0.2],
      scale: [1.5, 1.5, 1.5],
      material: {
        uuid: "m1",
        name: "cyan-alloy",
        type: "MeshStandardMaterial",
        color: "#64d2ff",
        emissive: "#081a24",
        metalness: 0.72,
        roughness: 0.24,
        opacity: 1,
        transparent: false,
        wireframe: false,
      },
      geometry: {
        type: "Tri",
        positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
        normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
        indices: new Uint32Array([0, 1, 2]),
        vertices: 3,
        triangles: 1,
      },
    },
  ]);

  const parsed = codec.parseGlbBytes(glbBytes);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.nodes.length, 1);
  assert.equal(parsed.totalTriangles, 1);
  assert.equal(parsed.nodes[0].name, "hero-torso");
  assert.equal(parsed.nodes[0].rigGroup, "torso");
  assert.equal(parsed.nodes[0].material.color, "#64d2ff");
  assert.ok(Math.abs(parsed.nodes[0].worldPosition[0] - 1.25) < 1e-4);
  assert.ok(Math.abs(parsed.nodes[0].worldPosition[1] - 2.5) < 1e-4);

  const rigBytes = makeFakeGlbHierarchy();
  const rigParsed = codec.parseGlbBytes(rigBytes);
  assert.equal(rigParsed.nodes.length, 7);
  for (const expectedRig of ["pelvis", "torso", "arm_l", "arm_r", "leg_l", "wings", "weapon_r"]) {
    assert.ok(rigParsed.rigGroups.includes(expectedRig), `Missing rigGroup ${expectedRig}`);
  }
  const weaponNode = rigParsed.nodes.find((n) => n.name === "weapon_r");
  assert.ok(weaponNode);
  assert.ok(Math.abs(weaponNode.worldPosition[1] - 1.3) < 1e-4);

  // Fail-closed checks
  const badMagic = new Uint8Array(glbBytes);
  new DataView(badMagic.buffer).setUint32(0, 0xdeadbeef, true);
  assert.throws(() => codec.parseGlbBytes(badMagic), /Invalid GLB magic/);

  const badVersion = new Uint8Array(glbBytes);
  new DataView(badVersion.buffer).setUint32(4, 99, true);
  assert.throws(() => codec.parseGlbBytes(badVersion), /Unsupported GLB version/);

  assert.throws(() => codec.parseGlbBytes(new Uint8Array(10)), /too short/);

  const oversized = new Uint8Array(codec.MAX_GLB_BYTES + 4);
  assert.throws(() => codec.parseGlbBytes(oversized), /exceeds/);

  // Hardened bounds / stride / NaN / null node / OOB index checks
  const validBin = new Uint8Array(48);
  const validDv = new DataView(validBin.buffer);
  [0, 0, 0, 1, 0, 0, 0, 1, 0].forEach((v, idx) => validDv.setFloat32(idx * 4, v, true));
  validDv.setUint16(36, 0, true);
  validDv.setUint16(38, 1, true);
  validDv.setUint16(40, 2, true);

  const baseGltf = () => ({
    asset: { version: "2.0" },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ name: "m", mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: 36 },
      { buffer: 0, byteOffset: 36, byteLength: 6 },
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 3, type: "VEC3" },
      { bufferView: 1, componentType: 5123, count: 3, type: "SCALAR" },
    ],
  });

  const negStrideGltf = baseGltf();
  negStrideGltf.bufferViews[0].byteStride = -12;
  assert.throws(() => codec.parseGlbBytes(buildCustomGlb(negStrideGltf, validBin)), /byteStride/);

  const smallStrideGltf = baseGltf();
  smallStrideGltf.bufferViews[0].byteStride = 4;
  assert.throws(() => codec.parseGlbBytes(buildCustomGlb(smallStrideGltf, validBin)), /byteStride/);

  const shortBvGltf = baseGltf();
  shortBvGltf.bufferViews[0].byteLength = 24;
  assert.throws(() => codec.parseGlbBytes(buildCustomGlb(shortBvGltf, validBin)), /exceeds bufferView/);

  const negCountGltf = baseGltf();
  negCountGltf.accessors[0].count = -1;
  assert.throws(() => codec.parseGlbBytes(buildCustomGlb(negCountGltf, validBin)), /Invalid or missing glTF accessor/);

  const nullNodeGltf = baseGltf();
  nullNodeGltf.nodes = [null];
  assert.throws(() => codec.parseGlbBytes(buildCustomGlb(nullNodeGltf, validBin)), /Invalid glTF node/);

  const nanBin = new Uint8Array(validBin);
  new DataView(nanBin.buffer).setFloat32(0, Number.NaN, true);
  assert.throws(() => codec.parseGlbBytes(buildCustomGlb(baseGltf(), nanBin)), /Non-finite float/);

  const oobIdxBin = new Uint8Array(validBin);
  new DataView(oobIdxBin.buffer).setUint16(40, 99, true);
  assert.throws(() => codec.parseGlbBytes(buildCustomGlb(baseGltf(), oobIdxBin)), /out of bounds/);
});

test("3d-studio.js exposes v2 hooks, urban-cyberpunk qaAudit, GLB deploy/battle, and WebAudio recorder", async () => {
  await buildShell();
  const studioJs = await readFile(join(pkgRoot, "dist", "studio", "3d-studio.js"), "utf8");

  const makeEl = (tagName = "div") => ({
    tagName: tagName.toUpperCase(),
    className: "",
    value: "",
    checked: false,
    hidden: false,
    textContent: "",
    href: "",
    download: "",
    children: [],
    options: [],
    style: {},
    dataset: {},
    attrs: {},
    listeners: {},
    clientWidth: 1280,
    clientHeight: 720,
    width: 1280,
    height: 720,
    classList: {
      set: new Set(),
      toggle(cls, force) {
        if (force === undefined) {
          if (this.set.has(cls)) this.set.delete(cls);
          else this.set.add(cls);
        } else if (force) this.set.add(cls);
        else this.set.delete(cls);
      },
      add(cls) { this.set.add(cls); },
      remove(cls) { this.set.delete(cls); },
    },
    setAttribute(k, v) { this.attrs[k] = String(v); },
    getAttribute(k) { return this.attrs[k] ?? null; },
    addEventListener(type, fn) {
      if (!this.listeners[type]) this.listeners[type] = [];
      this.listeners[type].push(fn);
    },
    append(...items) {
      for (const item of items) {
        this.children.push(item);
        if (item.tagName === "OPTION") this.options.push(item);
      }
    },
    appendChild(item) { this.append(item); return item; },
    click() {},
  });

  const makeGlStub = () => ({
    VERTEX_SHADER: 0x8b31,
    FRAGMENT_SHADER: 0x8b30,
    COMPILE_STATUS: 0x8b81,
    LINK_STATUS: 0x8b82,
    ARRAY_BUFFER: 0x8892,
    ELEMENT_ARRAY_BUFFER: 0x8893,
    STATIC_DRAW: 0x88e4,
    FLOAT: 0x1406,
    UNSIGNED_INT: 0x1405,
    COLOR_BUFFER_BIT: 0x4000,
    DEPTH_BUFFER_BIT: 0x0100,
    DEPTH_TEST: 0x0b71,
    BLEND: 0x0be2,
    SRC_ALPHA: 0x0302,
    ONE_MINUS_SRC_ALPHA: 0x0303,
    POLYGON_OFFSET_FILL: 0x8037,
    TRIANGLES: 0x0004,
    LINES: 0x0001,
    RENDERER: 0x1f01,
    getExtension: () => ({ UNMASKED_RENDERER_WEBGL: 0x9246 }),
    getParameter: () => "Mock WebGL2 GPU",
    createShader: () => ({}),
    shaderSource() {},
    compileShader() {},
    getShaderParameter: () => true,
    getShaderInfoLog: () => "",
    deleteShader() {},
    createProgram: () => ({}),
    attachShader() {},
    linkProgram() {},
    getProgramParameter: () => true,
    getProgramInfoLog: () => "",
    deleteProgram() {},
    getUniformLocation: (_p, name) => ({ name }),
    createVertexArray: () => ({}),
    bindVertexArray() {},
    deleteVertexArray() {},
    createBuffer: () => ({}),
    bindBuffer() {},
    deleteBuffer() {},
    bufferData() {},
    enableVertexAttribArray() {},
    vertexAttribPointer() {},
    viewport() {},
    clearColor() {},
    clear() {},
    enable() {},
    disable() {},
    depthMask() {},
    blendFunc() {},
    polygonOffset() {},
    useProgram() {},
    uniformMatrix4fv() {},
    uniformMatrix3fv() {},
    uniform4f() {},
    uniform3fv() {},
    uniform1f() {},
    uniform1i() {},
    uniform1fv() {},
    uniform1iv() {},
    drawElements() {},
    drawArrays() {},
  });

  const els = new Map();
  for (const id of [
    "studio-workspace", "viewport-stage", "studio-viewport", "arena-preview-viewport", "webgl-fallback",
    "renderer-badge", "scene-tree-list", "node-count-pill",
    "stat-calls", "stat-tris", "stat-draws", "stat-viewport",
    "mat-target-select", "mat-target-badge", "mat-color", "mat-emissive",
    "mat-metalness", "mat-metalness-val", "mat-roughness", "mat-roughness-val",
    "mat-opacity", "mat-opacity-val", "mat-wireframe", "mat-visible",
    "light-target-select", "light-target-badge", "light-color", "light-intensity", "light-intensity-val",
    "light-cast-shadow", "cam-fov", "cam-fov-val", "cam-pos-readout", "cam-look-readout",
    "preset-iso", "preset-front", "preset-top", "btn-reset-cam", "btn-grid", "btn-wireframe",
    "btn-export-glb", "btn-export-obj", "btn-export-stl",
    "btn-split-arena", "select-scene-preset", "input-import-glb", "btn-import-glb",
    "btn-deploy-battle", "btn-record-studio", "studio-status-badge", "studio-recording-download",
    "arena-left-timer", "arena-right-timer", "arena-glb-telemetry",
  ]) {
    const tag = id.includes("viewport") && id !== "viewport-stage" ? "canvas" : "div";
    els.set(id, makeEl(tag));
  }
  els.get("viewport-stage").setAttribute("data-layout", "single");
  els.get("studio-viewport").getContext = (type) => (type === "webgl2" ? makeGlStub() : null);
  els.get("arena-preview-viewport").getContext = (type) => (type === "webgl2" ? makeGlStub() : null);

  let fakeMode = "normal";
  const fake2dCtx = {
    fillStyle: "#000",
    font: "",
    fillRect() {},
    fillText() {},
    drawImage() {},
    getImageData(_x, _y, w, h) {
      const buf = new Uint8ClampedArray(w * h * 4);
      if (fakeMode === "normal") {
        for (let i = 0; i < w * h; i += 1) {
          buf[i * 4] = 80;
          buf[i * 4 + 1] = 110;
          buf[i * 4 + 2] = 140;
          buf[i * 4 + 3] = 255;
        }
      }
      return { data: buf };
    },
  };

  class FakeAudioContext {
    constructor() {
      this.state = "suspended";
      this.currentTime = 0;
    }
    async resume() { this.state = "running"; }
    async close() { this.state = "closed"; }
    createMediaStreamDestination() {
      return { stream: { getAudioTracks: () => [{ kind: "audio", stop() {} }] } };
    }
    createGain() {
      return {
        gain: { value: 0, setValueAtTime() {}, exponentialRampToValueAtTime() {} },
        connect() {},
      };
    }
    createOscillator() {
      return {
        type: "sine",
        frequency: { value: 110, setValueAtTime() {}, exponentialRampToValueAtTime() {} },
        connect() {},
        start() {},
        stop() {},
      };
    }
  }

  class FakeMediaRecorder {
    static isTypeSupported(mime) {
      return mime.includes("vp9,opus");
    }
    constructor(_stream, opts) {
      this.mimeType = opts?.mimeType || "video/webm";
      this.state = "inactive";
      this.ondataavailable = null;
      this.onstop = null;
    }
    start() {
      this.state = "recording";
      if (this.ondataavailable) {
        this.ondataavailable({ data: new FakeBlob([new Uint8Array(2048)], { type: this.mimeType }) });
      }
    }
    stop() {
      this.state = "inactive";
      if (this.onstop) this.onstop();
    }
  }

  class FakeBlob {
    constructor(parts, opts = {}) {
      this.type = opts.type || "application/octet-stream";
      let total = 0;
      const chunks = [];
      for (const p of parts) {
        if (p instanceof FakeBlob) {
          chunks.push(p._buf);
          total += p._buf.byteLength;
        } else if (p instanceof Uint8Array) {
          chunks.push(p);
          total += p.byteLength;
        }
      }
      this._buf = new Uint8Array(total);
      let off = 0;
      for (const c of chunks) {
        this._buf.set(c, off);
        off += c.byteLength;
      }
      this.size = this._buf.byteLength;
    }
    async arrayBuffer() {
      return this._buf.buffer;
    }
  }

  const windowObj = { devicePixelRatio: 1, addEventListener() {} };
  const bodyEl = makeEl("body");
  const rafQueue = new Map();
  let nextRafId = 1;

  vm.runInNewContext(studioJs, {
    window: windowObj,
    document: {
      body: bodyEl,
      getElementById: (id) => els.get(id) ?? null,
      createElement: (tag) => {
        const el = makeEl(tag);
        if (tag === "canvas") {
          el.getContext = (type) => (type === "2d" ? fake2dCtx : null);
          el.captureStream = () => ({ getVideoTracks: () => [{ kind: "video", stop() {} }] });
        }
        return el;
      },
    },
    requestAnimationFrame: (cb) => {
      const id = nextRafId++;
      rafQueue.set(id, cb);
      return id;
    },
    cancelAnimationFrame: (id) => { rafQueue.delete(id); },
    AudioContext: FakeAudioContext,
    MediaRecorder: FakeMediaRecorder,
    MediaStream: class {
      constructor(tracks) { this._tracks = tracks; }
      getTracks() { return this._tracks; }
    },
    Blob: FakeBlob,
    URL: { createObjectURL: () => "blob:mock", revokeObjectURL() {} },
    TextEncoder,
    TextDecoder,
    atob: (s) => Buffer.from(s, "base64").toString("binary"),
    btoa: (s) => Buffer.from(s, "binary").toString("base64"),
    Uint8Array,
    Uint8ClampedArray,
    Float32Array,
    Int32Array,
    Uint32Array,
    DataView,
    Buffer,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
  });

  assert.ok(windowObj.__cairnThreeDevTools);
  assert.equal(windowObj.__CAIRN_THREE_DEVTOOLS__, windowObj.__cairnThreeDevTools);
  assert.equal(windowObj.__cairn3d, windowObj.__cairnThreeDevTools);

  const api = windowObj.__cairnThreeDevTools;
  assert.ok(api.detect().capabilities.includes("qa_audit"));
  assert.ok(api.detect().capabilities.includes("studio_action"));
  assert.ok(api.detect().capabilities.includes("record_video"));

  // Default scene QA pass
  const qaDefault = api.qaAudit();
  assert.equal(qaDefault.ok, true);
  assert.equal(qaDefault.passed, true);
  assert.equal(qaDefault.luminance.isBlank, false);
  assert.equal(qaDefault.issues.length, 0);

  // Switch to split-arena + urban-cyberpunk preset
  const splitRes = api.studioAction({ studioOp: "set_layout", layout: "split-arena" });
  assert.equal(splitRes.ok, true);
  assert.equal(els.get("viewport-stage").getAttribute("data-layout"), "split-arena");

  const presetRes = api.studioAction({
    studioOp: "load_scene_preset",
    preset: "urban-cyberpunk",
  });
  assert.equal(presetRes.ok, true);
  assert.equal(presetRes.preset, "urban-cyberpunk");
  assert.ok(presetRes.nodeCount > 10);

  const qaCyber = api.qaAudit();
  assert.equal(qaCyber.passed, true, `Expected cyberpunk QA pass, got: ${JSON.stringify(qaCyber.issues)}`);

  // Blank frame check
  fakeMode = "blank";
  const qaBlank = api.qaAudit();
  assert.equal(qaBlank.passed, false);
  assert.equal(qaBlank.luminance.isBlank, true);
  assert.ok(qaBlank.issues.some((i) => i.code === "BLANK_FRAME"));
  fakeMode = "normal";

  // Load valid semantic-rig GLB via base64
  const rigGlbB64 = Buffer.from(makeFakeGlbHierarchy()).toString("base64");
  const loadRes = api.studioAction({
    studioOp: "load_glb_base64",
    glbBase64: rigGlbB64,
    label: "mecha_raijin.glb",
    elapsedSec: 4.2,
  });
  assert.equal(loadRes.ok, true);
  assert.equal(loadRes.parts, 7);
  assert.ok(loadRes.rigGroups.includes("weapon_r"));
  assert.ok(els.get("arena-right-timer").textContent.includes("4.2s"));

  // Malformed GLB must fail closed without throwing
  const badLoad = api.studioAction({
    studioOp: "load_glb_base64",
    glbBase64: Buffer.from("not-a-glb-file").toString("base64"),
  });
  assert.equal(badLoad.ok, false);
  assert.ok(badLoad.error);

  // Deploy & seek deterministic battle timeline
  const deployRes = api.studioAction({ studioOp: "deploy_battle" });
  assert.equal(deployRes.ok, true);
  assert.equal(deployRes.enemySpawned, true);

  for (const t of [0.8, 2.0, 3.6, 6.0]) {
    const seekRes = api.studioAction({ studioOp: "seek_timeline", timeSec: t });
    assert.equal(seekRes.ok, true);
    assert.equal(seekRes.timeSec, t);
  }
  const qaBattle = api.qaAudit();
  assert.equal(qaBattle.passed, true, `Expected battle QA pass, got: ${JSON.stringify(qaBattle.issues)}`);

  // Native WebAudio + MediaRecorder recording
  const recRes = await api.recorder.recordTimeline({
    durationMs: 260,
    fps: 30,
    includeAudio: true,
  });
  assert.equal(recRes.ok, true);
  assert.equal(recRes.hasAudioTrack, true);
  assert.equal(recRes.bytes, 2048);
  assert.ok(recRes.dataBase64 && recRes.dataBase64.length > 0);
  assert.equal(api.recorder.getStatus().recording, false);

  // Close-up camera triggers FRUSTUM_EDGE_CLIP + suggestedPatch via public API
  api.setCameraPose({ position: [1.5, 0.8, 1.5], lookAt: [0, 0.9, 0], fov: 42 });
  const qaZoomed = api.qaAudit();
  assert.equal(qaZoomed.passed, false);
  const edgeIssue = qaZoomed.issues.find((i) => i.code === "FRUSTUM_EDGE_CLIP");
  assert.ok(edgeIssue, "Expected FRUSTUM_EDGE_CLIP issue on close-up camera");
  assert.equal(edgeIssue.suggestedPatch?.action, "camera_pose");
  assert.equal(Array.isArray(edgeIssue.suggestedPatch?.position), true);
  assert.equal(Array.isArray(edgeIssue.suggestedPatch?.lookAt), true);

  // Behind-camera view must not invert NDC via |clipW| and marks behind nodes edgeClipped
  api.setCameraPose({ position: [0, 1, 10], lookAt: [0, 1, 20], fov: 42 });
  const qaBehind = api.qaAudit();
  assert.equal(qaBehind.ok, true);
  assert.ok(qaBehind.nodes.every((n) => Number.isFinite(n.ndcMin[0]) && Number.isFinite(n.ndcMax[1])));
  assert.ok(qaBehind.nodes.some((n) => n.edgeClipped), "Behind-camera nodes must be flagged edgeClipped");

  // Unknown layout/preset fail closed; data URI prefix stripped in load_glb_base64
  assert.equal(api.studioAction({ studioOp: "set_layout", layout: "bogus" }).ok, false);
  assert.equal(api.studioAction({ studioOp: "load_scene_preset", preset: "bogus" }).ok, false);
  const dataUriLoad = api.studioAction({
    studioOp: "load_glb_base64",
    glbBase64: `data:model/gltf-binary;base64,${rigGlbB64}`,
    label: "data-uri.glb",
  });
  assert.equal(dataUriLoad.ok, true);

  // set_timers guards non-finite numbers
  api.studioAction({ studioOp: "set_timers", leftSec: Number.NaN, leftLabel: "Battle" });
  assert.equal(els.get("arena-left-timer").textContent, "Battle · 0.0s");

  // set_hud toggles HUD visibility, triggers canvas resize, and validates visible
  const vpCanvas = els.get("studio-viewport");
  vpCanvas.clientWidth = 1280;
  vpCanvas.clientHeight = 704;
  const hideHudRes = api.studioAction({ studioOp: "set_hud", visible: false });
  assert.equal(hideHudRes.ok, true);
  assert.equal(hideHudRes.hudVisible, false);
  assert.equal(bodyEl.dataset.hudHidden, "true");
  assert.equal(els.get("studio-workspace").dataset.hudHidden, "true");
  assert.equal(els.get("viewport-stage").dataset.hudHidden, "true");
  assert.equal(vpCanvas.width, 1280);
  assert.equal(vpCanvas.height, 704);
  assert.equal(api.studioAction({ studioOp: "get_status" }).hudVisible, false);

  vpCanvas.clientWidth = 1280;
  vpCanvas.clientHeight = 720;
  const showHudRes = api.studioAction({ studioOp: "set_hud", visible: true });
  assert.equal(showHudRes.ok, true);
  assert.equal(showHudRes.hudVisible, true);
  assert.equal(bodyEl.dataset.hudHidden, "false");
  assert.equal(vpCanvas.height, 720);

  const defaultHideRes = api.studioAction({ studioOp: "set_hud" });
  assert.equal(defaultHideRes.ok, true);
  assert.equal(defaultHideRes.hudVisible, false);
  assert.equal(bodyEl.dataset.hudHidden, "true");
  assert.equal(api.studioAction({ studioOp: "set_hud", visible: "bogus" }).ok, false);

  // Concurrent start() + immediate stop() during AudioContext.resume() aborts cleanly
  const startPromise = api.recorder.start({ fps: 30, includeAudio: true });
  const abortStop = await api.recorder.stop();
  const startOutcome = await startPromise;
  assert.equal(abortStop.ok, false);
  assert.equal(startOutcome.ok, false);
  assert.equal(api.recorder.getStatus().recording, false);

  // Concurrent stop() calls share a single finalized stop outcome
  const recStart = await api.recorder.start({ fps: 30, includeAudio: false });
  assert.equal(recStart.ok, true);
  const [stopA, stopB] = await Promise.all([api.recorder.stop(), api.recorder.stop()]);
  assert.equal(stopA.ok, true);
  assert.equal(stopB.ok, true);
  assert.equal(stopA.bytes, stopB.bytes);
  assert.equal(api.recorder.getStatus().recording, false);
});

test("split-arena 640x660 layout collapses sidebars, preserves 1:1 aspect in recorder, and passes battle QA with 0 issues", async () => {
  await buildShell();
  const html = await readFile(join(pkgRoot, "dist", "studio", "3d-studio.html"), "utf8");
  const css = await readFile(join(pkgRoot, "dist", "studio", "3d-studio.css"), "utf8");
  const studioJs = await readFile(join(pkgRoot, "dist", "studio", "3d-studio.js"), "utf8");

  assert.match(css, /\[data-layout="split-arena"\][\s\S]*\.studio-sidebar[\s\S]*display:\s*none/);
  assert.match(
    css,
    /body\[data-hud-hidden="true"\][\s\S]*\.studio-toolbar[\s\S]*\.studio-sidebar[\s\S]*\.viewport-hud-bottom[\s\S]*\.arena-hud-badge[\s\S]*\.hud-pill[\s\S]*display:\s*none\s*!important/,
  );
  assert.match(css, /body\[data-hud-hidden="true"\]\s*\.viewport-stage[\s\S]*width:\s*100vw[\s\S]*height:\s*100vh/);
  assert.ok(html.includes('id="studio-workspace"'));
  assert.ok(html.includes("Blender GLB · 0.0s"));

  const makeEl = (tagName = "div") => ({
    tagName: tagName.toUpperCase(),
    className: "",
    value: "",
    checked: false,
    hidden: false,
    textContent: "",
    href: "",
    download: "",
    children: [],
    options: [],
    style: {},
    dataset: {},
    attrs: {},
    listeners: {},
    clientWidth: 1280,
    clientHeight: 720,
    width: 1280,
    height: 720,
    classList: {
      set: new Set(),
      toggle(cls, force) {
        if (force === undefined) {
          if (this.set.has(cls)) this.set.delete(cls);
          else this.set.add(cls);
        } else if (force) this.set.add(cls);
        else this.set.delete(cls);
      },
      add(cls) { this.set.add(cls); },
      remove(cls) { this.set.delete(cls); },
    },
    setAttribute(k, v) { this.attrs[k] = String(v); },
    getAttribute(k) { return this.attrs[k] ?? null; },
    addEventListener(type, fn) {
      if (!this.listeners[type]) this.listeners[type] = [];
      this.listeners[type].push(fn);
    },
    append(...items) {
      for (const item of items) {
        this.children.push(item);
        if (item.tagName === "OPTION") this.options.push(item);
      }
    },
    appendChild(item) { this.append(item); return item; },
    click() {},
  });

  const makeGlStub = () => ({
    VERTEX_SHADER: 0x8b31,
    FRAGMENT_SHADER: 0x8b30,
    COMPILE_STATUS: 0x8b81,
    LINK_STATUS: 0x8b82,
    ARRAY_BUFFER: 0x8892,
    ELEMENT_ARRAY_BUFFER: 0x8893,
    STATIC_DRAW: 0x88e4,
    FLOAT: 0x1406,
    UNSIGNED_INT: 0x1405,
    COLOR_BUFFER_BIT: 0x4000,
    DEPTH_BUFFER_BIT: 0x0100,
    DEPTH_TEST: 0x0b71,
    BLEND: 0x0be2,
    SRC_ALPHA: 0x0302,
    ONE_MINUS_SRC_ALPHA: 0x0303,
    POLYGON_OFFSET_FILL: 0x8037,
    TRIANGLES: 0x0004,
    LINES: 0x0001,
    RENDERER: 0x1f01,
    getExtension: () => ({ UNMASKED_RENDERER_WEBGL: 0x9246 }),
    getParameter: () => "Mock WebGL2 GPU",
    createShader: () => ({}),
    shaderSource() {},
    compileShader() {},
    getShaderParameter: () => true,
    getShaderInfoLog: () => "",
    deleteShader() {},
    createProgram: () => ({}),
    attachShader() {},
    linkProgram() {},
    getProgramParameter: () => true,
    getProgramInfoLog: () => "",
    deleteProgram() {},
    getUniformLocation: (_p, name) => ({ name }),
    createVertexArray: () => ({}),
    bindVertexArray() {},
    deleteVertexArray() {},
    createBuffer: () => ({}),
    bindBuffer() {},
    bufferData() {},
    enableVertexAttribArray() {},
    vertexAttribPointer() {},
    viewport() {},
    clearColor() {},
    clear() {},
    enable() {},
    disable() {},
    depthMask() {},
    blendFunc() {},
    polygonOffset() {},
    useProgram() {},
    uniformMatrix4fv() {},
    uniformMatrix3fv() {},
    uniform4f() {},
    uniform3fv() {},
    uniform1f() {},
    uniform1i() {},
    uniform1fv() {},
    uniform1iv() {},
    drawElements() {},
    drawArrays() {},
  });

  const els = new Map();
  for (const id of [
    "studio-workspace", "viewport-stage", "studio-viewport", "arena-preview-viewport", "webgl-fallback",
    "renderer-badge", "scene-tree-list", "node-count-pill",
    "stat-calls", "stat-tris", "stat-draws", "stat-viewport",
    "mat-target-select", "mat-target-badge", "mat-color", "mat-emissive",
    "mat-metalness", "mat-metalness-val", "mat-roughness", "mat-roughness-val",
    "mat-opacity", "mat-opacity-val", "mat-wireframe", "mat-visible",
    "light-target-select", "light-target-badge", "light-color", "light-intensity", "light-intensity-val",
    "light-cast-shadow", "cam-fov", "cam-fov-val", "cam-pos-readout", "cam-look-readout",
    "preset-iso", "preset-front", "preset-top", "btn-reset-cam", "btn-grid", "btn-wireframe",
    "btn-export-glb", "btn-export-obj", "btn-export-stl",
    "btn-split-arena", "select-scene-preset", "input-import-glb", "btn-import-glb",
    "btn-deploy-battle", "btn-record-studio", "studio-status-badge", "studio-recording-download",
    "arena-left-timer", "arena-right-timer", "arena-glb-telemetry",
  ]) {
    const tag = id.includes("viewport") && id !== "viewport-stage" ? "canvas" : "div";
    els.set(id, makeEl(tag));
  }
  const bodyEl = makeEl("body");
  els.get("viewport-stage").setAttribute("data-layout", "single");
  els.get("studio-viewport").getContext = (type) => (type === "webgl2" ? makeGlStub() : null);
  els.get("arena-preview-viewport").getContext = (type) => (type === "webgl2" ? makeGlStub() : null);

  // Simulate CSS collapsing sidebars on split-arena -> both panes become ~639x660
  const origSetAttr = els.get("viewport-stage").setAttribute.bind(els.get("viewport-stage"));
  els.get("viewport-stage").setAttribute = (k, v) => {
    origSetAttr(k, v);
    if (k === "data-layout" && v === "split-arena") {
      els.get("studio-viewport").clientWidth = 639;
      els.get("studio-viewport").clientHeight = 660;
      els.get("arena-preview-viewport").clientWidth = 639;
      els.get("arena-preview-viewport").clientHeight = 660;
    }
  };

  const drawCalls2d = [];
  const fillTextCalls2d = [];
  const fake2dCtx = {
    fillStyle: "#000",
    font: "",
    fillRect() {},
    fillText(...args) { fillTextCalls2d.push(args); },
    drawImage(...args) { drawCalls2d.push(args); },
    getImageData(_x, _y, w, h) {
      const buf = new Uint8ClampedArray(w * h * 4);
      for (let i = 0; i < w * h; i += 1) {
        buf[i * 4] = 80;
        buf[i * 4 + 1] = 110;
        buf[i * 4 + 2] = 140;
        buf[i * 4 + 3] = 255;
      }
      return { data: buf };
    },
  };

  class FakeMediaRecorder {
    static isTypeSupported() { return true; }
    constructor(_stream, opts) {
      this.mimeType = opts?.mimeType || "video/webm";
      this.state = "inactive";
      this.ondataavailable = null;
      this.onstop = null;
    }
    start() {
      this.state = "recording";
      this.ondataavailable?.({ data: new FakeBlob([new Uint8Array(512)], { type: this.mimeType }) });
    }
    stop() {
      this.state = "inactive";
      this.onstop?.();
    }
  }

  class FakeBlob {
    constructor(parts, opts = {}) {
      this.type = opts.type || "application/octet-stream";
      this._buf = parts[0] instanceof Uint8Array ? parts[0] : new Uint8Array(64);
      this.size = this._buf.byteLength;
    }
    async arrayBuffer() { return this._buf.buffer; }
  }

  const windowObj = { devicePixelRatio: 1, addEventListener() {} };
  vm.runInNewContext(studioJs, {
    window: windowObj,
    document: {
      body: bodyEl,
      getElementById: (id) => els.get(id) ?? null,
      createElement: (tag) => {
        const el = makeEl(tag);
        if (tag === "canvas") {
          el.getContext = (type) => (type === "2d" ? fake2dCtx : null);
          el.captureStream = () => ({ getVideoTracks: () => [{ kind: "video", stop() {} }] });
        }
        return el;
      },
    },
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
    MediaRecorder: FakeMediaRecorder,
    MediaStream: class {
      constructor(tracks) { this._tracks = tracks; }
      getTracks() { return this._tracks; }
    },
    Blob: FakeBlob,
    URL: { createObjectURL: () => "blob:mock", revokeObjectURL() {} },
    TextEncoder,
    TextDecoder,
    atob: (s) => Buffer.from(s, "base64").toString("binary"),
    btoa: (s) => Buffer.from(s, "binary").toString("base64"),
    Uint8Array,
    Uint8ClampedArray,
    Float32Array,
    Int32Array,
    Uint32Array,
    DataView,
    Buffer,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
  });

  const api = windowObj.__cairnThreeDevTools;
  api.studioAction({ studioOp: "set_layout", layout: "split-arena" });
  assert.equal(bodyEl.getAttribute("data-layout"), "split-arena");
  assert.equal(els.get("studio-workspace").getAttribute("data-layout"), "split-arena");
  assert.equal(els.get("viewport-stage").getAttribute("data-layout"), "split-arena");
  assert.equal(els.get("studio-viewport").width, 639);
  assert.equal(els.get("arena-preview-viewport").width, 639);

  api.studioAction({ studioOp: "load_scene_preset", preset: "urban-cyberpunk" });
  const qaScene = api.qaAudit();
  assert.equal(qaScene.passed, true);
  assert.equal(qaScene.issues.length, 0, `Unexpected urban-cyberpunk issues: ${JSON.stringify(qaScene.issues)}`);

  const loadRes = api.studioAction({
    studioOp: "load_glb_base64",
    glbBase64: Buffer.from(makeFakeGlbHierarchy()).toString("base64"),
    label: "mecha_raijin.glb",
    elapsedSec: 3.1,
  });
  assert.equal(loadRes.ok, true);
  assert.equal(els.get("arena-right-timer").textContent, "Blender GLB · 3.1s build");

  api.studioAction({ studioOp: "deploy_battle" });
  for (const t of [0.2, 0.8, 2.0, 3.5, 5.5, 6.0]) {
    api.studioAction({ studioOp: "seek_timeline", timeSec: t });
    const qaT = api.qaAudit();
    assert.equal(qaT.passed, true, `Failed QA at t=${t}: ${JSON.stringify(qaT.issues)}`);
    assert.equal(qaT.issues.length, 0, `Unexpected QA warnings/errors at t=${t}: ${JSON.stringify(qaT.issues)}`);
  }

  // Verify recordTimeline resets battle clock to 0.0s at frame 0, uses full-bleed 640x720 panes, and restores buffers
  drawCalls2d.length = 0;
  fillTextCalls2d.length = 0;
  const rec = await api.recorder.recordTimeline({ durationMs: 260, fps: 30, includeAudio: false });
  assert.equal(rec.ok, true);
  assert.equal(fillTextCalls2d[0]?.[0], "Battle · 0.0s / 6.0s");
  assert.equal(els.get("studio-viewport").width, 639);
  assert.equal(els.get("studio-viewport").height, 660);
  assert.equal(api.studioAction({ studioOp: "get_status" }).battleActive, false);
  const compCalls = drawCalls2d.filter((args) => args.length === 9);
  assert.ok(compCalls.length >= 2, "Expected 9-arg aspect-preserving drawImage calls in split-arena");
  for (const [_src, _sx, _sy, sw, sh, _dx, _dy, dw, dh] of compCalls) {
    assert.equal(sw, 640);
    assert.equal(sh, 720);
    assert.equal(dw, 640);
    assert.equal(dh, 720);
  }
});
