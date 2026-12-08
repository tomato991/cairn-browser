import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { loadEsbuild } from "../../scripts/build.mjs";

const execFileAsync = promisify(execFile);

const testDir = dirname(fileURLToPath(import.meta.url));
const pkgRoot = dirname(dirname(testDir));
const tempDirs = [];

async function loadSecurityModule(dir) {
  const esbuild = await loadEsbuild();
  const out = join(dir, "security.mjs");
  await esbuild.build({
    entryPoints: [join(pkgRoot, "src", "main", "security.ts")],
    outfile: out,
    bundle: true,
    platform: "node",
    format: "esm",
    external: ["electron"],
    logLevel: "silent",
  });
  return await import(pathToFileURL(out).href);
}

afterEach(async () => {
  while (tempDirs.length > 0) await rm(tempDirs.pop(), { recursive: true, force: true });
});

test("permission allowlist and installSessionSecurity fail closed for web and internal UI sessions", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cairn-sec-perm-"));
  tempDirs.push(dir);
  const { installSessionSecurity, isPermissionAllowed } = await loadSecurityModule(dir);

  const deniedEverywhere = [
    "media", "geolocation", "notifications", "clipboard-read", "display-capture",
    "openExternal", "hid", "serial", "usb", "midi", "pointerLock", "unknown-perm", "",
  ];

  // Web session: only fullscreen & clipboard-sanitized-write allowed
  assert.equal(isPermissionAllowed("fullscreen"), true);
  assert.equal(isPermissionAllowed("clipboard-sanitized-write"), true);
  for (const perm of deniedEverywhere) assert.equal(isPermissionAllowed(perm), false, `web should deny ${perm}`);

  // Internal UI session: only clipboard-sanitized-write allowed
  assert.equal(isPermissionAllowed("clipboard-sanitized-write", { isInternalUi: true }), true);
  assert.equal(isPermissionAllowed("fullscreen", { isInternalUi: true }), false);
  for (const perm of deniedEverywhere) assert.equal(isPermissionAllowed(perm, { isInternalUi: true }), false);

  const makeMockSession = () => {
    const handlers = {};
    return {
      handlers,
      setPermissionRequestHandler(fn) { handlers.request = fn; },
      setPermissionCheckHandler(fn) { handlers.check = fn; },
      setDevicePermissionHandler(fn) { handlers.device = fn; },
    };
  };

  const webSess = makeMockSession();
  installSessionSecurity(webSess);
  const checkReq = (sess, perm) => {
    let granted;
    sess.handlers.request({}, perm, (val) => { granted = val; });
    return granted;
  };
  assert.equal(checkReq(webSess, "fullscreen"), true);
  assert.equal(checkReq(webSess, "clipboard-sanitized-write"), true);
  assert.equal(checkReq(webSess, "media"), false);
  assert.equal(webSess.handlers.check({}, "fullscreen"), true);
  assert.equal(webSess.handlers.check({}, "geolocation"), false);
  assert.equal(webSess.handlers.device({}), false);

  const uiSess = makeMockSession();
  installSessionSecurity(uiSess, { isInternalUi: true });
  assert.equal(checkReq(uiSess, "clipboard-sanitized-write"), true);
  assert.equal(checkReq(uiSess, "fullscreen"), false);
  assert.equal(uiSess.handlers.check({}, "fullscreen"), false);
  assert.equal(uiSess.handlers.device({}), false);

  // Guard optional methods cleanly for lightweight test mocks
  assert.doesNotThrow(() => installSessionSecurity({}));
});

