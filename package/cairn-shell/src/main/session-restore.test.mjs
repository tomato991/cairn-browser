import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { loadEsbuild } from "../../scripts/build.mjs";
import { ShellPersistence } from "../../dist/lib/persistence.mjs";
import { resolvePartition } from "../../dist/lib/types.mjs";

const execFileAsync = promisify(execFile);
const testDir = dirname(fileURLToPath(import.meta.url));
const pkgRoot = dirname(dirname(testDir));
const tempDirs = [];

async function buildSessionHarness(dir) {
  const esbuild = await loadEsbuild();
  const stubFile = join(dir, "electron-stub.mjs");
  await writeFile(
    stubFile,
    `
      import { EventEmitter } from "node:events";
      let nextWcId = 1;
      let nextWinId = 1;
      export const createdViews = [];
      export const partitionCalls = [];
      export const screenWorkArea = { x: 0, y: 0, width: 1920, height: 1040 };
      export class WebContentsView {
        constructor(opts = {}) {
          const emitter = new EventEmitter();
          this.opts = opts;
          this.boundsCalls = [];
          this.webContents = Object.assign(emitter, {
            id: nextWcId++,
            loadedUrls: [],
            sent: [],
            zoomFactor: 1,
            muted: false,
            destroyed: false,
            isDestroyed() { return this.destroyed; },
            loadURL(u) { this.loadedUrls.push(u); return Promise.resolve(); },
            send(ch, data) { this.sent.push({ ch, data }); },
            focus() {},
            reload() {},
            stop() {},
            print() {},
            openDevTools() {},
            findInPage() {},
            stopFindInPage() {},
            setAudioMuted(v) { this.muted = v; },
            setZoomFactor(v) { this.zoomFactor = v; },
            executeJavaScript() { return Promise.resolve(); },
            getURL() { return this.loadedUrls.at(-1) || ""; },
            getTitle() { return "Restored Page"; },
            getZoomFactor() { return this.zoomFactor; },
            navigationHistory: { canGoBack: () => false, canGoForward: () => false },
            setWindowOpenHandler() {},
            close() { this.destroyed = true; this.emit("destroyed"); },
          });
          createdViews.push(this);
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
        getNormalBounds() { return { ...this.bounds }; }
        getContentSize() { return [this.bounds.width, this.bounds.height]; }
        isDestroyed() { return this.destroyed; }
        isMaximized() { return this.maximized; }
        isFullScreen() { return this.fullscreen; }
        setFullScreen(v) { this.fullscreen = v; }
        setBackgroundColor() {}
        minimize() {} maximize() { this.maximized = true; } unmaximize() { this.maximized = false; }
        close() {
          if (this.destroyed) return;
          this.emit("close");
          this.destroyed = true;
          this.emit("closed");
        }
        show() {} restore() {} focus() { this.emit("focus"); } isMinimized() { return false; }
      }
      export const screen = {
        getDisplayMatching: () => ({ workArea: { ...screenWorkArea } }),
        getPrimaryDisplay: () => ({ workArea: { ...screenWorkArea } }),
      };
      export const nativeImage = { createFromPath: () => ({ isEmpty: () => true }) };
      export const session = {
        fromPartition: (p) => {
          partitionCalls.push(p);
          return {
            setUserAgent() {},
            on() {},
            clearStorageData: () => Promise.resolve(),
            clearCache: () => Promise.resolve(),
          };
        },
      };
      export const Menu = { buildFromTemplate: () => ({ popup() {} }) };
      export const clipboard = { writeText() {} };
    `,
    "utf8",
  );

  const stubUrl = pathToFileURL(stubFile).href;
  const stubPlugin = {
    name: "stub-electron-session",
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

function createManagers(wmMod, tvMod, dir, opts = {}) {
  const store = new ShellPersistence(dir);
  let tm;
  const makeState = (windowId) => ({
    version: "2.1.0", chromeVersion: "156", electronVersion: "45", theme: "dark", resolvedTheme: "dark",
    windowId, activeSpaceId: tm.getActiveSpaceId(windowId), activeTabId: tm.getActiveTabId(windowId),
    activeOverlay: tm.getActiveOverlay(windowId), overlayAnchor: tm.getOverlayAnchor(windowId),
    windowMaximized: wm.isWindowMaximized(windowId), fullscreen: wm.isWindowFullscreen(windowId),
    canReopenClosedTab: store.canReopenClosedTab(), spaces: tm.getSpacesSummary(), tabs: tm.getTabsSummary(windowId),
    downloads: [], bookmarks: store.getBookmarks(), findState: tm.getFindState(windowId),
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
    onWindowClosing: (_id, remainingBeforeClose) => { if (remainingBeforeClose <= 1) void tm.beginQuitAndSaveSession(); },
    onWindowStateChanged: emitState,
    onWindowBoundsChanged: () => tm.scheduleSessionSave(),
    onWindowFocused: (id) => tm.handleWindowFocused(id),
  });
  tm = new tvMod.TabViewManager({
    windowManager: wm,
    persistence: store,
    downloads: { attachToSession() {} },
    getHomeUrl: () => "file:///opt/cairn/assets/home.html",
    getUserAgent: () => "Mozilla/5.0",
    emitState,
    emitEvent: () => {},
    sessionPersistenceEnabled: opts.sessionPersistenceEnabled,
  });
  return { wm, tm, store };
}

afterEach(async () => {
  while (tempDirs.length > 0) await rm(tempDirs.pop(), { recursive: true, force: true });
});

test("restoreSession materializes only active tab per window and lazily loads inactive tabs on activateTab", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cairn-sr-lazy-"));
  tempDirs.push(dir);
  const { wmMod, tvMod, electronStub } = await buildSessionHarness(dir);
  const { wm, tm, store } = createManagers(wmMod, tvMod, dir);

  await store.toggleBookmark("https://w1-lazy-profile.example", "Bookmarked Lazy");
  const w1Tabs = [
    { url: "https://w1-0.example", title: "W1-0", spaceId: "default", spaceName: "Default", isolation: "shared" },
    { url: "https://w1-lazy-profile.example", title: "Bookmarked Lazy", spaceId: "work", spaceName: "Work", isolation: "profile", profileId: "work-prof", zoomFactor: 1.5 },
    { url: "https://w1-active.example", title: "W1-Active", spaceId: "default", spaceName: "Default", isolation: "shared" },
    { url: "https://w1-3.example", title: "W1-3", spaceId: "default", spaceName: "Default", isolation: "shared" },
    { url: "https://w1-4.example", title: "W1-4", spaceId: "work", spaceName: "Work", isolation: "profile", profileId: "work-prof" },
  ];
  const w2Tabs = [
    { url: "https://w2-0.example", title: "W2-0", spaceId: "default", spaceName: "Default", isolation: "shared" },
    { url: "https://w2-1.example", title: "W2-1", spaceId: "default", spaceName: "Default", isolation: "shared" },
    { url: "https://w2-2.example", title: "W2-2", spaceId: "default", spaceName: "Default", isolation: "shared" },
    { url: "https://w2-active.example", title: "W2-Active", spaceId: "work", spaceName: "Work", isolation: "profile", profileId: "work-prof" },
    { url: "https://w2-4.example", title: "W2-4", spaceId: "default", spaceName: "Default", isolation: "shared" },
  ];
  await store.saveSession({
    version: 1,
    savedAt: Date.now(),
    activeWindowIndex: 0,
    windows: [
      { bounds: { x: 40, y: 60, width: 1200, height: 800 }, maximized: false, activeSpaceId: "default", activeTabIndex: 2, tabs: w1Tabs },
      { bounds: { x: 5000, y: 4000, width: 2400, height: 1800 }, maximized: true, activeSpaceId: "work", activeTabIndex: 3, tabs: w2Tabs },
    ],
  });

  const loaded = store.loadSessionSync();
  assert.ok(loaded);
  assert.equal(tm.restoreSession(loaded), true);
  assert.equal(wm.getWindowCount(), 2);

  // 2 topbar views + 2 active tab views = 4 total WebContentsViews (8 inactive tabs remain unmaterialized).
  const tabViewsAtBoot = electronStub.createdViews.filter((v) => !v.opts?.webPreferences?.preload);
  assert.equal(tabViewsAtBoot.length, 2);
  assert.deepEqual(
    tabViewsAtBoot.map((v) => v.webContents.loadedUrls[0]).sort(),
    ["https://w1-active.example", "https://w2-active.example"],
  );

  // Restored window 1 bounds and clamped window 2 bounds + maximized state.
  const wins = wm.getAllWindows();
  assert.deepEqual(wins[0].win.getBounds(), { x: 40, y: 60, width: 1200, height: 800 });
  assert.equal(wm.isWindowMaximized(wins[1].windowId), true);
  const clamped = wins[1].win.getBounds();
  assert.equal(clamped.width <= 1920 && clamped.height <= 1040, true);
  assert.equal(clamped.x >= 0 && clamped.x + clamped.width <= 1920, true);
  assert.equal(clamped.y >= 0 && clamped.y + clamped.height <= 1040, true);

  // All 10 tabs are projected in TabSummary; inactive tabs show loading:false and preserve bookmarked status.
  const allSummaries = tm.getTabsSummary(wins[0].windowId);
  assert.equal(allSummaries.length, 10);
  const lazyProfileSummary = allSummaries.find((t) => t.url === "https://w1-lazy-profile.example");
  assert.ok(lazyProfileSummary);
  assert.equal(lazyProfileSummary.loading, false);
  assert.equal(lazyProfileSummary.active, false);
  assert.equal(lazyProfileSummary.bookmarked, true);

  // Activating the lazy profile tab materializes exactly 1 new WebContentsView with the profile partition.
  const act1 = tm.activateTab({ tabId: lazyProfileSummary.tabId }, true);
  assert.equal(act1.activated, true);
  const tabViewsAfterFirstActivate = electronStub.createdViews.filter((v) => !v.opts?.webPreferences?.preload);
  assert.equal(tabViewsAfterFirstActivate.length, 3);
  const materializedView = tabViewsAfterFirstActivate[2];
  assert.equal(materializedView.opts.webPreferences.partition, resolvePartition("work", "profile", "work-prof"));
  assert.deepEqual(materializedView.webContents.loadedUrls, ["https://w1-lazy-profile.example"]);
  assert.equal(materializedView.webContents.zoomFactor, 1.5);

  // Re-activating the same tab reuses the materialized view without creating another or reloading.
  tm.activateTab({ tabId: lazyProfileSummary.tabId }, false);
  assert.equal(electronStub.createdViews.filter((v) => !v.opts?.webPreferences?.preload).length, 3);
  assert.equal(materializedView.webContents.loadedUrls.length, 1);

  for (const w of wm.getAllWindows()) w.win.close();
});

test("quitting latch and runtime ephemeral filter preserve shared/profile tabs across clean shutdown", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cairn-sr-quit-"));
  tempDirs.push(dir);
  const { wmMod, tvMod } = await buildSessionHarness(dir);
  const { wm, tm, store } = createManagers(wmMod, tvMod, dir);

  tm.newTabFromUi("https://shared-keep.example", "default");
  tm.openTab({ url: "https://profile-keep.example", spaceId: "work", spaceName: "Work", isolation: "profile", profileId: "p1" });
  const ephSpace = tm.newIsolatedSpace();
  tm.navigate("https://secret-ephemeral.example");
  assert.equal(ephSpace.isolation, "ephemeral");

  await tm.beginQuitAndSaveSession();
  await store.flush();

  // Simulate window teardown after quit latch; saved session must NOT be overwritten with empty windows.
  for (const w of wm.getAllWindows()) w.win.close();
  await store.flush();

  const fileStat = await stat(store.sessionPath);
  assert.equal(fileStat.mode & 0o777, 0o600);
  const raw = await readFile(store.sessionPath, "utf8");
  assert.equal(raw.includes("secret-ephemeral.example"), false);
  assert.equal(raw.includes("ephemeral"), false);

  const restored = store.loadSessionSync();
  assert.ok(restored);
  assert.equal(restored.windows.length, 1);
  assert.deepEqual(
    restored.windows[0].tabs.map((t) => t.url),
    ["https://shared-keep.example", "https://profile-keep.example"],
  );
});

