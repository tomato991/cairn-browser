import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ControlServer } from "../../dist/lib/control-server.mjs";
import { ShellPersistence } from "../../dist/lib/persistence.mjs";
import {
  parseBootUrl,
  resolveInitialThemeChoice,
  resolveThemeBackgroundHex,
  resolveThemeChoice,
  THEME_BG_HEX,
} from "../../dist/lib/types.mjs";

const testDir = dirname(fileURLToPath(import.meta.url));
const pkgRoot = dirname(dirname(testDir));
const tempDirs = [];
const cleanupFns = [];

async function loadEsbuild() {
  const candidates = [
    resolve(pkgRoot, "..", "cairn", "node_modules", "esbuild", "lib", "main.js"),
    resolve(pkgRoot, "node_modules", "esbuild", "lib", "main.js"),
  ];
  for (const p of candidates) {
    if (existsSync(p)) return await import(pathToFileURL(p).href);
  }
  return await import("esbuild");
}

async function buildWithElectronStub(dir) {
  const esbuild = await loadEsbuild();
  const stubPlugin = {
    name: "stub-electron-events",
    setup(build) {
      build.onResolve({ filter: /^electron$/ }, () => ({ path: "electron", namespace: "stub" }));
      build.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
        contents: `
          import { EventEmitter } from "node:events";
          let nextWcId = 1;
          let nextWinId = 1;
          export const createdWindows = [];
          export const createdViews = [];
          export class WebContentsView {
            constructor() {
              const emitter = new EventEmitter();
              this.boundsCalls = [];
              this.bgColor = null;
              this.webContents = Object.assign(emitter, {
                id: nextWcId++,
                loadedUrls: [],
                sent: [],
                execCalls: 0,
                destroyed: false,
                isDestroyed() { return this.destroyed; },
                loadURL(u) { this.loadedUrls.push(u); return Promise.resolve(); },
                send(ch, data) { this.sent.push({ ch, data }); },
                executeJavaScript() { this.execCalls += 1; return Promise.resolve(); },
                focus() {},
                setAudioMuted() {},
                setZoomFactor() {},
                getURL() { return this.loadedUrls.at(-1) || ""; },
                getTitle() { return "Test"; },
                getZoomFactor() { return 1; },
                navigationHistory: { canGoBack: () => false, canGoForward: () => false },
                setWindowOpenHandler() {},
                close() { this.destroyed = true; this.emit("destroyed"); },
              });
              createdViews.push(this);
            }
            setBackgroundColor(c) { this.bgColor = c; }
            setBounds(r) { this.boundsCalls.push(r); }
          }
          export class BaseWindow extends EventEmitter {
            constructor(opts) {
              super();
              this.id = nextWinId++;
              this.opts = opts;
              this.children = [];
              this.showCalls = 0;
              this.focusCalls = 0;
              this.destroyed = false;
              this.contentView = {
                addChildView: (v) => { if (!this.children.includes(v)) this.children.push(v); },
                removeChildView: (v) => { this.children = this.children.filter((x) => x !== v); },
              };
              createdWindows.push(this);
            }
            getContentSize() { return [1440, 900]; }
            isDestroyed() { return this.destroyed; }
            isMaximized() { return false; }
            isFullScreen() { return false; }
            setFullScreen() {}
            setBackgroundColor(c) { this.opts.backgroundColor = c; }
            minimize() {} maximize() {} unmaximize() {}
            close() { this.destroyed = true; this.emit("closed"); }
            show() { this.showCalls += 1; }
            restore() {}
            focus() { this.focusCalls += 1; }
            isMinimized() { return false; }
          }
          export const nativeImage = { createFromPath: () => ({ isEmpty: () => true }) };
          export const session = {
            fromPartition: () => ({
              setUserAgent() {},
              on() {},
              clearStorageData: () => Promise.resolve(),
              clearCache: () => Promise.resolve(),
            }),
          };
          export const Menu = { buildFromTemplate: () => ({ popup() {} }) };
          export const clipboard = { writeText() {} };
        `,
        loader: "js",
      }));
    },
  };

  const wmOut = join(dir, "wm.mjs");
  const tvOut = join(dir, "tv.mjs");
  await Promise.all([
    esbuild.build({
      entryPoints: [join(pkgRoot, "src", "main", "window-manager.ts")],
      outfile: wmOut,
      bundle: true,
      platform: "node",
      format: "esm",
      plugins: [stubPlugin],
      logLevel: "silent",
    }),
    esbuild.build({
      entryPoints: [join(pkgRoot, "src", "main", "tab-views.ts")],
      outfile: tvOut,
      bundle: true,
      platform: "node",
      format: "esm",
      plugins: [stubPlugin],
      logLevel: "silent",
    }),
  ]);
  const [wmMod, tvMod] = await Promise.all([
    import(pathToFileURL(wmOut).href),
    import(pathToFileURL(tvOut).href),
  ]);
  return { wmMod, tvMod };
}