test("isInternalUiNavigationAllowed and sanitizeOriginForLog enforce strict UI navigation and redaction", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cairn-sec-nav-"));
  tempDirs.push(dir);
  const { isInternalUiNavigationAllowed, sanitizeOriginForLog } = await loadSecurityModule(dir);

  assert.equal(isInternalUiNavigationAllowed("cairn-ui://shell/topbar.html"), true);
  assert.equal(isInternalUiNavigationAllowed("cairn-ui://shell/overlay.html"), true);
  assert.equal(isInternalUiNavigationAllowed("cairn-ui://shell/cockpit.html"), true);
  assert.equal(isInternalUiNavigationAllowed("cairn-ui://shell/themes.css"), true);
  assert.equal(isInternalUiNavigationAllowed("cairn-ui://shell/shared.css"), true);
  assert.equal(isInternalUiNavigationAllowed("cairn-ui://shell/topbar.js"), true);
  assert.equal(isInternalUiNavigationAllowed("cairn-ui://shell/overlay.js"), true);
  assert.equal(isInternalUiNavigationAllowed("cairn-ui://shell/cockpit.js"), true);
  assert.equal(isInternalUiNavigationAllowed("cairn-ui://shell/logo.svg"), true);
  for (const blocked of [
    "", "about:blank", "https://example.com/", "http://127.0.0.1:8080/",
    "file:///etc/passwd", "javascript:alert(1)", "cairn-ui://other/index.html",
    "cairn-ui://shell/", "cairn-ui://shell/evil.html", "cairn-ui://shell/sub/topbar.js",
    "cairn-ui://shell/%2e%2e%2fsecret.js",
  ]) {
    assert.equal(isInternalUiNavigationAllowed(blocked), false, `must block ${blocked}`);
  }

  assert.equal(sanitizeOriginForLog("https://user:secret@example.com:8443/cb?token=abc#frag"), "https://example.com:8443");
  assert.equal(sanitizeOriginForLog("http://localhost:3000/private"), "http://localhost:3000");
  assert.equal(sanitizeOriginForLog("not-a-url"), "<invalid-url>");
  assert.equal(sanitizeOriginForLog("file:///tmp/secret.html"), "<invalid-url>");
});

test("WindowManager locks internal UI webContents against external navigation and window.open", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cairn-sec-wm-"));
  tempDirs.push(dir);
  const esbuild = await loadEsbuild();

  let openHandler;
  const stubPlugin = {
    name: "stub-electron-sec",
    setup(build) {
      build.onResolve({ filter: /^electron$/ }, () => ({ path: "electron", namespace: "stub" }));
      build.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
        contents: `
          import { EventEmitter } from "node:events";
          let nextWcId = 1;
          export class WebContentsView {
            constructor() {
              const emitter = new EventEmitter();
              this.webContents = Object.assign(emitter, {
                id: nextWcId++,
                destroyed: false,
                windowOpenHandler: null,
                isDestroyed() { return this.destroyed; },
                loadURL() { return Promise.resolve(); },
                send() {},
                focus() {},
                setWindowOpenHandler(fn) {
                  this.windowOpenHandler = fn;
                  globalThis.__uiOpenHandler = fn;
                },
              });
            }
            setBackgroundColor() {}
            setBounds() {}
          }
          export class BaseWindow extends EventEmitter {
            constructor() {
              super();
              this.id = 1;
              this.contentView = { addChildView() {}, removeChildView() {} };
            }
            getContentSize() { return [1440, 900]; }
            isDestroyed() { return false; }
            isMaximized() { return false; }
            isFullScreen() { return false; }
            setFullScreen() {}
            setBackgroundColor() {}
            show() {} focus() {} close() { this.emit("closed"); }
          }
          export const nativeImage = { createFromPath: () => ({ isEmpty: () => true }) };
        `,
        loader: "js",
      }));
    },
  };

  const wmOut = join(dir, "wm.mjs");
  await esbuild.build({
    entryPoints: [join(pkgRoot, "src", "main", "window-manager.ts")],
    outfile: wmOut, bundle: true, platform: "node", format: "esm", plugins: [stubPlugin], logLevel: "silent",
  });
  const { WindowManager } = await import(pathToFileURL(wmOut).href);

  const wm = new WindowManager({
    preloadPath: join(pkgRoot, "dist", "preload-ui.cjs"),
    appPath: pkgRoot,
    getInitialTheme: () => "dark",
    getState: () => ({
      version: "2.1.0", chromeVersion: "156", electronVersion: "45", theme: "dark", resolvedTheme: "dark",
      activeSpaceId: "default", activeTabId: null, activeOverlay: "none", windowMaximized: false, fullscreen: false,
      canReopenClosedTab: false, spaces: [], tabs: [], downloads: [], bookmarks: [],
      findState: { active: false, text: "", activeMatchOrdinal: 0, matches: 0 },
    }),
    onWindowClosed: () => {},
    onWindowStateChanged: () => {},
  });

  const managed = wm.createWindow();
  openHandler = globalThis.__uiOpenHandler;
  delete globalThis.__uiOpenHandler;
  assert.equal(typeof openHandler, "function");
  assert.deepEqual(openHandler({ url: "https://evil.example" }), { action: "deny" });

  let evilPrevented = false;
  managed.topBarView.webContents.emit("will-navigate", { preventDefault: () => { evilPrevented = true; } }, "https://evil.example/phish");
  assert.equal(evilPrevented, true);

  let selfPrevented = false;
  managed.topBarView.webContents.emit("will-navigate", { preventDefault: () => { selfPrevented = true; } }, "cairn-ui://shell/topbar.html");
  assert.equal(selfPrevented, false);

  // Opening AI Cockpit must enforce the same will-navigate + setWindowOpenHandler lockdown
  assert.equal(wm.toggleCockpit(managed.windowId, true), true);
  assert.ok(managed.cockpitView, "cockpitView must exist after toggleCockpit(true)");
  const cockpitOpenHandler = managed.cockpitView.webContents.windowOpenHandler;
  assert.equal(typeof cockpitOpenHandler, "function");
  assert.deepEqual(cockpitOpenHandler({ url: "https://evil.example/popup" }), { action: "deny" });

  let cockpitEvilPrevented = false;
  managed.cockpitView.webContents.emit("will-navigate", { preventDefault: () => { cockpitEvilPrevented = true; } }, "https://evil.example/phish");
  assert.equal(cockpitEvilPrevented, true);

  let cockpitSelfPrevented = false;
  managed.cockpitView.webContents.emit("will-navigate", { preventDefault: () => { cockpitSelfPrevented = true; } }, "cairn-ui://shell/cockpit.html");
  assert.equal(cockpitSelfPrevented, false);

  managed.win.close();
});

