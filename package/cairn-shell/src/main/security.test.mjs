import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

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
  for (const blocked of [
    "", "about:blank", "https://example.com/", "http://127.0.0.1:8080/",
    "file:///etc/passwd", "javascript:alert(1)", "cairn-ui://other/index.html",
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
                isDestroyed() { return this.destroyed; },
                loadURL() { return Promise.resolve(); },
                send() {},
                focus() {},
                setWindowOpenHandler(fn) { globalThis.__uiOpenHandler = fn; },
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
      version: "1.9.0", chromeVersion: "156", electronVersion: "45", theme: "dark", resolvedTheme: "dark",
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