afterEach(async () => {
  while (cleanupFns.length > 0) await cleanupFns.pop()?.();
  while (tempDirs.length > 0) await rm(tempDirs.pop(), { recursive: true, force: true });
});

test("theme helpers match CAIRN_THEME and nativeTheme.shouldUseDarkColors to exact surface hex", () => {
  assert.equal(resolveInitialThemeChoice("  AURORA ", "dark"), "aurora");
  assert.equal(resolveInitialThemeChoice("invalid", "paper"), "paper");
  assert.equal(resolveThemeChoice("system", true), "dark");
  assert.equal(resolveThemeChoice("system", false), "light");

  for (const theme of ["dark", "light", "aurora", "amber", "crimson", "paper"]) {
    assert.equal(resolveThemeBackgroundHex(theme, false), THEME_BG_HEX[theme]);
    assert.equal(resolveThemeBackgroundHex(theme, true), THEME_BG_HEX[theme]);
  }
  assert.equal(resolveThemeBackgroundHex("system", true), THEME_BG_HEX.dark);
  assert.equal(resolveThemeBackgroundHex("system", false), THEME_BG_HEX.light);
});

test("parseBootUrl validates http/https/file/about and rejects unsafe or malformed values", () => {
  assert.equal(parseBootUrl(" https://example.com/start "), "https://example.com/start");
  assert.equal(parseBootUrl("http://127.0.0.1:9000/home.html"), "http://127.0.0.1:9000/home.html");
  assert.equal(parseBootUrl("file:///opt/cairn/assets/home.html"), "file:///opt/cairn/assets/home.html");
  assert.equal(parseBootUrl("about:blank"), "about:blank");

  for (const bad of [
    undefined,
    "",
    "   ",
    "not-a-url",
    "javascript:alert(1)",
    "data:text/html,<h1>x</h1>",
    "cairn-ui://shell/topbar.html",
    "https://example.com\ninjected",
  ]) {
    assert.equal(parseBootUrl(bad), null, `Expected parseBootUrl(${JSON.stringify(bad)}) to be null`);
  }
});

