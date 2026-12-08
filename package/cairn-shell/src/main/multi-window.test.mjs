import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ShellPersistence } from "../../dist/lib/persistence.mjs";

const testDir = dirname(fileURLToPath(import.meta.url));
const pkgRoot = dirname(dirname(testDir));
const tempDirs = [];

async function loadEsbuild() {
  for (const p of [
    resolve(pkgRoot, "..", "cairn", "node_modules", "esbuild", "lib", "main.js"),
    resolve(pkgRoot, "node_modules", "esbuild", "lib", "main.js"),
  ]) {
    if (existsSync(p)) return await import(pathToFileURL(p).href);
  }
  return await import("esbuild");
}

async function buildMultiWindowHarness(dir) {
  const esbuild = await loadEsbuild();
  const stubFile = join(dir, "electron-stub.mjs");
  await writeFile(
    stubFile,
    `
      import { EventEmitter } from "node:events";
      let nextWcId = 1;
      let nextWinId = 1;
      export const contextMenus = [];
      export const openHandlers = new Map();
      export class WebContentsView {
        constructor() {
          const emitter = new EventEmitter();
          this.boundsCalls = [];
          this.webContents = Object.assign(emitter, {
            id: nextWcId++,
            loadedUrls: [],
            sent: [],
            focusCalls: 0,
            reloadCalls: 0,
            destroyed: false,
            isDestroyed() { return this.destroyed; },
            loadURL(u) { this.loadedUrls.push(u); return Promise.resolve(); },
            send(ch, data) { this.sent.push({ ch, data }); },
            focus() { this.focusCalls += 1; },
            reload() { this.reloadCalls += 1; },
            stop() {},
            print() {},
            openDevTools() {},
            findInPage() {},
            stopFindInPage() {},
            setAudioMuted() {},
            setZoomFactor() {},
            executeJavaScript() { return Promise.resolve(); },
            getURL() { return this.loadedUrls.at(-1) || ""; },
            getTitle() { return "Test"; },
            getZoomFactor() { return 1; },
            navigationHistory: { canGoBack: () => false, canGoForward: () => false, goBack() {}, goForward() {} },
            setWindowOpenHandler(fn) { openHandlers.set(this.id, fn); },
            close() { this.destroyed = true; this.emit("destroyed"); },
          });
        }
        setBackgroundColor() {}
        setBounds(r) { this.boundsCalls.push(r); }
      }
      export class BaseWindow extends EventEmitter {
        constructor(opts) {
          super();
          this.id = nextWinId++;
          this.opts = opts;
          this.bounds = {
            x: typeof opts.x === "number" ? opts.x : 100,
            y: typeof opts.y === "number" ? opts.y : 100,
            width: opts.width ?? 1440,
            height: opts.height ?? 900,
          };
          this.maximized = false;
          this.fullscreen = false;
          this.children = [];
          this.destroyed = false;
          this.contentView = {
            addChildView: (v) => { if (!this.children.includes(v)) this.children.push(v); },
            removeChildView: (v) => { this.children = this.children.filter((x) => x !== v); },
          };
        }
        getBounds() { return { ...this.bounds }; }
        getContentSize() { return [this.bounds.width, this.bounds.height]; }
        isDestroyed() { return this.destroyed; }
        isMaximized() { return this.maximized; }
        isFullScreen() { return this.fullscreen; }
        setFullScreen(v) { this.fullscreen = v; }
        setBackgroundColor() {}
        minimize() {} maximize() { this.maximized = true; } unmaximize() { this.maximized = false; }
        close() { if (this.destroyed) return; this.destroyed = true; this.emit("closed"); }
        show() {} restore() {} focus() { this.emit("focus"); } isMinimized() { return false; }
      }
      export const iconCalls = [];
      let customIcon = null;
      export function setMockIcon(icon) { customIcon = icon; }
      export const nativeImage = {
        createFromPath: (p) => {
          iconCalls.push(p);
          return customIcon ?? { isEmpty: () => true };
        },
      };
      export const session = {
        fromPartition: () => ({
          setUserAgent() {},
          on() {},
          clearStorageData: () => Promise.resolve(),
          clearCache: () => Promise.resolve(),
        }),
      };
      export const Menu = {
        buildFromTemplate: (tpl) => {
          contextMenus.push(tpl);
          return { popup() {} };
        },
      };
      export const clipboard = { writeText() {} };
    `,
    "utf8",
  );

  const stubUrl = pathToFileURL(stubFile).href;
  const stubPlugin = {
    name: "stub-electron-multi-window",
    setup(build) {
      build.onResolve({ filter: /^electron$/ }, () => ({ path: stubUrl, external: true }));
    },
  };

  const wmOut = join(dir, "wm.mjs");
  const tvOut = join(dir, "tv.mjs");
  await Promise.all([
    esbuild.build({
      entryPoints: [join(pkgRoot, "src", "main", "window-manager.ts")],
      outfile: wmOut, bundle: true, platform: "node", format: "esm", plugins: [stubPlugin], logLevel: "silent",
    }),
    esbuild.build({
      entryPoints: [join(pkgRoot, "src", "main", "tab-views.ts")],
      outfile: tvOut, bundle: true, platform: "node", format: "esm", plugins: [stubPlugin], logLevel: "silent",
    }),
  ]);
  const [wmMod, tvMod, electronStub] = await Promise.all([
    import(pathToFileURL(wmOut).href),
    import(pathToFileURL(tvOut).href),
    import(stubUrl),
  ]);
  return { wmMod, tvMod, electronStub };
}