test("sessionPersistenceEnabled:false preserves pre-existing session.json and shell-app gates restore/exit", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cairn-sr-optout-"));
  tempDirs.push(dir);
  const { wmMod, tvMod } = await buildSessionHarness(dir);
  const { wm, tm, store } = createManagers(wmMod, tvMod, dir, { sessionPersistenceEnabled: false });

  const existingPayload = JSON.stringify({
    version: 1,
    savedAt: 1700000000000,
    activeWindowIndex: 0,
    windows: [{
      maximized: false,
      activeSpaceId: "default",
      activeTabIndex: 0,
      tabs: [{ url: "https://preserved.example", title: "Preserved", spaceId: "default", spaceName: "Default", isolation: "shared" }],
    }],
  });
  await mkdir(dirname(store.sessionPath), { recursive: true });
  await writeFile(store.sessionPath, existingPayload, { mode: 0o600 });

  tm.newTabFromUi("https://transient-agent.example", "default");
  tm.scheduleSessionSave();
  await tm.beginQuitAndSaveSession();
  await store.flush();
  for (const w of wm.getAllWindows()) w.win.close();

  const afterRaw = await readFile(store.sessionPath, "utf8");
  assert.equal(afterRaw, existingPayload);

  const shellSrc = await readFile(join(pkgRoot, "src", "main", "shell-app.ts"), "utf8");
  assert.match(shellSrc, /CAIRN_SESSION_RESTORE\s*!==\s*"0"\s*&&\s*!sockPath\s*&&\s*!bootUrl/);
  assert.match(shellSrc, /beginQuitAndSaveSession\(\)/);
  assert.match(shellSrc, /QUIT_FLUSH_CAP_MS\s*=\s*500/);
  assert.match(shellSrc, /app\.exit\(exitCode\)/);
});

