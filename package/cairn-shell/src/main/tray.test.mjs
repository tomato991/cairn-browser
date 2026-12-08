import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { ShellPersistence } from "../../dist/lib/persistence.mjs";
import {
  KeepAliveStateMachine,
  resolveKeepAlivePolicy,
  ShellTrayController,
} from "../../dist/lib/tray.mjs";

const execFileAsync = promisify(execFile);
const testDir = dirname(fileURLToPath(import.meta.url));
const pkgRoot = dirname(dirname(testDir));
const tempDirs = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop(), { recursive: true, force: true });
  }
});

async function loadEsbuild() {
  const candidates = [
    resolve(pkgRoot, "..", "cairn", "node_modules", "esbuild", "lib", "main.js"),
    resolve(pkgRoot, "node_modules", "esbuild", "lib", "main.js"),
  ];
  try {
    const commonDir = execFileSync("git", ["rev-parse", "--git-common-dir"], {
      cwd: pkgRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (commonDir) {
      const commonRepoRoot = dirname(resolve(pkgRoot, commonDir));
      candidates.push(
        resolve(commonRepoRoot, "package", "cairn", "node_modules", "esbuild", "lib", "main.js"),
      );
    }
  } catch {
    // Ignore git discovery errors outside a git checkout.
  }
  for (const p of candidates) {
    if (existsSync(p)) return await import(pathToFileURL(p).href);
  }
  return await import("esbuild");
}

function makeFakeElectronTrayHarness(opts = {}) {
  const events = [];
  const trayInstances = [];
  let builtTemplate = null;

  class FakeTray {
    constructor(image) {
      events.push(["tray:new", image]);
      if (opts.throwOnCreate) {
        throw new Error(opts.throwMessage ?? "StatusNotifier unavailable");
      }
      this.destroyed = false;
      this.handlers = new Map();
      this.tooltip = "";
      this.menu = null;
      trayInstances.push(this);
    }
    setToolTip(tooltip) {
      this.tooltip = tooltip;
      events.push(["tray:tooltip", tooltip]);
    }
    setContextMenu(menu) {
      this.menu = menu;
      events.push(["tray:menu", menu]);
    }
    on(event, listener) {
      this.handlers.set(event, listener);
    }
    emit(event) {
      this.handlers.get(event)?.();
    }
    isDestroyed() {
      return this.destroyed;
    }
    destroy() {
      this.destroyed = true;
      events.push(["tray:destroy"]);
    }
  }

  const Menu = {
    buildFromTemplate(template) {
      builtTemplate = template;
      return { template };
    },
  };

  const nativeImage = {
    createFromPath(iconPath) {
      events.push(["nativeImage:createFromPath", iconPath]);
      return {
        isEmpty: () => Boolean(opts.emptyIcon),
      };
    },
  };

  return {
    Tray: FakeTray,
    Menu,
    nativeImage,
    events,
    getTray: () => trayInstances[0] ?? null,
    getTemplate: () => builtTemplate,
  };
}

test("resolveKeepAlivePolicy defaults OFF and enables ONLY with CAIRN_KEEP_ALIVE=1, no control socket, and GUI display", () => {
  assert.equal(resolveKeepAlivePolicy({}, { hasControlSocket: false }).enabled, false);
  assert.equal(resolveKeepAlivePolicy({ CAIRN_KEEP_ALIVE: "0", DISPLAY: ":0" }, { hasControlSocket: false }).enabled, false);
  assert.equal(resolveKeepAlivePolicy({ CAIRN_KEEP_ALIVE: "true", DISPLAY: ":0" }, { hasControlSocket: false }).enabled, false);
  assert.equal(resolveKeepAlivePolicy({ CAIRN_KEEP_ALIVE: "", DISPLAY: ":0" }, { hasControlSocket: false }).enabled, false);

  const sockBlocked = resolveKeepAlivePolicy(
    { CAIRN_KEEP_ALIVE: "1", DISPLAY: ":0" },
    { hasControlSocket: true },
  );
  assert.equal(sockBlocked.enabled, false);

  const headlessBlocked = resolveKeepAlivePolicy(
    { CAIRN_KEEP_ALIVE: "1", DISPLAY: "  ", WAYLAND_DISPLAY: "" },
    { hasControlSocket: false },
  );
  assert.equal(headlessBlocked.enabled, false);

  const x11Enabled = resolveKeepAlivePolicy(
    { CAIRN_KEEP_ALIVE: "1", DISPLAY: ":0" },
    { hasControlSocket: false },
  );
  assert.equal(x11Enabled.enabled, true);

  const waylandEnabled = resolveKeepAlivePolicy(
    { CAIRN_KEEP_ALIVE: " 1 ", WAYLAND_DISPLAY: "wayland-0" },
    { hasControlSocket: false },
  );
  assert.equal(waylandEnabled.enabled, true);
});

test("KeepAliveStateMachine enforces DISABLED, ACTIVE_VISIBLE, ACTIVE_HIDDEN, QUITTING, and disable() transitions", () => {
  const disabled = new KeepAliveStateMachine(false);
  assert.equal(disabled.getState(), "DISABLED");
  assert.equal(disabled.isKeepingAlive(), false);
  assert.equal(disabled.shouldKeepAliveOnAllWindowsClosed(), false);
  disabled.onWindowOpened();
  assert.equal(disabled.getState(), "DISABLED");

  const fsm = new KeepAliveStateMachine(true);
  assert.equal(fsm.getState(), "ACTIVE_VISIBLE");
  assert.equal(fsm.isKeepingAlive(), true);

  assert.equal(fsm.shouldKeepAliveOnAllWindowsClosed(), true);
  assert.equal(fsm.getState(), "ACTIVE_HIDDEN");
  assert.equal(fsm.isKeepingAlive(), true);
  assert.equal(fsm.shouldKeepAliveOnAllWindowsClosed(), false);

  fsm.onWindowOpened();
  assert.equal(fsm.getState(), "ACTIVE_VISIBLE");

  fsm.requestQuit();
  assert.equal(fsm.getState(), "QUITTING");
  assert.equal(fsm.isKeepingAlive(), false);
  assert.equal(fsm.shouldKeepAliveOnAllWindowsClosed(), false);
  fsm.onWindowOpened();
  assert.equal(fsm.getState(), "QUITTING");

  const fallbackFsm = new KeepAliveStateMachine(true);
  fallbackFsm.disable();
  assert.equal(fallbackFsm.getState(), "DISABLED");
  assert.equal(fallbackFsm.isKeepingAlive(), false);
  assert.equal(fallbackFsm.shouldKeepAliveOnAllWindowsClosed(), false);
});

test("ShellTrayController handles menu actions, tray click, idempotent destroy, and icon/Tray failure degradation", () => {
  // 1) Empty icon degrades safely and disables keep-alive
  {
    const fsm = new KeepAliveStateMachine(true);
    const harness = makeFakeElectronTrayHarness({ emptyIcon: true });
    const logs = [];
    const ctrl = new ShellTrayController({
      ...harness,
      iconPath: "/tmp/empty.png",
      stateMachine: fsm,
      onShowOrReopen: () => {},
      onNewWindow: () => {},
      onQuit: () => {},
      logError: (m) => logs.push(m),
    });
    assert.equal(ctrl.isActive(), false);
    assert.equal(fsm.getState(), "DISABLED");
    assert.equal(logs.length, 1);
    assert.equal(harness.getTray(), null);
  }

  // 2) Missing iconPath degrades safely
  {
    const fsm = new KeepAliveStateMachine(true);
    const harness = makeFakeElectronTrayHarness();
    const logs = [];
    const ctrl = new ShellTrayController({
      ...harness,
      iconPath: undefined,
      stateMachine: fsm,
      onShowOrReopen: () => {},
      onNewWindow: () => {},
      onQuit: () => {},
      logError: (m) => logs.push(m),
    });
    assert.equal(ctrl.isActive(), false);
    assert.equal(fsm.getState(), "DISABLED");
    assert.equal(logs.length, 1);
  }

  // 3) new Tray() throw degrades safely
  {
    const fsm = new KeepAliveStateMachine(true);
    const harness = makeFakeElectronTrayHarness({ throwOnCreate: true, throwMessage: "no dbus" });
    const logs = [];
    const ctrl = new ShellTrayController({
      ...harness,
      iconPath: "/tmp/cairn.png",
      stateMachine: fsm,
      onShowOrReopen: () => {},
      onNewWindow: () => {},
      onQuit: () => {},
      logError: (m) => logs.push(m),
    });
    assert.equal(ctrl.isActive(), false);
    assert.equal(fsm.getState(), "DISABLED");
    assert.equal(logs.length, 1);
    assert.match(logs[0], /no dbus/);
  }

  // 4) Happy path: menu items, tray click, quit state transition, idempotent destroy
  {
    const fsm = new KeepAliveStateMachine(true);
    const harness = makeFakeElectronTrayHarness();
    const calls = [];
    const ctrl = new ShellTrayController({
      ...harness,
      iconPath: "/tmp/cairn.png",
      stateMachine: fsm,
      onShowOrReopen: () => calls.push("show"),
      onNewWindow: () => calls.push("newWindow"),
      onQuit: () => calls.push("quit"),
    });
    assert.equal(ctrl.isActive(), true);
    const tray = harness.getTray();
    assert.ok(tray);
    assert.equal(tray.tooltip, "Cairn");

    const template = harness.getTemplate();
    assert.deepEqual(
      template.map((item) => item.label ?? item.type),
      ["Show Cairn", "New Window", "separator", "Quit Cairn"],
    );

    template[0].click();
    tray.emit("click");
    template[1].click();
    template[3].click();

    assert.deepEqual(calls, ["show", "show", "newWindow", "quit"]);
    assert.equal(fsm.getState(), "QUITTING");

    ctrl.destroy();
    ctrl.destroy();
    assert.equal(ctrl.isActive(), false);
    assert.equal(harness.events.filter(([ev]) => ev === "tray:destroy").length, 1);
  }
});

test("TabViewManager.saveSessionNow flushes without setting terminal quitting flag", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cairn-tray-save-now-"));
  tempDirs.push(dir);
  const esbuild = await loadEsbuild();
  const stubFile = join(dir, "electron-stub.mjs");
  await writeFile(
    stubFile,
    `
      import { EventEmitter } from "node:events";
      let nextWcId = 1;
      let nextWinId = 1;
      export class WebContentsView {
        constructor() {
          const emitter = new EventEmitter();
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
            executeJavaScript() { return Promise.resolve(); },
            getURL() { return this.loadedUrls.at(-1) || ""; },
            getTitle() { return "Page"; },
            getZoomFactor() { return 1; },
            navigationHistory: { canGoBack: () => false, canGoForward: () => false },
            setWindowOpenHandler() {},
            close() { this.destroyed = true; this.emit("destroyed"); },
          });
        }
        setBackgroundColor() {}
        setBounds() {}
      }
      export class BaseWindow extends EventEmitter {
        constructor() {
          super();
          this.id = nextWinId++;
          this.destroyed = false;
          this.contentView = { addChildView() {}, removeChildView() {} };
        }
        getBounds() { return { x: 0, y: 0, width: 1280, height: 800 }; }
        getNormalBounds() { return { x: 0, y: 0, width: 1280, height: 800 }; }
        getContentSize() { return [1280, 800]; }
        isDestroyed() { return this.destroyed; }
        isMaximized() { return false; }
        isFullScreen() { return false; }
        setFullScreen() {}
        setBackgroundColor() {}
        minimize() {} maximize() {} unmaximize() {}
        close() { this.emit("close"); this.destroyed = true; this.emit("closed"); }
        show() {} restore() {} focus() {} isMinimized() { return false; }
      }
      export const screen = {
        getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }),
        getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }),
      };
      export const nativeImage = { createFromPath: () => ({ isEmpty: () => true }) };
      export const session = { fromPartition: () => ({ setUserAgent() {}, on() {} }) };
      export const Menu = { buildFromTemplate: () => ({ popup() {} }) };
      export const clipboard = { writeText() {} };
    `,
    "utf8",
  );

  const stubUrl = pathToFileURL(stubFile).href;
  const stubPlugin = {
    name: "stub-electron-tray",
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
  const [wmMod, tvMod] = await Promise.all([
    import(pathToFileURL(wmOut).href),
    import(pathToFileURL(tvOut).href),
  ]);

  const store = new ShellPersistence(dir);
  let tm;
  const wm = new wmMod.WindowManager({
    preloadPath: join(pkgRoot, "dist", "preload-ui.cjs"),
    appPath: pkgRoot,
    getInitialTheme: () => "dark",
    getState: () => ({}),
    onWindowClosed: (id) => tm.handleWindowClosed(id),
    onWindowStateChanged: () => {},
  });
  tm = new tvMod.TabViewManager({
    windowManager: wm,
    persistence: store,
    downloads: { attachToSession() {} },
    getHomeUrl: () => "about:blank",
    getUserAgent: () => "Mozilla/5.0",
    emitState: () => {},
    emitEvent: () => {},
    sessionPersistenceEnabled: true,
  });

  tm.newTabFromUi("https://first.example", "default");
  tm.scheduleSessionSave();
  await tm.saveSessionNow();
  await store.flush();

  const firstSnap = JSON.parse(await readFile(store.sessionPath, "utf8"));
  assert.equal(firstSnap.windows[0].tabs[0].url, "https://first.example");

  // Subsequent saveSessionNow() + beginQuitAndSaveSession() must still work because saveSessionNow() is non-terminal.
  tm.newTabFromUi("https://second.example", "default");
  await tm.saveSessionNow();
  await store.flush();
  const secondSnap = JSON.parse(await readFile(store.sessionPath, "utf8"));
  assert.equal(secondSnap.windows[0].tabs.length, 2);
  assert.equal(secondSnap.windows[0].tabs[1].url, "https://second.example");

  await tm.beginQuitAndSaveSession();
  await store.flush();
  // After terminal beginQuitAndSaveSession(), saveSessionNow() becomes a no-op.
  tm.newTabFromUi("https://after-quit.example", "default");
  await tm.saveSessionNow();
  await store.flush();
  const finalSnap = JSON.parse(await readFile(store.sessionPath, "utf8"));
  assert.equal(finalSnap.windows[0].tabs.length, 2);
});

test("shell-app keep-alive lifecycle keeps process alive on last window close, reopens via tray, and destroys tray on quit", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cairn-shell-keepalive-"));
  tempDirs.push(dir);
  const esbuild = await loadEsbuild();
  const outFile = join(dir, "shell-app-keepalive.mjs");

  const electronStub = join(dir, "electron.mjs");
  const wmStub = join(dir, "wm.mjs");
  const tvStub = join(dir, "tv.mjs");
  const csStub = join(dir, "cs.mjs");
  const dlStub = join(dir, "dl.mjs");
  const pStub = join(dir, "p.mjs");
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
          quit() {
            globalThis.__keepAliveLog.appQuitCalls += 1;
            this.emit("before-quit", { preventDefault() {} });
          },
          exit(code) { globalThis.__keepAliveLog.exitCodes.push(code); },
        });
        globalThis.__keepAliveLog.app = app;
        export const ipcMain = { handle() {} };
        export const nativeTheme = Object.assign(new EventEmitter(), { shouldUseDarkColors: true });
        export const protocol = { registerSchemesAsPrivileged() {} };
        export const session = {
          defaultSession: { setUserAgent() {} },
          fromPartition: () => ({ protocol: { handle() {} } }),
        };
        export const shell = { openPath: async () => "", showItemInFolder() {} };
        export class Tray {
          constructor() { globalThis.__keepAliveLog.trayCreated += 1; }
          setToolTip() {}
          setContextMenu() {}
          on(ev, fn) { globalThis.__keepAliveLog.trayHandlers[ev] = fn; }
          destroy() { globalThis.__keepAliveLog.trayDestroyed += 1; }
        }
        export const Menu = {
          buildFromTemplate(t) { globalThis.__keepAliveLog.menuTemplate = t; return t; },
        };
        export const nativeImage = {
          createFromPath: () => ({ isEmpty: () => false }),
        };
      `,
    ),
    writeFile(
      wmStub,
      `
        export const UI_PARTITION = "persist:cairn-ui";
        export const resolveWindowIconPath = () => "/tmp/fake-cairn.png";
        export class WindowManager {
          constructor(opts) {
            globalThis.__keepAliveLog.wmOpts = opts;
            this.windowCount = 1;
          }
          getWindowCount() { return this.windowCount; }
          getActiveWindowId() { return this.windowCount > 0 ? 1 : null; }
          ensureActiveWindow() { this.windowCount = Math.max(1, this.windowCount); return { windowId: 1 }; }
          focusWindow() { globalThis.__keepAliveLog.focusCalls += 1; return true; }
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
          constructor(opts) { globalThis.__keepAliveLog.wm = opts.windowManager; }
          getActiveSpaceId() { return "default"; }
          getActiveTabId() { return null; }
          getActiveOverlay() { return "none"; }
          getOverlayAnchor() { return undefined; }
          getSpacesSummary() { return []; }
          getTabsSummary() { return []; }
          getFindState() { return { active: false, text: "", activeMatchOrdinal: 0, matches: 0 }; }
          newTabFromUi() { return { tabId: "t1", windowId: 1 }; }
          newWindowFromUi() {
            globalThis.__keepAliveLog.newWindowFromUiCalls += 1;
            globalThis.__keepAliveLog.wm.windowCount += 1;
            return { tabId: "t2", windowId: 2 };
          }
          restoreSession() { return false; }
          async saveSessionNow() { globalThis.__keepAliveLog.saveSessionNowCalls += 1; }
          async beginQuitAndSaveSession() { globalThis.__keepAliveLog.beginQuitCalls += 1; }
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
          async flush() { globalThis.__keepAliveLog.flushCalls += 1; }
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
        name: "stub-shell-app-keepalive",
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

  const runnerPath = join(dir, "run-keepalive-test.mjs");
  await writeFile(
    runnerPath,
    `
      import assert from "node:assert/strict";
      globalThis.__keepAliveLog = {
        trayCreated: 0,
        trayDestroyed: 0,
        trayHandlers: {},
        menuTemplate: null,
        saveSessionNowCalls: 0,
        beginQuitCalls: 0,
        newWindowFromUiCalls: 0,
        focusCalls: 0,
        appQuitCalls: 0,
        flushCalls: 0,
        exitCodes: [],
      };
      await import(${JSON.stringify(pathToFileURL(outFile).href)});
      await new Promise((r) => setTimeout(r, 30));

      const log = globalThis.__keepAliveLog;
      assert.equal(log.trayCreated, 1);

      // Closing last window flushes via non-terminal saveSessionNow() and keeps app alive
      log.wmOpts.onWindowClosing(1, 1);
      log.wm.windowCount = 0;
      log.app.emit("window-all-closed");
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(log.saveSessionNowCalls, 1);
      assert.equal(log.beginQuitCalls, 0);
      assert.equal(log.appQuitCalls, 0);

      // Clicking "Show Cairn" with 0 windows calls newWindowFromUi(); with >=1 window focuses it
      log.menuTemplate.find((i) => i.label === "Show Cairn").click();
      assert.equal(log.newWindowFromUiCalls, 1);
      log.trayHandlers.click();
      assert.equal(log.focusCalls, 1);

      // Clicking "Quit Cairn" destroys tray synchronously and exits cleanly
      log.menuTemplate.find((i) => i.label === "Quit Cairn").click();
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(log.appQuitCalls, 1);
      assert.equal(log.trayDestroyed, 1);
      assert.equal(log.beginQuitCalls, 1);
      assert.equal(log.flushCalls, 1);
      assert.deepEqual(log.exitCodes, [0]);
    `,
  );

  await execFileAsync(process.execPath, [runnerPath], {
    env: { ...process.env, CAIRN_KEEP_ALIVE: "1", DISPLAY: ":0", CAIRN_SHELL_SOCK: "", CAIRN_BOOT_URL: "" },
  });
});