function createManagers(wmMod, tvMod, dir) {
  const store = new ShellPersistence(dir);
  const events = [];
  let tm;
  const makeState = (windowId) => ({
    version: "2.1.0", chromeVersion: "156", electronVersion: "45", theme: "dark", resolvedTheme: "dark",
    windowId, activeSpaceId: tm.getActiveSpaceId(windowId), activeTabId: tm.getActiveTabId(windowId),
    activeOverlay: tm.getActiveOverlay(windowId), overlayAnchor: tm.getOverlayAnchor(windowId),
    windowMaximized: wm.isWindowMaximized(windowId), fullscreen: wm.isWindowFullscreen(windowId),
    canReopenClosedTab: store.canReopenClosedTab(), spaces: tm.getSpacesSummary(), tabs: tm.getTabsSummary(windowId),
    downloads: [], bookmarks: [], findState: tm.getFindState(windowId),
  });
  let stateDirty = false;
  const emitState = () => {
    if (stateDirty) return;
    stateDirty = true;
    queueMicrotask(() => { stateDirty = false; wm.broadcastState((id) => makeState(id)); });
  };
  const wm = new wmMod.WindowManager({
    preloadPath: join(pkgRoot, "dist", "preload-ui.cjs"),
    appPath: pkgRoot,
    getInitialTheme: () => "dark",
    getState: (windowId) => makeState(windowId),
    onWindowClosed: (id) => tm.handleWindowClosed(id),
    onWindowStateChanged: emitState,
    onWindowFocused: (id) => tm.handleWindowFocused(id),
    onUiKeyEvent: (input, ev, wc) => tm.handleKeyboardShortcut(input, ev, wc),
  });
  tm = new tvMod.TabViewManager({
    windowManager: wm,
    persistence: store,
    downloads: { attachToSession() {} },
    getHomeUrl: () => "file:///opt/cairn/assets/home.html",
    getUserAgent: () => "Mozilla/5.0",
    emitState,
    emitEvent: (event, data) => events.push({ event, data }),
  });
  return { wm, tm, events, store };
}

afterEach(async () => {
  while (tempDirs.length > 0) await rm(tempDirs.pop(), { recursive: true, force: true });
});

test("WindowManager cascades 2nd+ windows (+32,+32), wraps every 7 windows, and skips cascade when maximized", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cairn-mw-cascade-"));
  tempDirs.push(dir);
  const { wmMod, tvMod } = await buildMultiWindowHarness(dir);
  const { wm } = createManagers(wmMod, tvMod, dir);

  const wins = [];
  for (let i = 0; i < 9; i += 1) wins.push(wm.createWindow());

  assert.equal(wins[0].win.opts.x, undefined);
  assert.equal(wins[1].win.opts.x, 132);
  assert.equal(wins[1].win.opts.y, 132);
  assert.equal(wins[6].win.opts.x, 100 + 6 * 32);
  assert.equal(wins[7].win.opts.x, 100);
  assert.equal(wins[8].win.opts.x, 132);

  wins[8].win.maximize();
  const afterMax = wm.createWindow();
  assert.equal(afterMax.win.opts.x, undefined);
  assert.equal(afterMax.win.opts.y, undefined);

  for (const w of [...wins, afterMax]) w.win.close();
});

