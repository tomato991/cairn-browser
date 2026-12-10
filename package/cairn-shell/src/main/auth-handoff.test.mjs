import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  GOOGLE_SIGNIN_FALLBACK_URL,
  detectAuthHandoffRequirement,
  findUninstrumentedSystemBrowser,
  launchUninstrumentedSystemBrowser,
  resolveExternalAuthUrl,
  sanitizeExternalBrowserEnv,
} from "../../dist/lib/auth-handoff.mjs";
import { ShellPersistence } from "../../dist/lib/persistence.mjs";
import { resolveAcceptLanguages } from "../../dist/lib/types.mjs";

const testDir = dirname(fileURLToPath(import.meta.url));
const pkgRoot = dirname(dirname(testDir));
const tempDirs = [];

async function loadEsbuild() {
  for (const p of [
    resolve(
      pkgRoot,
      "..",
      "cairn",
      "node_modules",
      "esbuild",
      "lib",
      "main.js",
    ),
    resolve(pkgRoot, "node_modules", "esbuild", "lib", "main.js"),
  ]) {
    if (existsSync(p)) return await import(pathToFileURL(p).href);
  }
  return await import("esbuild");
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop(), { recursive: true, force: true });
  }
});

test("detectAuthHandoffRequirement detects exact Google /v3/signin/rejected and disallowed_useragent URLs", () => {
  const exactUrl =
    "https://accounts.google.com/v3/signin/rejected?continue=https%3A%2F%2Fstitch.google.com%2Floop%2Fwaitlist&flowEntry=ServiceLogin&flowName=GlifWebSignIn&hl=en-US&rhlk=le&rrk=46";
  const hint = detectAuthHandoffRequirement(exactUrl);
  assert.ok(hint);
  assert.equal(hint.reason, "google_embedded_signin_rejected");
  assert.equal(hint.provider, "Google");
  assert.equal(hint.blockedUrl, exactUrl);
  assert.equal(hint.handoffUrl, "https://stitch.google.com/loop/waitlist");
  assert.equal(hint.label, "Continue in System Browser");

  const oauthUrl =
    "https://accounts.google.com/o/oauth2/v2/auth?client_id=123&error=disallowed_useragent";
  const oauthHint = detectAuthHandoffRequirement(oauthUrl);
  assert.ok(oauthHint);
  assert.equal(oauthHint.reason, "google_embedded_signin_rejected");
  assert.equal(oauthHint.handoffUrl, oauthUrl);

  assert.equal(detectAuthHandoffRequirement("https://github.com/login"), null);
  assert.equal(
    detectAuthHandoffRequirement(
      "https://accounts.google.com/v3/signin/identifier",
    ),
    null,
  );
  assert.equal(
    detectAuthHandoffRequirement("https://evil.example.com/v3/signin/rejected"),
    null,
  );
  assert.equal(detectAuthHandoffRequirement("not a url"), null);
});

test("resolveExternalAuthUrl guards against XSS/SSRF/rejected loops in continue param", () => {
  const mkRejected = (cont) =>
    `https://accounts.google.com/v3/signin/rejected?continue=${encodeURIComponent(cont)}&rhlk=le`;

  assert.equal(
    resolveExternalAuthUrl(mkRejected("javascript:alert(1)")),
    GOOGLE_SIGNIN_FALLBACK_URL,
  );
  assert.equal(
    resolveExternalAuthUrl(mkRejected("file:///etc/passwd")),
    GOOGLE_SIGNIN_FALLBACK_URL,
  );
  assert.equal(
    resolveExternalAuthUrl(
      mkRejected("data:text/html,<script>alert(1)</script>"),
    ),
    GOOGLE_SIGNIN_FALLBACK_URL,
  );
  assert.equal(
    resolveExternalAuthUrl(mkRejected("blob:https://accounts.google.com/123")),
    GOOGLE_SIGNIN_FALLBACK_URL,
  );
  assert.equal(
    resolveExternalAuthUrl(mkRejected("vbscript:msgbox(1)")),
    GOOGLE_SIGNIN_FALLBACK_URL,
  );
  assert.equal(
    resolveExternalAuthUrl(mkRejected("http://evil.example.com/callback")),
    GOOGLE_SIGNIN_FALLBACK_URL,
  );
  assert.equal(
    resolveExternalAuthUrl(
      mkRejected("https://accounts.google.com/v3/signin/rejected?rhlk=le"),
    ),
    GOOGLE_SIGNIN_FALLBACK_URL,
  );
  assert.equal(
    resolveExternalAuthUrl("https://accounts.google.com/signin/rejected"),
    GOOGLE_SIGNIN_FALLBACK_URL,
  );

  // Loopback HTTP OAuth redirects are valid per RFC 8252
  assert.equal(
    resolveExternalAuthUrl(
      mkRejected("http://127.0.0.1:8085/callback?code=abc"),
    ),
    "http://127.0.0.1:8085/callback?code=abc",
  );
  assert.equal(
    resolveExternalAuthUrl(mkRejected("http://localhost:3000/oauth")),
    "http://localhost:3000/oauth",
  );
  assert.equal(
    resolveExternalAuthUrl(mkRejected("http://[::1]:9000/oauth")),
    "http://[::1]:9000/oauth",
  );

  assert.equal(
    resolveExternalAuthUrl("javascript:alert(1)"),
    GOOGLE_SIGNIN_FALLBACK_URL,
  );
  assert.equal(
    resolveExternalAuthUrl("https://example.com/app"),
    "https://example.com/app",
  );
});