test("shell-app before-quit preserves non-zero process.exitCode and still runs persistence.flush() when beginQuitAndSaveSession rejects", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cairn-shell-quit-code-"));
  tempDirs.push(dir);
  const esbuild = await loadEsbuild();
  const outFile = join(dir, "shell-app-test.mjs");

  const electronStub = join(dir, "electron.mjs");
  const wmStub = join(dir, "wm.mjs");
  const tvStub = join(dir, "tv.mjs");
  const csStub = join(dir, "cs.mjs");
  const dlStub = join(dir, "dl.mjs");
  const pStub = join(dir, "persist.mjs");
  const secStub = join(dir, "sec.mjs");

  await Promise.all([
    writeFile(
      electronStub,
      `
        import { EventEmitter } from "node:events";
        export const app = Object.assign(new EventEmitter(), {
          setName() {},
          commandLine: { appendSwitch() {} },
          userAgentFallback: "Mozilla/5.0 Chrome/156.0.0.0 Electron/45.5.0",
          getAppPath: () => ${JSON.stringify(dir)},
          whenReady: () => Promise.resolve(),
          quit() { this.emit("before-quit", { preventDefault() {} }); },
          exit(code) { globalThis.__shellTestLog.exitCodes.push(code); },
        });
        globalThis.__shellTestLog.app = app;
        export const ipcMain = { handle() {} };
        export const nativeTheme = Object.assign(new EventEmitter(), { shouldUseDarkColors: true });
        export const protocol = { registerSchemesAsPrivileged() {} };
        export const session = {
          defaultSession: { setUserAgent() {} },
          fromPartition: () => ({ protocol: { handle() {} } }),
        };
        export const shell = { openPath: async () => "", showItemInFolder() {} };
      `,
    ),
    writeFile(
      wmStub,
      `
        export const UI_PARTITION = "persist:cairn-ui";
        export class WindowManager {
          constructor(opts) { globalThis.__shellTestLog.wmOpts = opts; }
          getActiveWindowId() { return 1; }
          ensureActiveWindow() { return { windowId: 1 }; }
          isWindowMaximized() { return false; }
          isWindowFullscreen() { return false; }
          broadcastState() {}
        }
      `,
    ),
    writeFile(
      tvStub,
      `
        export class TabViewManager {
          getActiveSpaceId() { return "default"; }
          getActiveTabId() { return null; }
          getActiveOverlay() { return "none"; }
          getOverlayAnchor() { return undefined; }
          getSpacesSummary() { return []; }
          getTabsSummary() { return []; }
          getFindState() { return { active: false, text: "", activeMatchOrdinal: 0, matches: 0 }; }
          newTabFromUi() { return { tabId: "t1", windowId: 1 }; }
          restoreSession() { return false; }
          async beginQuitAndSaveSession() {
            globalThis.__shellTestLog.beginQuitCalls += 1;
            throw new Error("simulated saveSession failure");
          }
        }
      `,
    ),
    writeFile(csStub, `export class ControlRpcError extends Error {} export class ControlServer {}`),
    writeFile(dlStub, `export class DownloadsManager { list() { return []; } }`),
    writeFile(
      pStub,
      `
        export const resolveStateDir = () => ${JSON.stringify(dir)};
        export const readStoredThemeChoice = () => "dark";
        export const writeStoredThemeChoice = async () => {};
        export class ShellPersistence {
          canReopenClosedTab() { return false; }
          getBookmarks() { return []; }
          loadSessionSync() { return null; }
          async flush() { globalThis.__shellTestLog.flushCalls += 1; }
        }
      `,
    ),
    writeFile(secStub, `export const installSessionSecurity = () => {}; export const isInternalUiNavigationAllowed = () => true; export const sanitizeOriginForLog = (u) => u; export const shouldEnableProcessPerSite = () => false;`),
  ]);

  await esbuild.build({
    entryPoints: [join(pkgRoot, "src", "main", "shell-app.ts")],
    outfile: outFile,
    bundle: true,
    platform: "node",
    format: "esm",
    plugins: [
      {
        name: "stub-shell-app-deps",
        setup(build) {
          build.onResolve({ filter: /^electron$/ }, () => ({ path: electronStub }));
          build.onResolve({ filter: /window-manager\.js$/ }, () => ({ path: wmStub }));
          build.onResolve({ filter: /tab-views\.js$/ }, () => ({ path: tvStub }));
          build.onResolve({ filter: /control-server\.js$/ }, () => ({ path: csStub }));
          build.onResolve({ filter: /downloads-bridge\.js$/ }, () => ({ path: dlStub }));
          build.onResolve({ filter: /persistence\.js$/ }, () => ({ path: pStub }));
          build.onResolve({ filter: /security\.js$/ }, () => ({ path: secStub }));
        },
      },
    ],
    logLevel: "silent",
  });

  const runnerPath = join(dir, "run-test.mjs");
  await writeFile(
    runnerPath,
    `
      import assert from "node:assert/strict";
      globalThis.__shellTestLog = { beginQuitCalls: 0, flushCalls: 0, exitCodes: [], unhandled: [] };
      process.on("unhandledRejection", (err) => { globalThis.__shellTestLog.unhandled.push(String(err)); });
      await import(${JSON.stringify(pathToFileURL(outFile).href)});
      await new Promise((r) => setTimeout(r, 30));
      // Trigger onWindowClosing rejection path too; must not emit unhandledRejection.
      globalThis.__shellTestLog.wmOpts.onWindowClosing(1, 1);
      await new Promise((r) => setTimeout(r, 20));
      process.exitCode = 7;
      globalThis.__shellTestLog.app.quit();
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(globalThis.__shellTestLog.unhandled.length, 0);
      assert.equal(globalThis.__shellTestLog.beginQuitCalls, 2);
      assert.equal(globalThis.__shellTestLog.flushCalls, 1);
      assert.deepEqual(globalThis.__shellTestLog.exitCodes, [7]);
      process.exitCode = 0;
    `,
  );

  await execFileAsync(process.execPath, [runnerPath], {
    env: { ...process.env, CAIRN_SHELL_SOCK: "", CAIRN_BOOT_URL: "" },
  });
});