test("WindowManager creates hidden theme-matched BaseWindow and reveals cleanly on topBar + tab ready or safety cap", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cairn-reveal-"));
  tempDirs.push(dir);
  const { wmMod } = await buildWithElectronStub(dir);
  const { WindowManager } = wmMod;

  const stubState = () => ({
    version: "1.9.0", chromeVersion: "156", electronVersion: "45", theme: "aurora", resolvedTheme: "aurora",
    activeSpaceId: "default", activeTabId: null, activeOverlay: "none", windowMaximized: false, fullscreen: false,
    canReopenClosedTab: false, spaces: [], tabs: [], downloads: [], bookmarks: [],
    findState: { active: false, text: "", activeMatchOrdinal: 0, matches: 0 },
  });

  // 1. Cold boot with slow initial tab: must stay hidden until tab finishes or 180ms after topBar ready
  const wm1 = new WindowManager({
    preloadPath: join(pkgRoot, "dist", "preload-ui.cjs"),
    appPath: pkgRoot,
    getInitialTheme: () => "aurora",
    getState: stubState,
    onWindowClosed: () => {},
    onWindowStateChanged: () => {},
  });
  const m1 = wm1.createWindow();
  assert.equal(m1.win.opts.show, false);
  assert.equal(m1.win.opts.backgroundColor, THEME_BG_HEX.aurora);
  assert.equal(m1.win.showCalls, 0);
  assert.equal(m1.overlayView, null, "overlayView must not be eagerly created on cold boot");
  assert.equal(wm1.getOverlayView(m1.windowId), null);

  const tab1 = new m1.topBarView.constructor();
  wm1.mountTabView(m1.windowId, tab1);
  // focusWindow before reveal must not bypass the zero-flash reveal latch
  assert.equal(wm1.focusWindow({ windowId: m1.windowId }), true);
  assert.equal(m1.win.showCalls, 0);
  m1.topBarView.webContents.emit("did-finish-load");
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(m1.win.showCalls, 0, "Window should wait briefly for mounted initial tab after topBar ready");

  // dom-ready alone must not reveal before did-finish-load + compositor frame
  tab1.webContents.emit("dom-ready");
  assert.equal(m1.win.showCalls, 0);

  tab1.webContents.emit("did-finish-load");
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(tab1.webContents.execCalls, 1);
  assert.equal(m1.win.showCalls, 1);
  assert.equal(m1.win.focusCalls, 1);

  // focusWindow after reveal works normally
  assert.equal(wm1.focusWindow({ windowId: m1.windowId }), true);
  assert.equal(m1.win.showCalls, 2);
  assert.equal(m1.win.focusCalls, 2);

  // Opening an overlay lazily creates overlayView and loads OVERLAY_URL
  wm1.setOverlayState("menu");
  assert.ok(m1.overlayView, "overlayView must be created lazily on first overlay open");
  assert.equal(wm1.getOverlayView(m1.windowId), m1.overlayView);
  assert.equal(m1.overlayView.webContents.loadedUrls[0], "cairn-ui://shell/overlay.html");

  // Subsequent warm window: reveals on topBar ready without waiting on tab
  const m2 = wm1.createWindow();
  assert.equal(m2.win.opts.show, false);
  const tab2 = new m2.topBarView.constructor();
  wm1.mountTabView(m2.windowId, tab2);
  m2.topBarView.webContents.emit("did-finish-load");
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(m2.win.showCalls, 1, "Warm subsequent window must reveal immediately once topBar paints");
  m1.win.close();
  m2.win.close();

  // 2. Slow external tab safety cap (<= 180ms after topBar ready)
  const wm2 = new WindowManager({
    preloadPath: join(pkgRoot, "dist", "preload-ui.cjs"),
    appPath: pkgRoot,
    getInitialTheme: () => "dark",
    getState: stubState,
    onWindowClosed: () => {},
    onWindowStateChanged: () => {},
  });
  const mSlow = wm2.createWindow();
  const slowTab = new mSlow.topBarView.constructor();
  wm2.mountTabView(mSlow.windowId, slowTab);
  mSlow.topBarView.webContents.emit("did-finish-load");
  await new Promise((r) => setTimeout(r, 230));
  assert.equal(mSlow.win.showCalls, 1, "Slow initial tab must reveal via <=180ms safety cap after topBar ready");
  mSlow.win.close();

  // 3. Destroyed window guard must never call show()
  const wm3 = new WindowManager({
    preloadPath: join(pkgRoot, "dist", "preload-ui.cjs"),
    appPath: pkgRoot,
    getInitialTheme: () => "light",
    getState: stubState,
    onWindowClosed: () => {},
    onWindowStateChanged: () => {},
  });
  const mDestroyed = wm3.createWindow();
  assert.equal(mDestroyed.win.opts.backgroundColor, THEME_BG_HEX.light);
  mDestroyed.win.close();
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(mDestroyed.win.showCalls, 0);
});