test("findUninstrumentedSystemBrowser rejects cairn binaries and launches with ONLY [url]", () => {
  const execSet = new Set([
    "/usr/bin/cairn",
    "/opt/cairn/chrome/chrome",
    "/usr/bin/google-chrome",
  ]);
  assert.equal(
    findUninstrumentedSystemBrowser({
      env: { CAIRN_SYSTEM_BROWSER_BIN: "/usr/bin/cairn", PATH: "/usr/bin" },
      isExecutable: (p) => execSet.has(p),
      realpath: (p) => p,
    }),
    "/usr/bin/google-chrome",
  );

  // Symlink pointing into /opt/cairn/** must also be rejected
  assert.equal(
    findUninstrumentedSystemBrowser({
      env: {
        CAIRN_SYSTEM_BROWSER_BIN: "/usr/local/bin/default-browser",
        PATH: "",
      },
      isExecutable: (p) =>
        p === "/usr/local/bin/default-browser" || p === "/usr/bin/firefox",
      realpath: (p) =>
        p === "/usr/local/bin/default-browser"
          ? "/opt/cairn/shell/cairn-shell"
          : p,
    }),
    "/usr/bin/firefox",
  );

  // When only /opt/cairn/** exists, returns undefined (zero loop)
  assert.equal(
    findUninstrumentedSystemBrowser({
      env: {
        CAIRN_SYSTEM_BROWSER_BIN: "/opt/cairn/chrome/chrome",
        PATH: "/opt/cairn/bin",
      },
      isExecutable: (p) => p.startsWith("/opt/cairn/"),
      realpath: (p) => p,
    }),
    undefined,
  );

  const spawns = [];
  let unrefCalled = false;
  const rejected =
    "https://accounts.google.com/v3/signin/rejected?continue=https%3A%2F%2Fstitch.google.com%2Floop%2Fwaitlist&rhlk=le&rrk=46";
  const result = launchUninstrumentedSystemBrowser(rejected, {
    env: { CAIRN_SYSTEM_BROWSER_BIN: "/opt/google/chrome/chrome" },
    isExecutable: (p) => p === "/opt/google/chrome/chrome",
    realpath: (p) => p,
    spawnFn: (bin, args, opts) => {
      spawns.push({ bin, args, opts });
      return {
        on() {},
        unref() {
          unrefCalled = true;
        },
      };
    },
  });

  assert.equal(result.launched, true);
  assert.equal(result.binary, "/opt/google/chrome/chrome");
  assert.equal(result.url, "https://stitch.google.com/loop/waitlist");
  assert.equal(unrefCalled, true);
  assert.equal(spawns.length, 1);
  assert.equal(spawns[0].bin, "/opt/google/chrome/chrome");
  assert.deepEqual(spawns[0].args, ["https://stitch.google.com/loop/waitlist"]);
  assert.equal(spawns[0].opts.detached, true);
  assert.equal(spawns[0].opts.stdio, "ignore");
});

test("resolveAcceptLanguages preserves clean locale chains without clobbering", () => {
  assert.equal(resolveAcceptLanguages("en-US"), "en-US,en;q=0.9");
  assert.equal(
    resolveAcceptLanguages("zh_CN.UTF-8"),
    "zh-CN,zh;q=0.9,en-US;q=0.8,en;q=0.7",
  );
  assert.equal(resolveAcceptLanguages("fr"), "fr,en-US;q=0.9,en;q=0.8");
  assert.equal(resolveAcceptLanguages("C"), "en-US,en;q=0.9");
  assert.equal(resolveAcceptLanguages(undefined), "en-US,en;q=0.9");
});