test("shell-app.ts pins /opt/cairn/lib/out/assets/home.html fallback, tightens CSP, and rejects bad TLS", async () => {
  const src = await readFile(join(pkgRoot, "src", "main", "shell-app.ts"), "utf8");
  assert.equal(src.includes('"/opt/cairn/lib/out/assets/home.html"'), true);
  assert.equal(src.includes('"/opt/cairn/assets/home.html"'), false);

  const cspLine = src.split("\n").find((l) => l.includes("INTERNAL_UI_CSP"));
  assert.ok(cspLine, "INTERNAL_UI_CSP definition must exist");
  assert.equal(cspLine.includes("http:"), false, "INTERNAL_UI_CSP must not allow plaintext http:");
  assert.match(cspLine, /img-src 'self' data: https:/);
  assert.match(cspLine, /connect-src 'none'/);
  assert.match(cspLine, /form-action 'none'/);
  assert.match(cspLine, /base-uri 'none'/);

  assert.match(src, /app\.on\("certificate-error"/);
  assert.match(src, /callback\(false\)/);
  assert.match(src, /installSessionSecurity\(session\.fromPartition\(UI_PARTITION\),\s*\{\s*isInternalUi:\s*true\s*\}\)/);
});

test("shouldEnableProcessPerSite honors CAIRN_PROCESS_PER_SITE and shell-app enables process-per-site before registerSchemesAsPrivileged", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cairn-sec-pps-"));
  tempDirs.push(dir);
  const { shouldEnableProcessPerSite } = await loadSecurityModule(dir);

  assert.equal(shouldEnableProcessPerSite({}), true);
  assert.equal(shouldEnableProcessPerSite({ CAIRN_PROCESS_PER_SITE: "1" }), true);
  assert.equal(shouldEnableProcessPerSite({ CAIRN_PROCESS_PER_SITE: "0" }), false);
  assert.equal(shouldEnableProcessPerSite({ CAIRN_PROCESS_PER_SITE: " 0 " }), false);

  const src = await readFile(join(pkgRoot, "src", "main", "shell-app.ts"), "utf8");
  const enableIdx = src.indexOf("shouldEnableProcessPerSite(process.env)");
  const switchMatch = src.match(/app\.commandLine\??\.appendSwitch(?:\?\.)?\(\s*["']process-per-site["']\s*\)/);
  const schemeIdx = src.indexOf("protocol.registerSchemesAsPrivileged(");
  assert.notEqual(enableIdx, -1, "shell-app.ts must call shouldEnableProcessPerSite(process.env)");
  assert.ok(switchMatch, 'shell-app.ts must call app.commandLine.appendSwitch("process-per-site")');
  assert.notEqual(schemeIdx, -1, "shell-app.ts must call protocol.registerSchemesAsPrivileged");
  assert.equal(enableIdx < switchMatch.index, true);
  assert.equal(switchMatch.index < schemeIdx, true);
});

test("shell-app registerInternalUiProtocol rejects directory hits & unknown HTML and ipcMain enforces allowlist + mainFrame", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cairn-sec-proto-ipc-"));
  tempDirs.push(dir);
  const uiDir = join(dir, "ui");
  await mkdir(join(uiDir, "subdir.css"), { recursive: true });
  await mkdir(join(uiDir, "subdir"), { recursive: true });
  const outsideSecret = join(dir, "outside-secret.css");
  await Promise.all([
    writeFile(outsideSecret, "/* outside root */"),
    writeFile(join(uiDir, "topbar.html"), "<!doctype html><html>topbar</html>"),
    writeFile(join(uiDir, "cockpit.html"), "<!doctype html><html>cockpit-from-uiDir</html>"),
    writeFile(join(uiDir, "evil.html"), "<!doctype html><html>evil</html>"),
    writeFile(join(uiDir, "themes.css"), "body { color: #fff; }"),
    writeFile(join(uiDir, "shared.css"), "* { box-sizing: border-box; }"),
    writeFile(join(uiDir, "topbar.js"), "console.log('topbar');"),
    writeFile(join(uiDir, "cockpit.js"), "console.log('cockpit');"),
    writeFile(join(uiDir, "logo.svg"), "<svg></svg>"),
  ]);
  await symlink(outsideSecret, join(uiDir, "escape.css"));
  const unreadableCss = join(uiDir, "unreadable.css");
  await writeFile(unreadableCss, "body {}");
  await chmod(unreadableCss, 0o000);

  const esbuild = await loadEsbuild();
  const outFile = join(dir, "shell-app-sec.mjs");
  const electronStub = join(dir, "electron.mjs");
  const wmStub = join(dir, "wm.mjs");
  const tvStub = join(dir, "tv.mjs");
  const csStub = join(dir, "cs.mjs");
  const dlStub = join(dir, "dl.mjs");
  const pStub = join(dir, "persist.mjs");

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
          quit() {},
          exit() {},
        });
        export const ipcMain = {
          handle(ch, fn) { globalThis.__secTestLog.ipcHandlers.set(ch, fn); },
        };
        export const nativeTheme = Object.assign(new EventEmitter(), { shouldUseDarkColors: true });
        export const protocol = { registerSchemesAsPrivileged() {} };
        const uiSess = {
          protocol: {
            handle(scheme, fn) { globalThis.__secTestLog.protocolHandlers.set(scheme, fn); },
          },
        };
        export const session = {
          defaultSession: { setUserAgent() {} },
          fromPartition: (p) => (p === "persist:cairn-ui" ? uiSess : { protocol: { handle() {} } }),
        };
        export const shell = { openPath: async () => "", showItemInFolder() {} };
      `,
    ),
    writeFile(
      wmStub,
      `
        export const UI_PARTITION = "persist:cairn-ui";
        export class WindowManager {
          getActiveWindowId() { return 1; }
          ensureActiveWindow() { return { windowId: 1 }; }
          getWindow(id) { return globalThis.__secTestLog.closedWindows.has(id) ? undefined : { windowId: id }; }
          isWindowMaximized() { return false; }
          isWindowFullscreen() { return false; }
          isCockpitOpen() { return false; }
          getWindowIdForWebContents(wc) {
            if (wc?.closed) return undefined;
            return wc?.windowId ?? 1;
          }
          applyTheme(resolved) { globalThis.__secTestLog.appliedThemes.push(resolved); }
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
          getActiveTab() { return undefined; }
          getActiveOverlay() { return "none"; }
          getOverlayAnchor() { return undefined; }
          getSpacesSummary() { return []; }
          getTabsSummary() { return []; }
          getFindState() { return { active: false, text: "", activeMatchOrdinal: 0, matches: 0 }; }
          newTabFromUi() { return { tabId: "t1", windowId: 1 }; }
          restoreSession() { return false; }
          async beginQuitAndSaveSession() {}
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
          async flush() {}
        }
      `,
    ),
  ]);

  await esbuild.build({
    entryPoints: [join(pkgRoot, "src", "main", "shell-app.ts")],
    outfile: outFile,
    bundle: true,
    platform: "node",
    format: "esm",
    plugins: [
      {
        name: "stub-shell-app-sec",
        setup(build) {
          build.onResolve({ filter: /^electron$/ }, () => ({ path: electronStub }));
          build.onResolve({ filter: /window-manager\.js$/ }, () => ({ path: wmStub }));
          build.onResolve({ filter: /tab-views\.js$/ }, () => ({ path: tvStub }));
          build.onResolve({ filter: /control-server\.js$/ }, () => ({ path: csStub }));
          build.onResolve({ filter: /downloads-bridge\.js$/ }, () => ({ path: dlStub }));
          build.onResolve({ filter: /persistence\.js$/ }, () => ({ path: pStub }));
        },
      },
    ],
    logLevel: "silent",
  });

  const runnerPath = join(dir, "run-sec-test.mjs");
  await writeFile(
    runnerPath,
    `
      import assert from "node:assert/strict";
      let resolveReady;
      const readyPromise = new Promise((r) => { resolveReady = r; });
      globalThis.__secTestLog = {
        ipcHandlers: new Map(),
        protocolHandlers: new Map(),
        closedWindows: new Set(),
        appliedThemes: [],
      };
      const origSet = globalThis.__secTestLog.ipcHandlers.set.bind(globalThis.__secTestLog.ipcHandlers);
      globalThis.__secTestLog.ipcHandlers.set = (k, v) => {
        const res = origSet(k, v);
        if (k === "cairn:cockpitQuery") resolveReady();
        return res;
      };
      await import(${JSON.stringify(pathToFileURL(outFile).href)});
      await readyPromise;

      const protoHandler = globalThis.__secTestLog.protocolHandlers.get("cairn-ui");
      assert.equal(typeof protoHandler, "function");

      // Directory hits must never throw EISDIR and must be rejected with 403
      const dirRes = await protoHandler({ url: "cairn-ui://shell/subdir.css" });
      assert.equal(dirRes.status, 403);
      const plainDirRes = await protoHandler({ url: "cairn-ui://shell/subdir" });
      assert.equal(plainDirRes.status, 403);

      // Symlink escaping uiDir must be rejected with 403
      const symlinkEscapeRes = await protoHandler({ url: "cairn-ui://shell/escape.css" });
      assert.equal(symlinkEscapeRes.status, 403);

      // Unreadable file inside uiDir must resolve cleanly (403 on EACCES for non-root) instead of rejecting
      if (typeof process.getuid === "function" && process.getuid() !== 0) {
        const unreadableRes = await protoHandler({ url: "cairn-ui://shell/unreadable.css" });
        assert.equal(unreadableRes.status, 403);
      }

      // Non-allowlisted HTML must be rejected
      const evilHtmlRes = await protoHandler({ url: "cairn-ui://shell/evil.html" });
      assert.equal(evilHtmlRes.status, 403);

      // Strict single-root uiDir: asset absent from temp uiDir must 404 even if repo dist/ui/ has it
      const missingJsRes = await protoHandler({ url: "cairn-ui://shell/overlay.js" });
      assert.equal(missingJsRes.status, 404);

      // Allowed HTML & CSS/JS/SVG assets must be served from uiDir with hardened CSP
      for (const asset of ["topbar.html", "cockpit.html", "themes.css", "shared.css", "topbar.js", "cockpit.js", "logo.svg"]) {
        const res = await protoHandler({ url: \`cairn-ui://shell/\${asset}\` });
        assert.equal(res.status, 200, \`expected 200 for \${asset}\`);
        const csp = res.headers.get("Content-Security-Policy") || "";
        assert.match(csp, /connect-src 'none'/);
        assert.match(csp, /form-action 'none'/);
        assert.match(csp, /base-uri 'none'/);
      }
      const cockpitBody = await (await protoHandler({ url: "cairn-ui://shell/cockpit.html" })).text();
      assert.match(cockpitBody, /cockpit-from-uiDir/);

      // ipcMain handler checks isInternalUiNavigationAllowed, session, mainFrame, and cockpitQuery origin
      const getStateHandler = globalThis.__secTestLog.ipcHandlers.get("cairn:getState");
      const cockpitQueryHandler = globalThis.__secTestLog.ipcHandlers.get("cairn:cockpitQuery");
      const setThemeHandler = globalThis.__secTestLog.ipcHandlers.get("cairn:setTheme");
      assert.equal(typeof getStateHandler, "function");
      assert.equal(typeof cockpitQueryHandler, "function");
      assert.equal(typeof setThemeHandler, "function");

      const mainFrame = { url: "cairn-ui://shell/topbar.html" };
      const okState = await getStateHandler({ senderFrame: mainFrame, sender: { mainFrame } }, {});
      assert.equal(okState.windowId, 1);

      const cockpitFrame = { url: "cairn-ui://shell/cockpit.html" };
      const okCockpit = await getStateHandler({ senderFrame: cockpitFrame, sender: { mainFrame: cockpitFrame } }, {});
      assert.equal(okCockpit.windowId, 1);

      // Non-UI session must be rejected
      await assert.rejects(
        () => getStateHandler({ senderFrame: mainFrame, sender: { mainFrame, session: { fake: true } } }, {}),
        /Unauthorized IPC sender/,
      );

      // cairn:cockpitQuery must reject topbar.html and only accept cockpit.html
      await assert.rejects(
        () => cockpitQueryHandler({ senderFrame: mainFrame, sender: { mainFrame } }, { prompt: "/help" }),
        /Unauthorized IPC sender for cairn:cockpitQuery/,
      );
      const okQuery = await cockpitQueryHandler(
        { senderFrame: cockpitFrame, sender: { mainFrame: cockpitFrame, windowId: 1 } },
        { prompt: "/help" },
      );
      assert.equal(okQuery.ok, true);

      // setTheme must not mutate global theme when originating window is already closed
      globalThis.__secTestLog.closedWindows.add(1);
      const closedThemeRes = await setThemeHandler(
        { senderFrame: mainFrame, sender: { mainFrame, windowId: 1 } },
        { theme: "light" },
      );
      assert.equal(closedThemeRes.applied, false);
      assert.equal(globalThis.__secTestLog.appliedThemes.length, 0);

      await assert.rejects(
        () => getStateHandler({ senderFrame: { url: "cairn-ui://shell/evil.html" }, sender: { mainFrame: { url: "cairn-ui://shell/evil.html" } } }, {}),
        /Unauthorized IPC sender/,
      );
      await assert.rejects(
        () => getStateHandler({ senderFrame: { url: "cairn-ui://shell/topbar.html" }, sender: { mainFrame } }, {}),
        /Unauthorized IPC sender/,
      );
      await assert.rejects(
        () => getStateHandler({ sender: {} }, {}),
        /Unauthorized IPC sender/,
      );
    `,
  );

  await execFileAsync(process.execPath, [runnerPath], {
    env: { ...process.env, CAIRN_SHELL_SOCK: "", CAIRN_BOOT_URL: "" },
  });
});