test("TabViewManager.openTab pre-warms CAIRN_BOOT_URL on target window and exposes id/url via getTabsSummary", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cairn-boot-tab-"));
  tempDirs.push(dir);
  const { wmMod, tvMod } = await buildWithElectronStub(dir);
  const { WindowManager } = wmMod;
  const { TabViewManager } = tvMod;

  const store = new ShellPersistence(dir);
  let tm;
  const wm = new WindowManager({
    preloadPath: join(pkgRoot, "dist", "preload-ui.cjs"),
    appPath: pkgRoot,
    getInitialTheme: () => "dark",
    getState: () => ({
      version: "1.9.0", chromeVersion: "156", electronVersion: "45", theme: "dark", resolvedTheme: "dark",
      activeSpaceId: tm.getActiveSpaceId(), activeTabId: tm.getActiveTabId(), activeOverlay: "none",
      windowMaximized: false, fullscreen: false, canReopenClosedTab: false,
      spaces: tm.getSpacesSummary(), tabs: tm.getTabsSummary(), downloads: [], bookmarks: [],
      findState: tm.getFindState(),
    }),
    onWindowClosed: () => {},
    onWindowStateChanged: () => {},
  });
  tm = new TabViewManager({
    windowManager: wm,
    persistence: store,
    downloads: { attachToSession() {} },
    getHomeUrl: () => "file:///opt/cairn/assets/home.html",
    getUserAgent: () => "Mozilla/5.0",
    emitState: () => {},
    emitEvent: () => {},
  });

  const mainWin = wm.createWindow();
  const bootUrl = parseBootUrl("file:///opt/cairn/assets/home.html");
  const record = tm.openTab(bootUrl, { windowId: mainWin.windowId });
  assert.equal(record.windowId, mainWin.windowId);
  assert.equal(record.url, bootUrl);
  assert.equal(record.view.webContents.loadedUrls[0], bootUrl);
  assert.equal(tm.getActiveTabId(), record.tabId);
  assert.deepEqual(
    tm.getTabsSummary().map((t) => ({ tabId: t.tabId, url: t.url, active: t.active })),
    [{ tabId: record.tabId, url: bootUrl, active: true }],
  );
  mainWin.win.close();
});

test("ControlServer.emitEventAndFlush delivers shellClosingByUser without 25ms sleep before close", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cairn-zero-sleep-"));
  tempDirs.push(dir);
  const sockPath = join(dir, "ctl.sock");
  const server = new ControlServer(sockPath, {
    ping: () => ({ ok: true, pid: 1, electronVersion: "45", chromeVersion: "156", protocolVersion: 1 }),
    getState: () => ({}),
    createTab: () => ({ tabId: "t", correlationId: "c", windowId: 1, partition: "p" }),
    bindTarget: () => ({ ok: true }),
    closeTab: () => ({ closed: true, remainingTabs: 0 }),
    activateTab: () => ({ activated: true }),
    focusWindow: () => ({ focused: true }),
    newWindow: () => ({ tabId: "t", correlationId: "c", windowId: 1, partition: "p" }),
    setTheme: () => ({ applied: true, elapsedMs: 0 }),
    setSpaceState: () => ({ ok: true }),
    setHandOff: () => ({ ok: true }),
    closeSpace: () => ({ closedTabs: 0 }),
    openOverlay: () => ({ ok: true }),
  });
  await server.start();
  cleanupFns.push(() => server.close());

  const tNoClients = performance.now();
  await server.emitEventAndFlush("shellClosingByUser", { reason: "window-all-closed" }, 4);
  assert.ok(performance.now() - tNoClients < 5);

  const client = connect(sockPath);
  cleanupFns.push(() => client.destroy());
  await new Promise((r) => client.once("connect", r));

  let rx = "";
  const closedPromise = new Promise((res) => {
    client.on("data", (d) => { rx += d.toString("utf8"); });
    client.on("close", () => res(rx));
  });

  const start = performance.now();
  await server.emitEventAndFlush("shellClosingByUser", { reason: "window-all-closed" }, 4);
  const flushElapsedMs = performance.now() - start;
  await server.close();
  const payload = await closedPromise;

  assert.ok(flushElapsedMs < 15, `Expected zero-sleep flush (<15ms), got ${flushElapsedMs.toFixed(2)}ms`);
  const parsed = JSON.parse(payload.trim());
  assert.equal(parsed.event, "shellClosingByUser");
  assert.deepEqual(parsed.data, { reason: "window-all-closed" });
});