test("beginQuitAndSaveSession is idempotent, restoreSession falls back when activeTabIndex is filtered, and unfocused window close preserves lazy tabs", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cairn-sr-hardening-"));
  tempDirs.push(dir);
  const { wmMod, tvMod, electronStub } = await buildSessionHarness(dir);
  const { wm, tm, store } = createManagers(wmMod, tvMod, dir);

  // Restore session where win1 has 2 valid tabs + 1 ephemeral tab, and activeTabIndex points to a filtered tab
  const restoredOk = tm.restoreSession({
    version: 1,
    savedAt: Date.now(),
    activeWindowIndex: 0,
    windows: [
      {
        maximized: false,
        activeSpaceId: "default",
        activeTabIndex: 1,
        tabs: [
          { url: "https://w1-first.example", title: "W1-First", spaceId: "default", spaceName: "Default", isolation: "shared" },
          { url: "https://w1-ephemeral.example", title: "Eph", spaceId: "eph", spaceName: "Eph", isolation: "ephemeral" },
          { url: "https://w1-lazy.example", title: "W1-Lazy", spaceId: "default", spaceName: "Default", isolation: "shared" },
        ],
      },
      {
        maximized: false,
        activeSpaceId: "default",
        activeTabIndex: 0,
        tabs: [
          { url: "https://w2-first.example", title: "W2-First", spaceId: "default", spaceName: "Default", isolation: "shared" },
        ],
      },
    ],
  });
  assert.equal(restoredOk, true);
  const wins = wm.getAllWindows();
  assert.equal(wins.length, 2);

  // w1's first valid tab must be materialized as fallback (since activeTabIndex=1 was skipped), w1-lazy stays lazy
  const w1Active = tm.getActiveTab(wins[0].windowId);
  assert.equal(w1Active?.url, "https://w1-first.example");
  assert.ok(w1Active?.view);
  const lazyTabBefore = tm.getTabsSummary(wins[0].windowId).find((t) => t.url === "https://w1-lazy.example");
  assert.ok(lazyTabBefore);

  // Force getActiveWindowId() -> null when closing sibling window 2: must NOT materialize w1-lazy or hijack w1 active tab
  const viewCountBeforeClose = electronStub.createdViews.length;
  const origGetActiveWindowId = wm.getActiveWindowId.bind(wm);
  wm.getActiveWindowId = () => null;
  wins[1].win.close();
  wm.getActiveWindowId = origGetActiveWindowId;

  assert.equal(electronStub.createdViews.length, viewCountBeforeClose, "closing sibling with null activeWindowId must not materialize lazy tabs");
  assert.equal(tm.getActiveTab(wins[0].windowId)?.url, "https://w1-first.example");

  // beginQuitAndSaveSession() must return the exact same cached promise when called concurrently
  const p1 = tm.beginQuitAndSaveSession();
  const p2 = tm.beginQuitAndSaveSession();
  assert.equal(p1, p2);
  await Promise.all([p1, p2]);
  await store.flush();

  for (const w of wm.getAllWindows()) w.win.close();
});