test("Overlays, find state, topbar webContents lookup, and keyboard shortcuts are isolated per window", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cairn-mw-iso-"));
  tempDirs.push(dir);
  const { wmMod, tvMod } = await buildMultiWindowHarness(dir);
  const { wm, tm } = createManagers(wmMod, tvMod, dir);

  const t1 = tm.newTabFromUi("https://one.example");
  const t2 = tm.newWindowFromUi("https://two.example");
  const w1 = t1.windowId;
  const w2 = t2.windowId;
  assert.notEqual(w1, w2);

  const m1 = wm.getWindow(w1);
  const m2 = wm.getWindow(w2);
  assert.equal(wm.getWindowIdForWebContents(m1.topBarView.webContents), w1);
  assert.equal(wm.getWindowIdForWebContents(m2.topBarView.webContents), w2);
  assert.equal(tm.getWindowIdForWebContents(t1.view.webContents), w1);
  assert.equal(tm.getWindowIdForWebContents(t2.view.webContents), w2);

  // Open menu overlay in Window #1 while Window #2 is active
  assert.equal(wm.getActiveWindowId(), w2);
  tm.openOverlay("menu", { x: 10, y: 10, width: 20, height: 20 }, w1);
  await new Promise((r) => setTimeout(r, 5));

  assert.equal(tm.getActiveOverlay(w1), "menu");
  assert.equal(tm.getActiveOverlay(w2), "none");
  assert.ok(m1.overlayView, "Window #1 should have overlayView created");
  assert.equal(m2.overlayView, null, "Window #2 overlayView must stay uncreated");
  assert.equal(wm.getWindowIdForWebContents(m1.overlayView.webContents), w1);

  const lastW1State = m1.topBarView.webContents.sent.findLast((m) => m.ch === "cairn:state")?.data;
  const lastW2State = m2.topBarView.webContents.sent.findLast((m) => m.ch === "cairn:state")?.data;
  assert.equal(lastW1State.activeOverlay, "menu");
  assert.equal(lastW2State.activeOverlay, "none");

  // Ctrl+R from Window #1's topBar reloads Window #1's active tab, not Window #2's
  let prevented = false;
  tm.handleKeyboardShortcut(
    { type: "keyDown", key: "r", control: true, alt: false, meta: false, shift: false },
    { preventDefault: () => { prevented = true; } },
    m1.topBarView.webContents,
  );
  assert.equal(prevented, true);
  assert.equal(t1.view.webContents.reloadCalls, 1);
  assert.equal(t2.view.webContents.reloadCalls, 0);

  // Escape in Window #1 closes Window #1's overlay without affecting Window #2
  tm.handleKeyboardShortcut(
    { type: "keyDown", key: "Escape", control: false, alt: false, meta: false, shift: false },
    { preventDefault: () => {} },
    m1.overlayView.webContents,
  );
  assert.equal(tm.getActiveOverlay(w1), "none");

  // Focusing Window #1 re-syncs global activeTabId to Window #1's tab
  m1.win.focus();
  assert.equal(wm.getActiveWindowId(), w1);
  assert.equal(tm.getActiveTabId(), t1.tabId);

  m2.win.close();
  m1.win.close();
  assert.equal(wm.getWindowIdForWebContents(m1.topBarView.webContents), undefined);
});