test("keep-alive close-last-window -> tray-quit preserves saved session tabs and tray construction throw falls back cleanly", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cairn-tray-session-"));
  tempDirs.push(dir);
  const esbuild = await loadEsbuild();
  const stubFile = join(dir, "electron-stub.mjs");
  await writeFile(
    stubFile,
    `
      import { EventEmitter } from "node:events";
      let nextWcId = 1;
      let nextWinId = 1;
      export class WebContentsView {
        constructor() {
          const emitter = new EventEmitter();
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
            executeJavaScript() { return Promise.resolve(); },
            getURL() { return this.loadedUrls.at(-1) || ""; },
            getTitle() { return "KeepAlive Page"; },
            getZoomFactor() { return 1; },
            navigationHistory: { canGoBack: () => false, canGoForward: () => false },
            setWindowOpenHandler() {},
            close() { this.destroyed = true; this.emit("destroyed"); },
          });
        }
        setBackgroundColor() {}
        setBounds() {}
      }
      export class BaseWindow extends EventEmitter {
        constructor() {
          super();
          this.id = nextWinId++;
          this.destroyed = false;
          this.contentView = { addChildView() {}, removeChildView() {} };
        }
        getBounds() { return { x: 0, y: 0, width: 1280, height: 800 }; }
        getNormalBounds() { return { x: 0, y: 0, width: 1280, height: 800 }; }
        getContentSize() { return [1280, 800]; }
        isDestroyed() { return this.destroyed; }
        isMaximized() { return false; }
        isFullScreen() { return false; }
        setFullScreen() {}
        setBackgroundColor() {}
        minimize() {} maximize() {} unmaximize() {}
        close() { this.emit("close"); this.destroyed = true; this.emit("closed"); }
        show() {} restore() {} focus() {} isMinimized() { return false; }
      }
      export const screen = {
        getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }),
        getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }),
      };
      export const nativeImage = { createFromPath: () => ({ isEmpty: () => true }) };
      export const session = { fromPartition: () => ({ setUserAgent() {}, on() {} }) };
      export const Menu = { buildFromTemplate: () => ({ popup() {} }) };
      export const clipboard = { writeText() {} };
    `,
    "utf8",
  );

  const stubUrl = pathToFileURL(stubFile).href;
  const stubPlugin = {
    name: "stub-electron-tray-session",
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
  const [wmMod, tvMod] = await Promise.all([
    import(pathToFileURL(wmOut).href),
    import(pathToFileURL(tvOut).href),
  ]);

  const store = new ShellPersistence(dir);
  const keepAlive = new KeepAliveStateMachine(true);
  let tm;
  const wm = new wmMod.WindowManager({
    preloadPath: join(pkgRoot, "dist", "preload-ui.cjs"),
    appPath: pkgRoot,
    getInitialTheme: () => "dark",
    getState: () => ({}),
    onWindowClosed: (id) => tm.handleWindowClosed(id),
    onWindowClosing: (_id, remainingBeforeClose) => {
      if (remainingBeforeClose <= 1) {
        void (keepAlive.isKeepingAlive() ? tm.saveSessionNow() : tm.beginQuitAndSaveSession());
      }
    },
    onWindowStateChanged: () => {},
  });
  tm = new tvMod.TabViewManager({
    windowManager: wm,
    persistence: store,
    downloads: { attachToSession() {} },
    getHomeUrl: () => "about:blank",
    getUserAgent: () => "Mozilla/5.0",
    emitState: () => {},
    emitEvent: () => {},
    sessionPersistenceEnabled: true,
  });

  tm.newTabFromUi("https://keep-a.example", "default");
  tm.newTabFromUi("https://keep-b.example", "default");
  const win = wm.getAllWindows()[0].win;

  // Closing the last window under keep-alive triggers saveSessionNow() and keeps process alive
  win.close();
  assert.equal(wm.getWindowCount(), 0);
  assert.equal(keepAlive.shouldKeepAliveOnAllWindowsClosed(), true);
  assert.equal(keepAlive.getState(), "ACTIVE_HIDDEN");

  // Tray Quit triggers requestQuit() + beginQuitAndSaveSession() with 0 open windows; must NOT overwrite session.json with []
  keepAlive.requestQuit();
  await tm.beginQuitAndSaveSession();
  await store.flush();

  const restored = store.loadSessionSync();
  assert.ok(restored, "saved session must remain non-null after tray quit");
  assert.equal(restored.windows.length, 1);
  assert.deepEqual(
    restored.windows[0].tabs.map((t) => t.url),
    ["https://keep-a.example", "https://keep-b.example"],
  );

  // Verify shell-app bootstrap survives nativeImage.createFromPath throwing inside tray init
  const shellDir = join(dir, "shell-throw");
  await mkdir(shellDir, { recursive: true });
  const outFile = join(shellDir, "shell-app-tray-throw.mjs");
  const eStub = join(shellDir, "electron.mjs");
  const wStub = join(shellDir, "wm.mjs");
  const tStub = join(shellDir, "tv.mjs");
  const cStub = join(shellDir, "cs.mjs");
  const dStub = join(shellDir, "dl.mjs");
  const pStub = join(shellDir, "p.mjs");
  const sStub = join(shellDir, "sec.mjs");
  await Promise.all([
    writeFile(eStub, `
      import { EventEmitter } from "node:events";
      export const app = Object.assign(new EventEmitter(), {
        setName() {}, commandLine: { appendSwitch() {} },
        userAgentFallback: "Mozilla/5.0 Chrome/156.0.0.0 Electron/45.5.0",
        getAppPath: () => ${JSON.stringify(shellDir)},
        whenReady: () => Promise.resolve(),
        quit() { globalThis.__trayThrowLog.quitCalls += 1; this.emit("before-quit", { preventDefault() {} }); },
        exit(code) { globalThis.__trayThrowLog.exitCodes.push(code); },
      });
      globalThis.__trayThrowLog.app = app;
      export const ipcMain = { handle() {} };
      export const nativeTheme = Object.assign(new EventEmitter(), { shouldUseDarkColors: true });
      export const protocol = { registerSchemesAsPrivileged() {} };
      export const session = { defaultSession: { setUserAgent() {} }, fromPartition: () => ({ protocol: { handle() {} } }) };
      export const shell = { openPath: async () => "", showItemInFolder() {} };
      export class Tray {}
      export const Menu = { buildFromTemplate: () => ({}) };
      export const nativeImage = { createFromPath() { throw new Error("SNW nativeImage crash"); } };
    `),
    writeFile(wStub, `
      export const UI_PARTITION = "persist:cairn-ui";
      export const resolveWindowIconPath = () => "/tmp/fake.png";
      export class WindowManager {
        constructor() { globalThis.__trayThrowLog.bootstrapped = true; }
        getActiveWindowId() { return 1; }
        ensureActiveWindow() { return { windowId: 1 }; }
        isWindowMaximized() { return false; }
        isWindowFullscreen() { return false; }
        broadcastState() {}
      }
    `),
    writeFile(tStub, `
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
        async beginQuitAndSaveSession() {}
      }
    `),
    writeFile(cStub, `export class ControlRpcError extends Error {} export class ControlServer {}`),
    writeFile(dStub, `export class DownloadsManager { list() { return []; } }`),
    writeFile(pStub, `
      export const resolveStateDir = () => ${JSON.stringify(shellDir)};
      export const readStoredThemeChoice = () => "dark";
      export const writeStoredThemeChoice = async () => {};
      export class ShellPersistence {
        canReopenClosedTab() { return false; }
        getBookmarks() { return []; }
        loadSessionSync() { return null; }
        async flush() {}
      }
    `),
    writeFile(sStub, `export const installSessionSecurity = () => {}; export const isInternalUiNavigationAllowed = () => true; export const sanitizeOriginForLog = (u) => u; export const shouldEnableProcessPerSite = () => false;`),
  ]);
  await esbuild.build({
    entryPoints: [join(pkgRoot, "src", "main", "shell-app.ts")],
    outfile: outFile, bundle: true, platform: "node", format: "esm",
    plugins: [{
      name: "stub-tray-throw",
      setup(build) {
        build.onResolve({ filter: /^electron$/ }, () => ({ path: eStub }));
        build.onResolve({ filter: /window-manager\.js$/ }, () => ({ path: wStub }));
        build.onResolve({ filter: /tab-views\.js$/ }, () => ({ path: tStub }));
        build.onResolve({ filter: /control-server\.js$/ }, () => ({ path: cStub }));
        build.onResolve({ filter: /downloads-bridge\.js$/ }, () => ({ path: dStub }));
        build.onResolve({ filter: /persistence\.js$/ }, () => ({ path: pStub }));
        build.onResolve({ filter: /security\.js$/ }, () => ({ path: sStub }));
      },
    }],
    logLevel: "silent",
  });
  const throwRunner = join(shellDir, "run-throw.mjs");
  await writeFile(throwRunner, `
    import assert from "node:assert/strict";
    globalThis.__trayThrowLog = { bootstrapped: false, quitCalls: 0, exitCodes: [] };
    await import(${JSON.stringify(pathToFileURL(outFile).href)});
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(globalThis.__trayThrowLog.bootstrapped, true);
    assert.equal(globalThis.__trayThrowLog.quitCalls, 0);
    // Because keepAlive fell back to DISABLED, window-all-closed must quit cleanly instead of stranding a headless process
    globalThis.__trayThrowLog.app.emit("window-all-closed");
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(globalThis.__trayThrowLog.quitCalls, 1);
    assert.deepEqual(globalThis.__trayThrowLog.exitCodes, [0]);
  `);
  await execFileAsync(process.execPath, [throwRunner], {
    env: { ...process.env, CAIRN_KEEP_ALIVE: "1", DISPLAY: ":0", CAIRN_SHELL_SOCK: "", CAIRN_BOOT_URL: "" },
  });
});