test("TabViewManager detects Google sign-in rejection, emits event, dismisses, and clears on navigation away", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cairn-auth-handoff-tv-"));
  tempDirs.push(dir);
  const esbuild = await loadEsbuild();
  const stubFile = join(dir, "electron-stub.mjs");
  await writeFile(
    stubFile,
    `
      import { EventEmitter } from "node:events";
      let nextWcId = 1;
      let nextWinId = 1;
      export const userAgentCalls = [];
      export class WebContentsView {
        constructor() {
          const emitter = new EventEmitter();
          this.boundsCalls = [];
          this.webContents = Object.assign(emitter, {
            id: nextWcId++,
            currentUrl: "",
            destroyed: false,
            isDestroyed() { return this.destroyed; },
            loadURL(u) { this.currentUrl = u; return Promise.resolve(); },
            focus() {},
            setAudioMuted() {},
            setZoomFactor() {},
            getURL() { return this.currentUrl; },
            getTitle() { return "Test"; },
            getZoomFactor() { return 1; },
            navigationHistory: { canGoBack: () => false, canGoForward: () => false },
            setWindowOpenHandler() {},
            close() { this.destroyed = true; this.emit("destroyed"); },
          });
        }
        setBackgroundColor() {}
        setBounds(r) { this.boundsCalls.push(r); }
      }
      export class BaseWindow extends EventEmitter {
        constructor() {
          super();
          this.id = nextWinId++;
          this.bounds = { x: 0, y: 0, width: 1280, height: 800 };
          this.contentView = { addChildView() {}, removeChildView() {} };
        }
        getBounds() { return { ...this.bounds }; }
        getContentSize() { return [1280, 800]; }
        isDestroyed() { return false; }
        isMaximized() { return false; }
        isFullScreen() { return false; }
        setFullScreen() {}
        setBackgroundColor() {}
        minimize() {} maximize() {} unmaximize() {}
        close() {} show() {} restore() {} focus() {} isMinimized() { return false; }
      }
      export const nativeImage = { createFromPath: () => ({ isEmpty: () => true }) };
      export const session = {
        fromPartition: () => ({
          setUserAgent(ua, acceptLang) { userAgentCalls.push({ ua, acceptLang }); },
          on() {},
          clearStorageData: () => Promise.resolve(),
          clearCache: () => Promise.resolve(),
        }),
      };
      export const Menu = { buildFromTemplate: () => ({ popup() {} }) };
      export const clipboard = { writeText() {} };
    `,
    "utf8",
  );
  const stubUrl = pathToFileURL(stubFile).href;
  const stubPlugin = {
    name: "stub-electron-auth-handoff",
    setup(build) {
      build.onResolve({ filter: /^electron$/ }, () => ({
        path: stubUrl,
        external: true,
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

  const [{ userAgentCalls }, { WindowManager }, { TabViewManager }] =
    await Promise.all([
      import(stubUrl),
      import(pathToFileURL(wmOut).href),
      import(pathToFileURL(tvOut).href),
    ]);

  const persistence = new ShellPersistence(join(dir, "state"));
  const downloads = { attachToSession() {}, list: () => [] };
  const events = [];
  let stateEmits = 0;
  let tm;
  const wm = new WindowManager({
    preloadPath: join(dir, "preload.cjs"),
    appPath: dir,
    getInitialTheme: () => "dark",
    getState: () => ({
      version: "2.1.0",
      chromeVersion: "156.0.0.0",
      electronVersion: "45.0.0",
      theme: "dark",
      resolvedTheme: "dark",
      activeSpaceId: "default",
      activeTabId: tm?.getActiveTabId() ?? null,
      activeOverlay: "none",
      windowMaximized: false,
      fullscreen: false,
      canReopenClosedTab: false,
      spaces: tm?.getSpacesSummary() ?? [],
      tabs: tm?.getTabsSummary() ?? [],
      downloads: [],
      bookmarks: [],
      findState: { active: false, text: "", activeMatchOrdinal: 0, matches: 0 },
    }),
    onWindowClosed() {},
    onWindowStateChanged() {},
  });
  tm = new TabViewManager({
    windowManager: wm,
    persistence,
    downloads,
    getHomeUrl: () => "about:blank",
    getUserAgent: () => "Mozilla/5.0 Chrome/156.0.0.0 Safari/537.36",
    getAcceptLanguages: () => "en-US,en;q=0.9",
    emitState: () => {
      stateEmits += 1;
    },
    emitEvent: (event, data) => {
      events.push({ event, data });
    },
    sessionPersistenceEnabled: false,
  });

  const tab = tm.openTab("https://stitch.google.com/loop/waitlist");
  assert.deepEqual(userAgentCalls[0], {
    ua: "Mozilla/5.0 Chrome/156.0.0.0 Safari/537.36",
    acceptLang: "en-US,en;q=0.9",
  });

  const rejectedUrl =
    "https://accounts.google.com/v3/signin/rejected?continue=https%3A%2F%2Fstitch.google.com%2Floop%2Fwaitlist&rhlk=le&rrk=46";
  tab.view.webContents.currentUrl = rejectedUrl;
  tab.view.webContents.emit("did-navigate", {}, rejectedUrl);

  const summaryWithHandoff = tm
    .getTabsSummary()
    .find((t) => t.tabId === tab.tabId);
  assert.ok(summaryWithHandoff?.authHandoff);
  assert.equal(
    summaryWithHandoff.authHandoff.handoffUrl,
    "https://stitch.google.com/loop/waitlist",
  );
  assert.equal(summaryWithHandoff.authHandoff.dismissed, false);
  assert.equal(
    events.some((e) => e.event === "authHandoffRequired"),
    true,
  );

  // Google SPA history.replaceState stripping ?continue=... must preserve richer handoffUrl
  const strippedUrl = "https://accounts.google.com/v3/signin/rejected";
  const eventsBeforeSpa = events.length;
  tab.view.webContents.currentUrl = strippedUrl;
  tab.view.webContents.emit("did-navigate-in-page", {}, strippedUrl);
  assert.equal(
    tm.getTabsSummary()[0].authHandoff?.handoffUrl,
    "https://stitch.google.com/loop/waitlist",
  );
  assert.equal(tm.getTabsSummary()[0].authHandoff?.dismissed, false);
  assert.equal(events.length, eventsBeforeSpa);

  // Dismissing keeps it dismissed even if same URL or SPA replaceState navigates again
  const emitsBeforeDismiss = stateEmits;
  assert.equal(tm.dismissAuthHandoff(tab.windowId), true);
  assert.ok(stateEmits > emitsBeforeDismiss);
  assert.equal(tm.getTabsSummary()[0].authHandoff?.dismissed, true);

  tab.view.webContents.emit("did-navigate-in-page", {}, strippedUrl);
  assert.equal(tm.getTabsSummary()[0].authHandoff?.dismissed, true);

  tab.view.webContents.emit("did-navigate", {}, rejectedUrl);
  assert.equal(tm.getTabsSummary()[0].authHandoff?.dismissed, true);

  // Navigating away to a non-rejected URL clears authHandoff
  tab.view.webContents.currentUrl = "https://github.com";
  tab.view.webContents.emit("did-navigate", {}, "https://github.com");
  assert.equal(tm.getTabsSummary()[0].authHandoff, null);
});

test("sanitizeExternalBrowserEnv strips Electron/CDP/GOOGLE=no vars and preserves benign env", () => {
  const cleaned = sanitizeExternalBrowserEnv({
    PATH: "/usr/bin:/bin",
    DISPLAY: ":0",
    ELECTRON_RUN_AS_NODE: "1",
    NODE_OPTIONS: "--max-old-space-size=4096",
    CHROME_REMOTE_DEBUGGING_PORT: "9222",
    CAIRN_SHELL_SOCK: "/tmp/cairn.sock",
    CAIRN_BOOT_URL: "https://example.com",
    CAIRN_SHELL: "1",
    GOOGLE_API_KEY: "no",
    GOOGLE_DEFAULT_CLIENT_ID: "no",
    GOOGLE_DEFAULT_CLIENT_SECRET: "real-secret",
  });
  assert.equal(cleaned.PATH, "/usr/bin:/bin");
  assert.equal(cleaned.DISPLAY, ":0");
  assert.equal(cleaned.ELECTRON_RUN_AS_NODE, undefined);
  assert.equal(cleaned.NODE_OPTIONS, undefined);
  assert.equal(cleaned.CHROME_REMOTE_DEBUGGING_PORT, undefined);
  assert.equal(cleaned.CAIRN_SHELL_SOCK, undefined);
  assert.equal(cleaned.CAIRN_BOOT_URL, undefined);
  assert.equal(cleaned.CAIRN_SHELL, undefined);
  assert.equal(cleaned.GOOGLE_API_KEY, undefined);
  assert.equal(cleaned.GOOGLE_DEFAULT_CLIENT_ID, undefined);
  assert.equal(cleaned.GOOGLE_DEFAULT_CLIENT_SECRET, "real-secret");
});

test("launchUninstrumentedSystemBrowser forwards async child error to onError callback", () => {
  let errorListener = null;
  let capturedError = null;
  const fakeChild = {
    on(event, listener) {
      if (event === "error") errorListener = listener;
    },
    unref() {},
  };
  const result = launchUninstrumentedSystemBrowser("https://stitch.google.com/loop/waitlist", {
    platform: "linux",
    env: { PATH: "/usr/bin" },
    isExecutable: (p) => p === "/usr/bin/google-chrome",
    spawnFn: () => fakeChild,
    onError: (err) => {
      capturedError = err;
    },
  });
  assert.equal(result.launched, true);
  assert.equal(typeof errorListener, "function");
  const boom = new Error("ENOENT");
  errorListener(boom);
  assert.equal(capturedError, boom);
});
