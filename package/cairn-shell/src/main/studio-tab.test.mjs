import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import vm from "node:vm";
import { buildShell, loadEsbuild } from "../../scripts/build.mjs";
import { ShellPersistence } from "../../dist/lib/persistence.mjs";
import { INTERNAL_UI_HTML_ALLOWLIST } from "../../dist/lib/security.mjs";

const testDir = dirname(fileURLToPath(import.meta.url));
const pkgRoot = dirname(dirname(testDir));
const tempDirs = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop(), { recursive: true, force: true });
  }
});

test("cairn://3d build artifacts enforce strict CSP, zero external URLs/CDNs, zero inline scripts, and zero emojis", async () => {
  await buildShell();

  const shellPkg = JSON.parse(await readFile(join(pkgRoot, "package.json"), "utf8"));
  assert.deepEqual(shellPkg.dependencies ?? {}, {}, "cairn-shell must keep 0 runtime dependencies");
  assert.equal(INTERNAL_UI_HTML_ALLOWLIST.has("3d-studio.html"), false, "3d-studio.html must not enter INTERNAL_UI_HTML_ALLOWLIST");

  const distStudioDir = join(pkgRoot, "dist", "studio");
  const srcStudioDir = join(pkgRoot, "src", "studio");
  const expectedCsp =
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'none'; object-src 'none'; form-action 'none'; base-uri 'none'";

  const html = await readFile(join(distStudioDir, "3d-studio.html"), "utf8");
  const css = await readFile(join(distStudioDir, "3d-studio.css"), "utf8");
  const js = await readFile(join(distStudioDir, "3d-studio.js"), "utf8");
  const srcTs = await readFile(join(srcStudioDir, "3d-studio.ts"), "utf8");

  assert.ok(html.includes(expectedCsp), "3d-studio.html missing strict offline CSP");
  assert.match(html, /href=["']\.\/3d-studio\.css["']/);
  const scriptTags = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
  assert.equal(scriptTags.length, 1);
  assert.match(scriptTags[0][1], /\bsrc=["']\.\/3d-studio\.js["']/);
  assert.equal(scriptTags[0][2].trim(), "", "3d-studio.html must not contain inline script bodies");

  const emojiRe = /\p{Extended_Pictographic}/u;
  const externalRe = /(https?:\/\/|cdn\.jsdelivr|unpkg\.com|cdnjs\.cloudflare|fonts\.googleapis|fonts\.gstatic)/i;
  for (const [label, content] of [
    ["dist/studio/3d-studio.html", html],
    ["dist/studio/3d-studio.css", css],
    ["dist/studio/3d-studio.js", js],
    ["src/studio/3d-studio.ts", srcTs],
  ]) {
    assert.equal(emojiRe.test(content), false, `${label} must contain 0 emojis`);
    assert.equal(externalRe.test(content), false, `${label} must contain 0 external URLs or CDNs`);
  }

  for (const [label, code] of [
    ["src/studio/3d-studio.ts", srcTs],
    ["dist/studio/3d-studio.js", js],
  ]) {
    assert.equal(/\binnerHTML\b/.test(code), false, `${label} must never use innerHTML`);
    assert.equal(/\b(fetch|XMLHttpRequest|WebSocket|EventSource)\b/.test(code), false, `${label} must never perform network calls`);
  }
});

test("resolveStudioUrl and TabViewManager route cairn://3d to a sandboxed non-privileged WebContentsView", async () => {
  await buildShell();
  const dir = await mkdtemp(join(tmpdir(), "cairn-studio-route-"));
  tempDirs.push(dir);
  const esbuild = await loadEsbuild();

  const stubPath = join(dir, "electron-stub.mjs");
  await writeFile(
    stubPath,
    `
      import { EventEmitter } from "node:events";
      let nextWcId = 1;
      let nextWinId = 1;
      export const createdViews = [];
      export class WebContentsView {
        constructor(opts) {
          const emitter = new EventEmitter();
          this.opts = opts;
          this.webContents = Object.assign(emitter, {
            id: nextWcId++,
            loadedUrls: [],
            destroyed: false,
            isDestroyed() { return this.destroyed; },
            loadURL(u) { this.loadedUrls.push(u); return Promise.resolve(); },
            send() {},
            focus() {},
            setAudioMuted() {},
            setZoomFactor() {},
            getURL() { return this.loadedUrls.at(-1) || ""; },
            getTitle() { return "Cairn 3D Studio"; },
            getZoomFactor() { return 1; },
            navigationHistory: { canGoBack: () => false, canGoForward: () => false, goBack() {}, goForward() {} },
            setWindowOpenHandler() {},
            close() { this.destroyed = true; },
          });
          createdViews.push(this);
        }
        setBackgroundColor() {}
        setBounds() {}
      }
      export class BaseWindow extends EventEmitter {
        constructor() {
          super();
          this.id = nextWinId++;
          this.children = [];
          this.contentView = {
            addChildView: (v) => { if (!this.children.includes(v)) this.children.push(v); },
            removeChildView: (v) => { this.children = this.children.filter((x) => x !== v); },
          };
        }
        getBounds() { return { x: 0, y: 0, width: 1280, height: 800 }; }
        getContentSize() { return [1280, 800]; }
        isDestroyed() { return false; }
        isMaximized() { return false; }
        isFullScreen() { return false; }
        setBackgroundColor() {}
        show() {}
        focus() {}
        close() {}
      }
      export const nativeImage = { createFromPath: () => ({ isEmpty: () => true }) };
      export const nativeTheme = Object.assign(new EventEmitter(), { shouldUseDarkColors: true });
      export const session = {
        defaultSession: { setUserAgent() {}, setPermissionRequestHandler() {}, setPermissionCheckHandler() {}, setDevicePermissionHandler() {} },
        fromPartition: () => ({
          setUserAgent() {},
          setPermissionRequestHandler() {},
          setPermissionCheckHandler() {},
          setDevicePermissionHandler() {},
          on() {},
          protocol: { handle() {} },
        }),
      };
      export const app = {
        setName() {},
        getAppPath: () => ${JSON.stringify(pkgRoot)},
        whenReady: () => new Promise(() => {}),
        on() {},
        quit() {},
        exit() {},
        userAgentFallback: "",
        commandLine: { appendSwitch() {} },
      };
      export const protocol = { registerSchemesAsPrivileged() {} };
      export const ipcMain = { handle() {} };
      export const shell = { openPath: async () => "", showItemInFolder() {} };
      export const clipboard = { writeText() {} };
      export const screen = { getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } }), getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } }) };
      export const Menu = { buildFromTemplate: () => ({ popup() {} }) };
    `,
    "utf8",
  );

  const bundleOut = join(dir, "bundle.mjs");
  const entryPath = join(dir, "entry.ts");
  await writeFile(
    entryPath,
    `
      export { resolveStudioUrl } from ${JSON.stringify(join(pkgRoot, "src", "main", "shell-app.ts"))};
      export { TabViewManager } from ${JSON.stringify(join(pkgRoot, "src", "main", "tab-views.ts"))};
      export { WindowManager } from ${JSON.stringify(join(pkgRoot, "src", "main", "window-manager.ts"))};
      export { DownloadsManager } from ${JSON.stringify(join(pkgRoot, "src", "main", "downloads-bridge.ts"))};
    `,
    "utf8",
  );

  await esbuild.build({
    entryPoints: [entryPath],
    outfile: bundleOut,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    plugins: [
      {
        name: "stub-electron",
        setup(build) {
          build.onResolve({ filter: /^electron$/ }, () => ({ path: stubPath }));
        },
      },
    ],
    logLevel: "silent",
  });

  const { resolveStudioUrl, TabViewManager, WindowManager, DownloadsManager } = await import(pathToFileURL(bundleOut).href);

  const prevEnv = process.env.CAIRN_STUDIO_URL;
  try {
    delete process.env.CAIRN_STUDIO_URL;
    const expectedStudioHref = pathToFileURL(join(pkgRoot, "dist", "studio", "3d-studio.html")).href;
    assert.equal(resolveStudioUrl(pkgRoot), expectedStudioHref);
    assert.equal(resolveStudioUrl(join(dir, "missing-app-path")), "about:blank");

    process.env.CAIRN_STUDIO_URL = "file:///custom/studio.html";
    assert.equal(resolveStudioUrl(pkgRoot), "file:///custom/studio.html");
  } finally {
    if (prevEnv === undefined) delete process.env.CAIRN_STUDIO_URL;
    else process.env.CAIRN_STUDIO_URL = prevEnv;
  }

  const stateDir = join(dir, "state");
  const persistence = new ShellPersistence(stateDir);
  const downloads = new DownloadsManager({ stateDir });
  const windowManager = new WindowManager({
    preloadPath: join(pkgRoot, "dist", "preload-ui.cjs"),
    appPath: pkgRoot,
    getInitialTheme: () => "dark",
    getState: () => ({}),
    onWindowClosed: () => {},
    onWindowStateChanged: () => {},
  });
  const homeUrl = "file:///tmp/home.html";
  const studioUrl = resolveStudioUrl(pkgRoot);
  const tabManager = new TabViewManager({
    windowManager,
    persistence,
    downloads,
    getHomeUrl: () => homeUrl,
    getStudioUrl: () => studioUrl,
    getUserAgent: () => "Mozilla/5.0 Chrome/156.0.0.0 Safari/537.36",
    emitState: () => {},
    emitEvent: () => {},
    sessionPersistenceEnabled: false,
  });

  const studioTab = tabManager.openTab({ url: "cairn://3d" });
  assert.equal(studioTab.url, studioUrl);
  assert.equal(studioTab.view.webContents.loadedUrls.at(-1), studioUrl);

  const studioPrefs = studioTab.view.opts.webPreferences;
  assert.equal(studioPrefs.sandbox, true);
  assert.equal(studioPrefs.contextIsolation, true);
  assert.equal(studioPrefs.nodeIntegration, false);
  assert.equal(studioPrefs.preload, undefined, "cairn://3d must have zero preload-ui.cjs privilege");

  // Also test omnibox navigate("CAIRN://3D/") on an existing home tab
  const homeTab = tabManager.openTab({ url: homeUrl });
  assert.equal(homeTab.url, homeUrl);
  tabManager.navigate("CAIRN://3D/", homeTab.windowId);
  assert.equal(homeTab.url, studioUrl);
  assert.equal(homeTab.view.webContents.loadedUrls.at(-1), studioUrl);
});

test("dist/studio/3d-studio.js implements __cairnThreeDevTools v1, idleDrawDelta === 0, and valid GLB/OBJ/STL exports", async () => {
  await buildShell();
  const studioJs = await readFile(join(pkgRoot, "dist", "studio", "3d-studio.js"), "utf8");

  const makeEl = (tagName = "div") => ({
    tagName: tagName.toUpperCase(),
    className: "",
    value: "",
    checked: false,
    hidden: false,
    textContent: "",
    children: [],
    options: [],
    style: {},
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
        } else if (force) {
          this.set.add(cls);
        } else {
          this.set.delete(cls);
        }
      },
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
    appendChild(item) {
      this.append(item);
      return item;
    },
    click() {},
  });

  const glCalls = { drawElements: 0, drawArrays: 0 };
  const glStub = {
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
    drawElements() { glCalls.drawElements += 1; },
    drawArrays() { glCalls.drawArrays += 1; },
  };

  const els = new Map();
  for (const id of [
    "studio-viewport", "webgl-fallback", "renderer-badge", "scene-tree-list", "node-count-pill",
    "stat-calls", "stat-tris", "stat-draws", "stat-viewport",
    "mat-target-select", "mat-target-badge", "mat-color", "mat-emissive",
    "mat-metalness", "mat-metalness-val", "mat-roughness", "mat-roughness-val",
    "mat-opacity", "mat-opacity-val", "mat-wireframe", "mat-visible",
    "light-target-select", "light-target-badge", "light-color", "light-intensity", "light-intensity-val",
    "light-cast-shadow", "cam-fov", "cam-fov-val", "cam-pos-readout", "cam-look-readout",
    "preset-iso", "preset-front", "preset-top", "btn-reset-cam", "btn-grid", "btn-wireframe",
    "btn-export-glb", "btn-export-obj", "btn-export-stl",
  ]) {
    els.set(id, makeEl(id === "studio-viewport" ? "canvas" : "div"));
  }
  els.get("studio-viewport").getContext = (type) => (type === "webgl2" ? glStub : null);

  let nextRafId = 1;
  const rafQueue = new Map();
  const flushRaf = () => {
    const callbacks = [...rafQueue.values()];
    rafQueue.clear();
    for (const cb of callbacks) cb(16.7);
  };

  const windowObj = {
    devicePixelRatio: 1,
    addEventListener() {},
  };

  vm.runInNewContext(studioJs, {
    window: windowObj,
    document: {
      getElementById: (id) => els.get(id) ?? null,
      createElement: (tag) => makeEl(tag),
    },
    requestAnimationFrame: (cb) => {
      const id = nextRafId++;
      rafQueue.set(id, cb);
      return id;
    },
    TextEncoder,
    Uint8Array,
    Float32Array,
    Int32Array,
    Uint32Array,
    DataView,
    setTimeout,
    clearTimeout,
  });

  const api = windowObj.__cairnThreeDevTools;
  assert.ok(api, "window.__cairnThreeDevTools must be defined");
  assert.equal(api.version, "1.0.0");
  assert.equal(api.adapter, "cairn-studio");

  const det = api.detect();
  assert.equal(det.detected, true);
  assert.equal(det.adapter, "cairn-studio");
  assert.equal(det.renderer, "webgl2-native");
  assert.equal(det.hasScene, true);
  assert.equal(det.hasRenderer, true);
  assert.equal(det.hasCamera, true);

  const insp = api.inspect();
  assert.equal(insp.truncated, false);
  assert.equal(insp.nodes[0].name, "studio-scene");
  assert.equal(insp.nodes[0].depth, 0);
  const meshNames = insp.nodes.slice(1).map((n) => n.name);
  for (const required of ["hero-prism", "torus-ring", "calibration-sphere", "brushed-cylinder", "pedestal-disc", "ground-grid"]) {
    assert.ok(meshNames.includes(required), `Missing expected scene node ${required}`);
  }
  assert.equal(insp.lights.length, 3);
  assert.equal(insp.cameras.length, 1);

  const truncatedInsp = api.inspect({ maxNodes: 3 });
  assert.equal(truncatedInsp.truncated, true);
  assert.equal(truncatedInsp.nodes.length, 3);

  // Demand-driven rendering: initial render drew once, idle frames must draw 0 times
  const stats0 = api.getPerfStats();
  assert.equal(stats0.drawCountTotal, 1);
  assert.equal(rafQueue.size, 0, "no rAF should be scheduled while stationary");
  flushRaf();
  flushRaf();
  assert.equal(api.getPerfStats().drawCountTotal - stats0.drawCountTotal, 0, "idleDrawDelta must be 0");

  // Material patch schedules exactly 1 draw on next rAF
  const patchRes = api.patchMaterial({
    targetName: "hero-prism",
    material: { color: "#ff3366", metalness: 0.95, roughness: 0.12, wireframe: true },
  });
  assert.equal(patchRes.ok, true);
  assert.equal(patchRes.before.color, "#64d2ff");
  assert.equal(patchRes.after.color, "#ff3366");
  assert.equal(patchRes.after.wireframe, true);
  assert.equal(rafQueue.size, 1);
  flushRaf();
  assert.equal(api.getPerfStats().drawCountTotal, 2);
  flushRaf();
  assert.equal(api.getPerfStats().drawCountTotal, 2, "must return to idle after single redraw");

  const badPatch = api.patchMaterial({ targetName: "hero-prism", material: { color: "not-hex" } });
  assert.equal(badPatch.ok, false);
  assert.ok(badPatch.error);

  // Light tune
  const lightRes = api.tuneLight({
    targetName: "key-light",
    light: { color: "#ffd166", intensity: 4.5, position: [6, 8, 4], castShadow: false },
  });
  assert.equal(lightRes.ok, true);
  assert.equal(lightRes.after.color, "#ffd166");
  assert.equal(lightRes.after.intensity, 4.5);
  assert.deepEqual([...lightRes.after.position], [6, 8, 4]);
  assert.equal(lightRes.after.castShadow, false);
  flushRaf();
  assert.equal(api.getPerfStats().drawCountTotal, 3);

  // Camera pose
  const camRes = api.setCameraPose({ position: [2, 4, 6], lookAt: [0, 0.5, 0], fov: 55 });
  assert.equal(camRes.ok, true);
  assert.deepEqual([...camRes.position], [2, 4, 6]);
  assert.deepEqual([...camRes.lookAt], [0, 0.5, 0]);
  assert.equal(camRes.fov, 55);
  assert.equal(camRes.matrixWorld.length, 16);
  assert.equal(camRes.projectionMatrix.length, 16);
  assert.ok(camRes.matrixWorld.every((n) => Number.isFinite(n)));
  assert.ok(camRes.projectionMatrix.every((n) => Number.isFinite(n)));
  flushRaf();
  assert.equal(api.getPerfStats().drawCountTotal, 4);

  // Export GLB 2.0
  const glb = api.exportModel("glb");
  assert.equal(glb.format, "glb");
  assert.equal(glb.filename, "cairn-studio-scene.glb");
  assert.equal(glb.bytes, glb.data.byteLength);
  const glbView = new DataView(glb.data.buffer, glb.data.byteOffset, glb.data.byteLength);
  assert.equal(glbView.getUint32(0, true), 0x46546c67, "GLB magic header");
  assert.equal(glbView.getUint32(4, true), 2, "GLB version 2");
  assert.equal(glbView.getUint32(8, true), glb.bytes, "GLB total byte length");
  const jsonLen = glbView.getUint32(12, true);
  assert.equal(glbView.getUint32(16, true), 0x4e4f534a, "GLB JSON chunk type");
  const gltfJson = JSON.parse(new TextDecoder().decode(glb.data.slice(20, 20 + jsonLen)));
  assert.equal(gltfJson.asset.version, "2.0");
  assert.equal(gltfJson.meshes.length, 5);
  assert.equal(gltfJson.materials.length, 5);
  const binHeader = 20 + jsonLen;
  assert.equal(glbView.getUint32(binHeader + 4, true), 0x004e4942, "GLB BIN chunk type");

  // Export OBJ
  const obj = api.exportModel("obj");
  assert.equal(obj.format, "obj");
  assert.equal(obj.filename, "cairn-studio-scene.obj");
  const objText = new TextDecoder().decode(obj.data);
  assert.match(objText, /^# Cairn 3D Studio OBJ Export/m);
  assert.match(objText, /^o hero-prism$/m);
  assert.match(objText, /^v /m);
  assert.match(objText, /^vn /m);
  assert.match(objText, /^f \d+\/\/\d+/m);

  // Export STL
  const stl = api.exportModel("stl");
  assert.equal(stl.format, "stl");
  assert.equal(stl.filename, "cairn-studio-scene.stl");
  const stlView = new DataView(stl.data.buffer, stl.data.byteOffset, stl.data.byteLength);
  const triCount = stlView.getUint32(80, true);
  assert.ok(triCount > 500, `Expected > 500 triangles in STL, got ${triCount}`);
  assert.equal(stl.bytes, 84 + triCount * 50);
});