test("Tab lifecycle across windows: newWindow adoption, activateTab, last-tab secondary close, and host events", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cairn-mw-life-"));
  tempDirs.push(dir);
  const { wmMod, tvMod } = await buildMultiWindowHarness(dir);
  const { wm, tm, events } = createManagers(wmMod, tvMod, dir);

  // Cold start: single empty window gets adopted on correlationOnly / initial newWindow
  const bootWin = wm.ensureActiveWindow();
  const bootTab = tm.openTab({ url: "https://boot.example", newWindow: true, correlationOnly: true });
  assert.equal(bootTab.windowId, bootWin.windowId);
  assert.equal(wm.getWindowCount(), 1);

  // Once tabs exist, newWindowFromUi opens a 2nd window
  const w2Tab1 = tm.newWindowFromUi("https://w2-a.example");
  const w2Tab2 = tm.newTabFromUi("https://w2-b.example", undefined, w2Tab1.windowId);
  assert.notEqual(w2Tab1.windowId, bootWin.windowId);
  assert.equal(wm.getWindowCount(), 2);

  // Per-window getTabsSummary marks only that window's active tab as active
  const w1Summary = tm.getTabsSummary(bootWin.windowId);
  const w2Summary = tm.getTabsSummary(w2Tab1.windowId);
  assert.equal(w1Summary.find((t) => t.tabId === bootTab.tabId)?.active, true);
  assert.equal(w1Summary.find((t) => t.tabId === w2Tab2.tabId)?.active, false);
  assert.equal(w2Summary.find((t) => t.tabId === w2Tab2.tabId)?.active, true);

  // activateTab returns windowId and leaves global activeTabId on focused window when background window tab activates
  wm.getWindow(bootWin.windowId).win.focus();
  const actRes = tm.activateTab({ tabId: w2Tab1.tabId }, false);
  assert.deepEqual(actRes, { activated: true, windowId: w2Tab1.windowId });
  assert.equal(tm.getActiveTabId(w2Tab1.windowId), w2Tab1.tabId);
  assert.equal(tm.getActiveTabId(), bootTab.tabId);

  // Closing secondary window with 2 tabs emits tabClosedByUser for both tabs & re-syncs activeTabId
  events.length = 0;
  wm.getWindow(w2Tab1.windowId).win.close();
  assert.equal(wm.getWindowCount(), 1);
  assert.equal(events.filter((e) => e.event === "tabClosedByUser").length, 2);
  assert.equal(tm.getActiveTabId(), bootTab.tabId);

  // Open 3rd window with 1 tab; closing that last tab by user closes the secondary window
  const w3Tab = tm.newWindowFromUi("https://w3.example");
  assert.equal(wm.getWindowCount(), 2);
  events.length = 0;
  tm.closeTab({ tabId: w3Tab.tabId }, true);
  assert.equal(wm.getWindowCount(), 1);
  assert.equal(events.filter((e) => e.event === "tabClosedByUser").length, 1);

  // Closing the last tab of the ONLY window creates a fresh home tab instead of closing the window
  const beforeCount = wm.getWindowCount();
  tm.closeTab({ tabId: bootTab.tabId }, true);
  assert.equal(wm.getWindowCount(), beforeCount);
  assert.equal(tm.getTabsSummary(bootWin.windowId).length, 1);

  // Closing the final window emits 0 tabClosedByUser events (shell exiting)
  events.length = 0;
  wm.getWindow(bootWin.windowId).win.close();
  assert.equal(wm.getWindowCount(), 0);
  assert.equal(events.filter((e) => e.event === "tabClosedByUser").length, 0);
});

test("setWindowOpenHandler and context menu route new-window, popup, foreground-tab, and background-tab", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cairn-mw-open-"));
  tempDirs.push(dir);
  const { wmMod, tvMod, electronStub } = await buildMultiWindowHarness(dir);
  const { wm, tm } = createManagers(wmMod, tvMod, dir);

  const homeTab = tm.newTabFromUi("file:///opt/cairn/assets/home.html?theme=dark");
  const openFn = electronStub.openHandlers.get(homeTab.view.webContents.id);
  assert.equal(typeof openFn, "function");

  // Ignored schemes
  assert.deepEqual(openFn({ url: "javascript:void(0)", disposition: "foreground-tab", features: "" }), { action: "deny" });
  assert.deepEqual(openFn({ url: "cairn-ui://shell/topbar.html", disposition: "new-window", features: "" }), { action: "deny" });
  assert.equal(wm.getWindowCount(), 1);

  // about:blank popup from home.html opens a fresh Cairn home window
  openFn({ url: "about:blank", disposition: "foreground-tab", features: "noopener,noreferrer,popup" });
  assert.equal(wm.getWindowCount(), 2);
  const newWinId = wm.getActiveWindowId();
  assert.equal(tm.getActiveTab(newWinId).url, "file:///opt/cairn/assets/home.html");

  // Background tab stays in homeTab's window without stealing its active tab
  openFn({ url: "https://bg.example", disposition: "background-tab", features: "" });
  assert.equal(tm.getActiveTabId(homeTab.windowId), homeTab.tabId);
  assert.equal(tm.getTabsSummary(homeTab.windowId).filter((t) => t.windowId === homeTab.windowId).length, 2);

  // Context menu includes both Open Link in New Tab and Open Link in New Window
  const tabWc = homeTab.view.webContents;
  tabWc.emit("context-menu", {}, { linkURL: "https://link.example", editFlags: {} });
  const tpl = electronStub.contextMenus.at(-1);
  const newTabItem = tpl.find((i) => i.label === "Open Link in New Tab");
  const newWinItem = tpl.find((i) => i.label === "Open Link in New Window");
  assert.ok(newTabItem);
  assert.ok(newWinItem);

  newWinItem.click();
  assert.equal(wm.getWindowCount(), 3);

  for (const w of wm.getAllWindows()) w.win.close();
});