test("overlapping saveSessionNow and beginQuitAndSaveSession serialize writes and last-window close awaits in-flight save", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cairn-sr-serialize-"));
  tempDirs.push(dir);
  const { wmMod, tvMod } = await buildSessionHarness(dir);

  // Part 1: overlapping saveSessionNow() + beginQuitAndSaveSession() must serialize without stale overwrite.
  const dir1 = join(dir, "part1");
  await mkdir(dir1, { recursive: true });
  const { tm: tm1, store: store1 } = createManagers(wmMod, tvMod, dir1);
  const origSave1 = store1.saveSession.bind(store1);
  let releaseFirstWrite;
  const firstWriteGate = new Promise((resolve) => { releaseFirstWrite = resolve; });
  let firstWriteStartedResolve;
  const firstWriteStarted = new Promise((resolve) => { firstWriteStartedResolve = resolve; });
  const saveEvents1 = [];
  store1.saveSession = async (snapshot) => {
    const idx = saveEvents1.length;
    saveEvents1.push(snapshot.windows[0]?.tabs.map((t) => t.url) ?? []);
    if (idx === 0) {
      firstWriteStartedResolve();
      await firstWriteGate;
    }
    return origSave1(snapshot);
  };

  tm1.newWindowFromUi("https://first-tab.example");
  const firstSave = tm1.saveSessionNow();
  await firstWriteStarted;

  tm1.newTabFromUi("https://second-tab.example", "default");
  const quitSave = tm1.beginQuitAndSaveSession();

  // Second write must wait behind the in-flight saveSessionNow() write.
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(saveEvents1.length, 1);

  releaseFirstWrite();
  await Promise.all([firstSave, quitSave]);
  await store1.flush();

  assert.equal(saveEvents1.length, 2);
  const persisted1 = JSON.parse(await readFile(store1.sessionPath, "utf8"));
  assert.deepEqual(
    persisted1.windows[0].tabs.map((t) => t.url),
    ["https://first-tab.example", "https://second-tab.example"],
  );

  // Part 2: saveSessionNow() followed by last-window close (windowCount === 0) awaits the in-flight write.
  const dir2 = join(dir, "part2");
  await mkdir(dir2, { recursive: true });
  const store2 = new ShellPersistence(dir2);
  let tm2;
  const wm2 = new wmMod.WindowManager({
    preloadPath: join(pkgRoot, "dist", "preload-ui.cjs"),
    appPath: pkgRoot,
    getInitialTheme: () => "dark",
    getState: () => ({}),
    onWindowClosed: (id) => tm2.handleWindowClosed(id),
    onWindowStateChanged: () => {},
  });
  tm2 = new tvMod.TabViewManager({
    windowManager: wm2,
    persistence: store2,
    downloads: { attachToSession() {} },
    getHomeUrl: () => "file:///opt/cairn/assets/home.html",
    getUserAgent: () => "Mozilla/5.0",
    emitState: () => {},
    emitEvent: () => {},
    sessionPersistenceEnabled: true,
  });

  const origSave2 = store2.saveSession.bind(store2);
  let releaseInFlight;
  const inFlightGate = new Promise((resolve) => { releaseInFlight = resolve; });
  let inFlightStartedResolve;
  const inFlightStarted = new Promise((resolve) => { inFlightStartedResolve = resolve; });
  store2.saveSession = async (snapshot) => {
    inFlightStartedResolve();
    await inFlightGate;
    return origSave2(snapshot);
  };

  tm2.newWindowFromUi("https://inflight-close.example");
  const inFlightSave = tm2.saveSessionNow();
  await inFlightStarted;

  for (const w of wm2.getAllWindows()) w.win.close();
  assert.equal(wm2.getWindowCount(), 0);

  let quitSettled = false;
  const quitAfterClose = tm2.beginQuitAndSaveSession().then(() => { quitSettled = true; });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(quitSettled, false, "beginQuitAndSaveSession after last-window close must await in-flight save");

  releaseInFlight();
  await Promise.all([inFlightSave, quitAfterClose]);
  await store2.flush();
  assert.equal(quitSettled, true);

  const persisted2 = JSON.parse(await readFile(store2.sessionPath, "utf8"));
  assert.deepEqual(
    persisted2.windows[0].tabs.map((t) => t.url),
    ["https://inflight-close.example"],
  );
});