test("WindowManager caches resolved window icon per instance and treats empty icons as undefined", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cairn-mw-icon-"));
  tempDirs.push(dir);
  const iconFile = join(dir, "cairn-test.png");
  await writeFile(iconFile, "fake-png");
  const { wmMod, tvMod, electronStub } = await buildMultiWindowHarness(dir);

  const prevIconPath = process.env.CAIRN_ICON_PATH;
  process.env.CAIRN_ICON_PATH = iconFile;
  try {
    const fakeIcon = { isEmpty: () => false, id: "cached-cairn-icon" };
    electronStub.setMockIcon(fakeIcon);
    electronStub.iconCalls.length = 0;

    const { wm: wm1 } = createManagers(wmMod, tvMod, dir);
    const nonEmptyWins = [wm1.createWindow(), wm1.createWindow(), wm1.createWindow()];
    assert.equal(electronStub.iconCalls.length, 1);
    assert.equal(electronStub.iconCalls[0], iconFile);
    for (const m of nonEmptyWins) assert.equal(m.win.opts.icon, fakeIcon);
    for (const m of nonEmptyWins) m.win.close();

    // Fresh WindowManager instance keeps cache instance-scoped and treats empty icon as undefined
    electronStub.setMockIcon({ isEmpty: () => true });
    electronStub.iconCalls.length = 0;

    const { wm: wm2 } = createManagers(wmMod, tvMod, dir);
    const emptyWins = [wm2.createWindow(), wm2.createWindow(), wm2.createWindow()];
    assert.equal(electronStub.iconCalls.length, 1);
    assert.equal(electronStub.iconCalls[0], iconFile);
    for (const m of emptyWins) assert.equal(m.win.opts.icon, undefined);
    for (const m of emptyWins) m.win.close();
  } finally {
    if (prevIconPath === undefined) delete process.env.CAIRN_ICON_PATH;
    else process.env.CAIRN_ICON_PATH = prevIconPath;
  }
});

test("TabViewManager skips appendHistory for bundled home URLs while recording user file:// and https:// pages", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cairn-mw-home-hist-"));
  tempDirs.push(dir);
  const { wmMod, tvMod } = await buildMultiWindowHarness(dir);
  const { wm, tm, store } = createManagers(wmMod, tvMod, dir);

  const histCalls = [];
  const origAppendHistory = store.appendHistory.bind(store);
  store.appendHistory = async (url, title) => {
    histCalls.push({ url, title });
    return origAppendHistory(url, title);
  };

  const tab = tm.newTabFromUi("file:///opt/cairn/assets/home.html");
  const wc = tab.view.webContents;
  wc.emit("did-navigate", {}, "file:///opt/cairn/assets/home.html");
  wc.emit("did-stop-loading");
  assert.equal(histCalls.length, 0);

  const homeQueryUrl = "file:///opt/cairn/assets/home.html?theme=light&uptime=00:00:00";
  tm.navigate(homeQueryUrl, tab.windowId);
  wc.emit("did-navigate", {}, homeQueryUrl);
  wc.emit("did-stop-loading");
  assert.equal(histCalls.length, 0);

  const userFileUrl = "file:///tmp/user-notes.html";
  tm.navigate(userFileUrl, tab.windowId);
  wc.emit("did-navigate", {}, userFileUrl);
  wc.emit("did-stop-loading");

  const webUrl = "https://example.com";
  tm.navigate(webUrl, tab.windowId);
  wc.emit("did-navigate", {}, webUrl);
  wc.emit("did-stop-loading");

  assert.deepEqual(histCalls.map((c) => c.url), [userFileUrl, webUrl]);
  for (const w of wm.getAllWindows()) w.win.close();
});

test("Omnibox overlay skips overlayView focus on open and avoids stealing topbar focus on close while preserving menu focus", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cairn-mw-omnibox-"));
  tempDirs.push(dir);
  const { wmMod, tvMod } = await buildMultiWindowHarness(dir);
  const { wm, tm } = createManagers(wmMod, tvMod, dir);

  const tab = tm.newTabFromUi("https://example.com");
  const m = wm.getWindow(tab.windowId);
  const tabFocusBefore = tab.view.webContents.focusCalls;

  tm.openOverlay("omnibox", { x: 100, y: 8, width: 520, height: 34 }, tab.windowId);
  assert.equal(tm.getActiveOverlay(tab.windowId), "omnibox");
  assert.ok(m.overlayView);
  assert.equal(m.overlayView.webContents.focusCalls, 0);

  tm.closeOverlay(tab.windowId);
  assert.equal(tm.getActiveOverlay(tab.windowId), "none");
  assert.equal(tab.view.webContents.focusCalls, tabFocusBefore);

  tm.openOverlay("menu", { x: 10, y: 10, width: 20, height: 20 }, tab.windowId);
  assert.equal(m.overlayView.webContents.focusCalls, 1);

  tm.closeOverlay(tab.windowId);
  assert.equal(tab.view.webContents.focusCalls, tabFocusBefore + 1);

  for (const w of wm.getAllWindows()) w.win.close();
});
