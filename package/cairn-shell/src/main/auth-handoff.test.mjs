import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import {
  GOOGLE_SIGNIN_FALLBACK_URL,
  TRUSTED_CHROME_NO_BROWSER_HINT,
  classifyTrustedChromeSpawnError,
  detectAuthHandoffRequirement,
  findSystemBrowser,
  findUninstrumentedSystemBrowser,
  hasTrustedChromeSingleton,
  isCairnManagedBrowserPath,
  isSafeExternalHttpUrl,
  isTrustedGoogleRouteUrl,
  launchSystemBrowser,
  launchTrustedChromeSpace,
  launchUninstrumentedSystemBrowser,
  resolveDefaultTrustedChromeProfileDir,
  resolveExternalAuthUrl,
  sanitizeExternalBrowserEnv,
} from "../../dist/lib/auth-handoff.mjs";
import { ShellPersistence } from "../../dist/lib/persistence.mjs";
import { resolveAcceptLanguages } from "../../dist/lib/types.mjs";

const execFileAsync = promisify(execFile);

const testDir = dirname(fileURLToPath(import.meta.url));
const pkgRoot = dirname(dirname(testDir));
const tempDirs = [];

async function loadEsbuild() {
  const candidates = [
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
  ];
  try {
    const gitCommon = execFileSync("git", ["-C", testDir, "rev-parse", "--git-common-dir"], {
      encoding: "utf8",
    }).trim();
    if (gitCommon) {
      const commonRoot = resolve(testDir, gitCommon, "..");
      candidates.push(join(commonRoot, "package", "cairn", "node_modules", "esbuild", "lib", "main.js"));
    }
  } catch {
    // Ignore when not in a git repository/worktree.
  }
  for (const p of candidates) {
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
  await persistence.setTrustedGoogleAutoRoute(false);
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
  await persistence.flush();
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

test("findSystemBrowser prioritizes Chrome > Brave > Edge > Chromium > Firefox with browser kind", () => {
  const allExec = new Set([
    "/usr/bin/firefox",
    "/usr/bin/chromium",
    "/usr/bin/microsoft-edge-stable",
    "/usr/bin/brave-browser",
    "/usr/bin/google-chrome-stable",
  ]);
  assert.deepEqual(
    findSystemBrowser({ env: { PATH: "" }, isExecutable: (p) => allExec.has(p), realpath: (p) => p }),
    { binary: "/usr/bin/google-chrome-stable", kind: "chrome", displayName: "Google Chrome" },
  );

  allExec.delete("/usr/bin/google-chrome-stable");
  assert.deepEqual(
    findSystemBrowser({ env: { PATH: "" }, isExecutable: (p) => allExec.has(p), realpath: (p) => p }),
    { binary: "/usr/bin/brave-browser", kind: "brave", displayName: "Brave" },
  );

  allExec.delete("/usr/bin/brave-browser");
  assert.deepEqual(
    findSystemBrowser({ env: { PATH: "" }, isExecutable: (p) => allExec.has(p), realpath: (p) => p }),
    { binary: "/usr/bin/microsoft-edge-stable", kind: "edge", displayName: "Microsoft Edge" },
  );

  allExec.delete("/usr/bin/microsoft-edge-stable");
  assert.deepEqual(
    findSystemBrowser({ env: { PATH: "" }, isExecutable: (p) => allExec.has(p), realpath: (p) => p }),
    { binary: "/usr/bin/chromium", kind: "chromium", displayName: "Chromium" },
  );

  allExec.delete("/usr/bin/chromium");
  assert.deepEqual(
    findSystemBrowser({ env: { PATH: "" }, isExecutable: (p) => allExec.has(p), realpath: (p) => p }),
    { binary: "/usr/bin/firefox", kind: "firefox", displayName: "Firefox" },
  );
});

test("launchTrustedChromeSpace enforces Three-Zero Clean contract for Chrome, Firefox fallback, and no_system_browser", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cairn-trusted-chrome-"));
  tempDirs.push(dir);
  const profileDir = join(dir, "trusted-chrome");
  const spawns = [];
  const fakeSpawn = (bin, args, opts) => {
    spawns.push({ bin, args, opts });
    return { on() {}, unref() {} };
  };

  const chromeRes = launchTrustedChromeSpace("https://gemini.google.com/app", {
    profileDir,
    platform: "linux",
    env: {
      PATH: "/usr/bin",
      DISPLAY: ":0",
      GOOGLE_API_KEY: "no",
      GOOGLE_DEFAULT_CLIENT_ID: "no",
      GOOGLE_DEFAULT_CLIENT_SECRET: "no",
      CHROME_REMOTE_DEBUGGING_PORT: "9222",
      ELECTRON_RUN_AS_NODE: "1",
    },
    isExecutable: (p) => p === "/usr/bin/google-chrome",
    realpath: (p) => p,
    spawnFn: fakeSpawn,
  });

  assert.equal(chromeRes.launched, true);
  assert.equal(chromeRes.browserKind, "chrome");
  assert.equal(chromeRes.browserName, "Google Chrome");
  assert.deepEqual(spawns[0].args, [
    `--user-data-dir=${profileDir}`,
    "--class=CairnTrusted",
    "https://gemini.google.com/app",
  ]);
  const joinedArgs = spawns[0].args.join(" ");
  for (const forbidden of [
    "--remote-debugging-pipe",
    "--remote-debugging-port",
    "--test-type",
    "--load-extension",
    "--disable-blink-features=AutomationControlled",
  ]) {
    assert.equal(joinedArgs.includes(forbidden), false, `Must not pass ${forbidden}`);
  }
  assert.equal(spawns[0].opts.env.GOOGLE_API_KEY, undefined);
  assert.equal(spawns[0].opts.env.GOOGLE_DEFAULT_CLIENT_ID, undefined);
  assert.equal(spawns[0].opts.env.GOOGLE_DEFAULT_CLIENT_SECRET, undefined);
  assert.equal(spawns[0].opts.env.CHROME_REMOTE_DEBUGGING_PORT, undefined);
  assert.equal(spawns[0].opts.env.ELECTRON_RUN_AS_NODE, undefined);
  assert.equal(spawns[0].opts.env.DISPLAY, ":0");

  assert.equal(existsSync(join(profileDir, "First Run")), true);
  const prefsRaw = await readFile(join(profileDir, "Default", "Preferences"), "utf8");
  const prefs = JSON.parse(prefsRaw);
  assert.deepEqual(prefs, { browser: { has_seen_welcome_page: true } });
  assert.equal(prefsRaw.includes("signin"), false);
  assert.equal(prefsRaw.includes("allowed_on_next_startup"), false);

  // Existing Preferences file must NEVER be overwritten
  await writeFile(join(profileDir, "Default", "Preferences"), '{"custom":true}\n', "utf8");
  const aliasRes = launchSystemBrowser("https://mail.google.com/mail/u/0/", {
    profileDir,
    isExecutable: (p) => p === "/usr/bin/google-chrome",
    realpath: (p) => p,
    spawnFn: fakeSpawn,
  });
  assert.equal(aliasRes.launched, true);
  assert.equal(await readFile(join(profileDir, "Default", "Preferences"), "utf8"), '{"custom":true}\n');

  // Firefox fallback must NEVER receive Chromium --user-data-dir or --class flags
  const ffRes = launchTrustedChromeSpace("https://accounts.google.com/ServiceLogin", {
    profileDir,
    env: { PATH: "/usr/bin" },
    isExecutable: (p) => p === "/usr/bin/firefox",
    realpath: (p) => p,
    spawnFn: fakeSpawn,
  });
  assert.equal(ffRes.launched, true);
  assert.equal(ffRes.browserKind, "firefox");
  assert.deepEqual(spawns[2].args, ["https://accounts.google.com/ServiceLogin"]);

  // Missing system browser returns structured installHint
  const missingRes = launchTrustedChromeSpace("https://gemini.google.com/app", {
    env: { PATH: "" },
    isExecutable: () => false,
    realpath: (p) => p,
  });
  assert.deepEqual(missingRes, {
    launched: false,
    url: "https://gemini.google.com/app",
    reason: "no_system_browser",
    installHint: TRUSTED_CHROME_NO_BROWSER_HINT,
  });

  // Non-HTTP(S) URLs fail closed
  const badRes = launchTrustedChromeSpace("javascript:alert(1)", {
    env: { PATH: "/usr/bin" },
    isExecutable: (p) => p === "/usr/bin/google-chrome",
  });
  assert.equal(badRes.launched, false);
  assert.equal(badRes.reason, "invalid_url");
});

test("findSystemBrowser and launchTrustedChromeSpace discover macOS .app bundles and omit Linux X11 flags", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cairn-trusted-darwin-"));
  tempDirs.push(dir);
  const profileDir = join(dir, "trusted-chrome");
  const homeDir = "/Users/tester";
  const darwinChrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  const darwinBrave = "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser";
  const darwinFirefox = "/Users/tester/Applications/Firefox.app/Contents/MacOS/firefox";

  // Cairn.app itself must never be selected (zero self-launch loop)
  assert.equal(
    isCairnManagedBrowserPath("/Applications/Cairn.app/Contents/MacOS/Cairn", (p) => p),
    true,
  );
  assert.equal(
    findSystemBrowser({
      platform: "darwin",
      homeDir,
      env: { PATH: "", CAIRN_SYSTEM_BROWSER_BIN: "/Applications/Cairn.app/Contents/MacOS/Cairn" },
      isExecutable: (p) => p === "/Applications/Cairn.app/Contents/MacOS/Cairn",
      realpath: (p) => p,
    }),
    undefined,
  );

  // Priority on darwin: Chrome > Brave > Edge > Chromium > Firefox
  const foundChrome = findSystemBrowser({
    platform: "darwin",
    homeDir,
    env: { PATH: "" },
    isExecutable: (p) => p === darwinChrome || p === darwinBrave || p === darwinFirefox,
    realpath: (p) => p,
  });
  assert.deepEqual(foundChrome, {
    binary: darwinChrome,
    kind: "chrome",
    displayName: "Google Chrome",
  });

  const foundFirefox = findSystemBrowser({
    platform: "darwin",
    homeDir,
    env: { PATH: "" },
    isExecutable: (p) => p === darwinFirefox,
    realpath: (p) => p,
  });
  assert.deepEqual(foundFirefox, {
    binary: darwinFirefox,
    kind: "firefox",
    displayName: "Firefox",
  });

  const spawns = [];
  const res = launchTrustedChromeSpace("https://accounts.google.com/o/oauth2/v2/auth?client_id=test", {
    platform: "darwin",
    homeDir,
    profileDir,
    env: { PATH: "" },
    isExecutable: (p) => p === darwinChrome,
    realpath: (p) => p,
    spawnFn: (bin, args, opts) => {
      spawns.push({ bin, args, opts });
      return { on() {}, unref() {} };
    },
  });
  assert.equal(res.launched, true);
  assert.equal(res.binary, darwinChrome);
  assert.deepEqual(spawns[0].args, [
    `--user-data-dir=${profileDir}`,
    "https://accounts.google.com/o/oauth2/v2/auth?client_id=test",
  ]);
});

test("Safari is a last-resort darwin auth launcher, never a generic URL opener", () => {
  const calls = [];
  const failures = [];
  const app = "/Applications/Safari.app";
  const login = "https://accounts.google.com/o/oauth2/v2/auth?state=foo;$(id)&x=--args";
  const opts = {
    platform: "darwin",
    env: { PATH: "", ELECTRON_RUN_AS_NODE: "1", GOOGLE_API_KEY: "no" },
    isExecutable: (path) => path === "/usr/bin/open",
    isAppBundle: (path) => path === app,
    realpath: (path) => path,
    spawnFn(bin, args, options) {
      const child = Object.assign(new EventEmitter(), { unref() {} });
      calls.push({ bin, args, options, child });
      return child;
    },
    onError: (err) => failures.push(err),
  };
  for (const url of [
    "javascript:alert(1)", "file:///tmp/test", "data:text/plain,test", "--args",
    "https://example.org/", "https://drive.google.com/", "https://accounts.google.com/",
    "https://accounts.google.com/foo", "https://accounts.google.com.evil.test/ServiceLogin",
    "https://x@accounts.google.com/ServiceLogin", "https://accounts.google.com:444/ServiceLogin",
    "http://accounts.google.com/ServiceLogin", "https://accounts.google.com/ServiceLogin\n",
    "https://accounts.google.com/signin/rejected?continue=https%3A%2F%2Fevil.test",
    "https://accounts.google.com/signin/rejected?continue=http%3A%2F%2Flocalhost%2Fcb",
  ]) assert.equal(launchTrustedChromeSpace(url, opts).launched, false, url);
  for (const override of [
    { platform: "linux" }, { isAppBundle: () => false }, { isExecutable: () => false },
    { sourceUrl: "http://accounts.google.com/signin/rejected" },
    { sourceUrl: "https://example.org/" },
    { realpath: () => "/Applications/Cairn.app/Contents/MacOS/Cairn" },
  ]) {
    assert.deepEqual(launchTrustedChromeSpace(login, { ...opts, ...override }), {
      launched: false, url: login, reason: "no_system_browser", installHint: TRUSTED_CHROME_NO_BROWSER_HINT,
    });
  }
  assert.equal(calls.length, 0);

  const safari = launchTrustedChromeSpace(login, opts);
  assert.equal(safari.browserKind, "safari");
  assert.equal(safari.browserName, "Safari");
  assert.equal(safari.profileDir, undefined);
  assert.equal(calls[0].bin, "/usr/bin/open");
  assert.deepEqual(calls[0].args, ["-a", app, login]);
  assert.equal(calls[0].options.shell, false);
  assert.deepEqual(calls[0].options.env, { PATH: "" });
  calls[0].child.emit("exit", 1);
  calls[0].child.emit("error", new Error("late"));
  assert.equal(failures.length, 1);
  const alt = launchTrustedChromeSpace(GOOGLE_SIGNIN_FALLBACK_URL, opts);
  assert.equal(alt.launched, true);
  calls[1].child.emit("exit", 0);
  assert.equal(failures.length, 1);
  const ff = "/Applications/Firefox.app/Contents/MacOS/firefox";
  const preferred = launchTrustedChromeSpace(login, { ...opts, isExecutable: (p) => p === ff || opts.isExecutable(p) });
  assert.equal(preferred.binary, ff);
  assert.deepEqual(calls[2].args, [login]);
  const broken = launchTrustedChromeSpace(login, { ...opts, spawnFn() { throw new Error("spawn"); } });
  assert.equal(broken.reason, "spawn_failed");
  assert.equal(calls.length, 3);
});

test("isTrustedGoogleRouteUrl enforces exact allowlisted HTTPS hosts with zero false positives", () => {
  for (const allowed of [
    "https://accounts.google.com/ServiceLogin",
    "https://myaccount.google.com/security",
    "https://GEMINI.GOOGLE.com/app",
    "https://aistudio.google.com/prompts/new_chat",
    "https://mail.google.com/mail/u/0/",
    "https://drive.google.com/drive/my-drive",
    "https://docs.google.com/document/d/123",
    "https://sheets.google.com/",
    "https://slides.google.com/",
    "https://calendar.google.com/calendar/r",
    "https://console.cloud.google.com/apis/credentials",
    "https://cloud.google.com/",
    "https://colab.research.google.com/drive/123",
    "https://notebooklm.google.com/",
    "https://labs.google/",
    "https://console.firebase.google.com/",
    "https://firebase.google.com/",
    "https://meet.google.com/",
    "https://photos.google.com/",
    "https://play.google.com/",
    "https://admin.google.com/",
    "https://workspace.google.com/",
    "https://chat.google.com/",
    "https://keep.google.com/",
    "https://contacts.google.com/",
    "https://developers.google.com/",
    "https://stitch.google.com/loop/waitlist",
  ]) {
    assert.equal(isTrustedGoogleRouteUrl(allowed), true, `Expected allow: ${allowed}`);
  }

  for (const denied of [
    "https://www.google.com/search?q=cairn",
    "https://google.com/",
    "https://fonts.googleapis.com/css2?family=Inter",
    "https://youtube.com/watch?v=123",
    "https://www.youtube.com/embed/123",
    "https://evil-gemini.google.com.attacker.com/app",
    "http://gemini.google.com/app",
    "https://gemini.google.com:8443/app",
    "https://user:pass@gemini.google.com/app",
    "javascript:alert(1)",
    "file:///etc/passwd",
    "data:text/html,<script>alert(1)</script>",
    "https://gemini.google.com/app\n",
    " https://gemini.google.com/app",
    "",
  ]) {
    assert.equal(isTrustedGoogleRouteUrl(denied), false, `Expected deny: ${denied}`);
  }
});

test("TabViewManager pre-navigation router intercepts top-level allowlisted Google URLs only when opted in", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cairn-pre-router-"));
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
            currentUrl: "",
            loadedUrls: [],
            mainFrame: { id: "main-frame" },
            destroyed: false,
            windowOpenHandler: null,
            isDestroyed() { return this.destroyed; },
            loadURL(u) { this.currentUrl = u; this.loadedUrls.push(u); return Promise.resolve(); },
            focus() {},
            setAudioMuted() {},
            setZoomFactor() {},
            getURL() { return this.currentUrl; },
            getTitle() { return "Test"; },
            getZoomFactor() { return 1; },
            navigationHistory: { canGoBack: () => false, canGoForward: () => false },
            setWindowOpenHandler(fn) { this.windowOpenHandler = fn; },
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
          setUserAgent() {},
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
    name: "stub-electron-prerouter",
    setup(build) {
      build.onResolve({ filter: /^electron$/ }, () => ({ path: stubUrl, external: true }));
    },
  };
  const wmOut = join(dir, "wm.mjs");
  const tvOut = join(dir, "tv.mjs");
  await Promise.all([
    esbuild.build({ entryPoints: [join(pkgRoot, "src", "main", "window-manager.ts")], outfile: wmOut, bundle: true, platform: "node", format: "esm", plugins: [stubPlugin], logLevel: "silent" }),
    esbuild.build({ entryPoints: [join(pkgRoot, "src", "main", "tab-views.ts")], outfile: tvOut, bundle: true, platform: "node", format: "esm", plugins: [stubPlugin], logLevel: "silent" }),
  ]);
  const [{ WindowManager }, { TabViewManager }] = await Promise.all([
    import(pathToFileURL(wmOut).href),
    import(pathToFileURL(tvOut).href),
  ]);

  const persistence = new ShellPersistence(join(dir, "state"));
  const downloads = { attachToSession() {}, list: () => [] };
  const launchedUrls = [];
  let launchMode = "ok";
  let tm;
  const wm = new WindowManager({
    preloadPath: join(dir, "preload.cjs"),
    appPath: dir,
    getInitialTheme: () => "dark",
    getState: () => ({
      version: "2.1.0", chromeVersion: "156.0.0.0", electronVersion: "45.0.0",
      theme: "dark", resolvedTheme: "dark", activeSpaceId: "default",
      activeTabId: tm?.getActiveTabId() ?? null, activeOverlay: "none",
      windowMaximized: false, fullscreen: false, canReopenClosedTab: false,
      trustedGoogleAutoRoute: persistence.getTrustedGoogleAutoRoute(),
      spaces: tm?.getSpacesSummary() ?? [], tabs: tm?.getTabsSummary() ?? [],
      downloads: [], bookmarks: [], findState: { active: false, text: "", activeMatchOrdinal: 0, matches: 0 },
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
    emitState() {},
    emitEvent() {},
    sessionPersistenceEnabled: false,
    launchTrustedChrome: (url) => {
      launchedUrls.push(url);
      if (launchMode === "no_browser") {
        return { launched: false, url, reason: "no_system_browser", installHint: TRUSTED_CHROME_NO_BROWSER_HINT };
      }
      return { launched: true, binary: "/usr/bin/google-chrome", browserKind: "chrome", browserName: "Google Chrome", url };
    },
  });

  const tab = tm.openTab("https://www.google.com/search?q=cairn");
  const wc = tab.view.webContents;

  // Enabled by default out-of-the-box; explicit opt-out disables pre-navigation interception
  assert.equal(persistence.getTrustedGoogleAutoRoute(), true);
  await persistence.setTrustedGoogleAutoRoute(false);
  let prevented = false;
  wc.emit("will-navigate", { preventDefault() { prevented = true; }, isMainFrame: true }, "https://gemini.google.com/app", false, true);
  assert.equal(prevented, false);
  assert.equal(launchedUrls.length, 0);

  // Re-enable opt-in
  await persistence.setTrustedGoogleAutoRoute(true);

  // Subframe will-navigate & will-redirect must NEVER be intercepted
  prevented = false;
  wc.emit("will-navigate", { preventDefault() { prevented = true; }, isMainFrame: false }, "https://accounts.google.com/ServiceLogin", false, false);
  wc.emit("will-redirect", { preventDefault() { prevented = true; }, frame: { id: "subframe" } }, "https://accounts.google.com/ServiceLogin");
  assert.equal(prevented, false);
  assert.equal(launchedUrls.length, 0);

  // Non-allowlisted Google Search / Fonts / YouTube must NEVER be intercepted
  for (const nonAppUrl of [
    "https://www.google.com/search?q=test",
    "https://fonts.googleapis.com/css2",
    "https://www.youtube.com/watch?v=1",
  ]) {
    prevented = false;
    wc.emit("will-navigate", { preventDefault() { prevented = true; }, isMainFrame: true }, nonAppUrl, false, true);
    assert.equal(prevented, false);
  }
  assert.equal(launchedUrls.length, 0);

  // Top-level will-navigate to allowlisted Gemini launches Trusted Chrome and sets mode: "routed"
  prevented = false;
  wc.emit("will-navigate", { preventDefault() { prevented = true; }, isMainFrame: true }, "https://gemini.google.com/app", false, true);
  assert.equal(prevented, true);
  assert.deepEqual(launchedUrls, ["https://gemini.google.com/app"]);
  assert.equal(tm.getTabsSummary()[0].authHandoff?.mode, "routed");
  assert.equal(tm.getTabsSummary()[0].authHandoff?.forceSyncOmnibox, true);

  // Top-level will-redirect to allowlisted Mail routes cleanly
  prevented = false;
  wc.emit("will-redirect", { preventDefault() { prevented = true; }, isMainFrame: true }, "https://mail.google.com/mail/u/0/", false, true);
  assert.equal(prevented, true);
  assert.equal(launchedUrls[1], "https://mail.google.com/mail/u/0/");

  // window.open / target="_blank" to allowlisted Drive denies new window, routes cleanly, and does NOT forceSyncOmnibox on opener tab
  const openRes = wc.windowOpenHandler({ url: "https://drive.google.com/drive/my-drive", disposition: "foreground-tab", features: "" });
  assert.deepEqual(openRes, { action: "deny" });
  assert.equal(launchedUrls[2], "https://drive.google.com/drive/my-drive");
  assert.equal(tm.getTabsSummary().length, 1);
  assert.equal(tm.getTabsSummary()[0].url, "https://www.google.com/search?q=cairn");
  assert.equal(tm.getTabsSummary()[0].authHandoff?.mode, "routed");
  assert.equal(tm.getTabsSummary()[0].authHandoff?.forceSyncOmnibox, false);

  // Direct omnibox navigate() when opted-in routes without overwriting WebContentsView
  const loadsBefore = wc.loadedUrls.length;
  tm.navigate("https://docs.google.com/document/d/1", tab.windowId);
  assert.equal(wc.loadedUrls.length, loadsBefore);
  assert.equal(launchedUrls[3], "https://docs.google.com/document/d/1");

  // Missing system browser sets mode: "no_browser" with installHint
  launchMode = "no_browser";
  tm.navigate("https://aistudio.google.com/", tab.windowId);
  assert.equal(tm.getTabsSummary()[0].authHandoff?.mode, "no_browser");
  assert.equal(tm.getTabsSummary()[0].authHandoff?.installHint, TRUSTED_CHROME_NO_BROWSER_HINT);

  await persistence.flush();
});

test("TabViewManager preserves routed/no_browser across did-navigate-in-page, auto-routes openTab, and ignores isSameDocument", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "cairn-handoff-lifecycle-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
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
            currentUrl: "",
            loadedUrls: [],
            mainFrame: { id: "main-frame" },
            destroyed: false,
            reloadCalls: 0,
            isDestroyed() { return this.destroyed; },
            loadURL(u) { this.currentUrl = u; this.loadedUrls.push(u); return Promise.resolve(); },
            reload() { this.reloadCalls += 1; },
            focus() {},
            setAudioMuted() {},
            setZoomFactor() {},
            getURL() { return this.currentUrl; },
            getTitle() { return "Test"; },
            getZoomFactor() { return 1; },
            navigationHistory: { canGoBack: () => false, canGoForward: () => false },
            setWindowOpenHandler(fn) { this.windowOpenHandler = fn; },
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
          setUserAgent() {},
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
    name: "stub-electron-lifecycle",
    setup(build) {
      build.onResolve({ filter: /^electron$/ }, () => ({ path: stubUrl, external: true }));
    },
  };
  const wmOut = join(dir, "wm.mjs");
  const tvOut = join(dir, "tv.mjs");
  await Promise.all([
    esbuild.build({ entryPoints: [join(pkgRoot, "src", "main", "window-manager.ts")], outfile: wmOut, bundle: true, platform: "node", format: "esm", plugins: [stubPlugin], logLevel: "silent" }),
    esbuild.build({ entryPoints: [join(pkgRoot, "src", "main", "tab-views.ts")], outfile: tvOut, bundle: true, platform: "node", format: "esm", plugins: [stubPlugin], logLevel: "silent" }),
  ]);
  const [{ WindowManager }, { TabViewManager }] = await Promise.all([
    import(pathToFileURL(wmOut).href),
    import(pathToFileURL(tvOut).href),
  ]);

  const persistence = new ShellPersistence(join(dir, "state"));
  const events = [];
  let homeUrl = "file:///opt/cairn/home.html";
  const darwinOpts = {
    platform: "darwin",
    env: { PATH: "" },
    realpath: (p) => p,
    isExecutable: (p) => p === "/usr/bin/open",
    isAppBundle: () => false,
    spawnFn: () => { throw new Error("Unavailable"); },
  };
  const launchedCalls = [];
  let launchMode = "routed";
  let tm;
  const wm = new WindowManager({
    preloadPath: join(dir, "preload.cjs"),
    appPath: dir,
    getInitialTheme: () => "dark",
    getState: () => ({
      version: "3.0.0", chromeVersion: "156.0.0.0", electronVersion: "45.0.0",
      theme: "dark", resolvedTheme: "dark", activeSpaceId: "default",
      activeTabId: tm?.getActiveTabId() ?? null, activeOverlay: "none",
      windowMaximized: false, fullscreen: false, canReopenClosedTab: false,
      trustedGoogleAutoRoute: persistence.getTrustedGoogleAutoRoute(),
      spaces: tm?.getSpacesSummary() ?? [], tabs: tm?.getTabsSummary() ?? [],
      downloads: [], bookmarks: [], findState: { active: false, text: "", activeMatchOrdinal: 0, matches: 0 },
    }),
    onWindowClosed() {},
    onWindowStateChanged() {},
  });
  tm = new TabViewManager({
    windowManager: wm,
    persistence,
    downloads: { attachToSession() {}, list: () => [] },
    getHomeUrl: () => homeUrl,
    getUserAgent: () => "Mozilla/5.0 Chrome/156.0.0.0 Safari/537.36",
    emitState() {},
    emitEvent(event, data) { events.push({ event, data }); },
    sessionPersistenceEnabled: false,
    launchTrustedChrome(url, opts) {
      launchedCalls.push({ url, opts });
      if (launchMode === "no_browser") {
        return { launched: false, url, reason: "no_system_browser", installHint: TRUSTED_CHROME_NO_BROWSER_HINT };
      }
      if (launchMode === "darwin") {
        return launchTrustedChromeSpace(url, { ...opts, ...darwinOpts });
      }
      return { launched: true, binary: "/usr/bin/google-chrome", browserKind: "chrome", browserName: "Google Chrome", url };
    },
  });

  // 1. did-navigate-in-page must NOT overwrite routed/no_browser back to rejected (manual opt-out mode)
  await persistence.setTrustedGoogleAutoRoute(false);
  const tab = tm.openTab("https://accounts.google.com/v3/signin/rejected?continue=https%3A%2F%2Fgemini.google.com%2Fapp");
  const rejectedUrl = "https://accounts.google.com/v3/signin/rejected?continue=https%3A%2F%2Fgemini.google.com%2Fapp";
  tab.view.webContents.currentUrl = rejectedUrl;
  tab.view.webContents.emit("did-navigate", {}, rejectedUrl);
  const eventsAfterReject = events.length;

  tm.setAuthHandoffOutcomeForTab(tab.tabId, "https://gemini.google.com/app", {
    launched: true,
    binary: "/usr/bin/google-chrome",
    browserName: "Google Chrome",
    url: "https://gemini.google.com/app",
  });
  assert.equal(tm.getTabsSummary().find((t) => t.tabId === tab.tabId)?.authHandoff?.mode, "routed");
  const eventsAfterRouted = events.length;

  const strippedUrl = "https://accounts.google.com/v3/signin/rejected";
  tab.view.webContents.currentUrl = strippedUrl;
  tab.view.webContents.emit("did-navigate-in-page", {}, strippedUrl);
  assert.equal(tm.getTabsSummary().find((t) => t.tabId === tab.tabId)?.authHandoff?.mode, "routed");
  assert.equal(events.length, eventsAfterRouted);

  tm.setAuthHandoffOutcomeForTab(tab.tabId, "https://gemini.google.com/app", {
    launched: false,
    reason: "no_system_browser",
    installHint: TRUSTED_CHROME_NO_BROWSER_HINT,
    url: "https://gemini.google.com/app",
  });
  tab.view.webContents.emit("did-navigate-in-page", {}, strippedUrl);
  assert.equal(tm.getTabsSummary().find((t) => t.tabId === tab.tabId)?.authHandoff?.mode, "no_browser");
  assert.equal(events.length, eventsAfterRouted);

  // 2. openTab auto-routes when opted in without calling loadURL(googleUrl), and preserves initial home did-navigate
  await persistence.setTrustedGoogleAutoRoute(true);
  launchedCalls.length = 0;
  const directTab = tm.openTab("https://gemini.google.com/app");
  assert.deepEqual(launchedCalls.map((c) => c.url), ["https://gemini.google.com/app"]);
  assert.deepEqual(directTab.view.webContents.loadedUrls, ["file:///opt/cairn/home.html"]);
  assert.equal(tm.getTabsSummary().find((t) => t.tabId === directTab.tabId)?.authHandoff?.mode, "routed");

  // Initial home.html did-navigate from loadURL must keep the routed confirmation bar
  directTab.view.webContents.emit("did-navigate", {}, "file:///opt/cairn/home.html");
  assert.equal(tm.getTabsSummary().find((t) => t.tabId === directTab.tabId)?.authHandoff?.mode, "routed");

  // Async child.on("error") with EACCES targets directTab even after another tab becomes active
  const otherTab = tm.openTab("https://example.com");
  assert.equal(tm.getActiveTabId(), otherTab.tabId);
  launchedCalls[0].opts.onError(Object.assign(new Error("EACCES"), { code: "EACCES" }));
  assert.equal(tm.getTabsSummary().find((t) => t.tabId === directTab.tabId)?.authHandoff?.mode, "rejected");
  assert.equal(tm.getTabsSummary().find((t) => t.tabId === directTab.tabId)?.authHandoff?.reason, "spawn_failed");
  assert.equal(tm.getTabsSummary().find((t) => t.tabId === otherTab.tabId)?.authHandoff ?? null, null);

  // 3. Same-document will-navigate must NOT re-trigger auto-route
  const countBeforeSameDoc = launchedCalls.length;
  let sameDocPrevented = false;
  otherTab.view.webContents.emit(
    "will-navigate",
    { preventDefault() { sameDocPrevented = true; }, isSameDocument: true, isMainFrame: true },
    "https://gemini.google.com/app#frag",
    false,
    true,
  );
  assert.equal(sameDocPrevented, false);
  assert.equal(launchedCalls.length, countBeforeSameDoc);

  // 4. navigate() & openHome() immediately clear stale authHandoff before loadURL settles
  tm.setAuthHandoffOutcomeForTab(directTab.tabId, "https://gemini.google.com/app", {
    launched: true,
    binary: "/usr/bin/google-chrome",
    browserName: "Google Chrome",
    url: "https://gemini.google.com/app",
  });
  tm.activateTab({ tabId: directTab.tabId }, true);
  tm.navigate("https://example.org", directTab.windowId);
  assert.equal(tm.getTabsSummary().find((t) => t.tabId === directTab.tabId)?.authHandoff ?? null, null);

  tm.setAuthHandoffOutcomeForTab(directTab.tabId, "https://gemini.google.com/app", {
    launched: true,
    binary: "/usr/bin/google-chrome",
    browserName: "Google Chrome",
    url: "https://gemini.google.com/app",
  });
  tm.openHome(undefined, directTab.windowId);
  assert.equal(tm.getTabsSummary().find((t) => t.tabId === directTab.tabId)?.authHandoff ?? null, null);

  // 5. did-navigate / did-navigate-in-page to /v3/signin/rejected auto-routes once (deduped), and reload() force-routes instead of reloading Electron
  const navTab = tm.openTab("https://example.com");
  launchedCalls.length = 0;
  const rejectedCloudUrl = "https://accounts.google.com/v3/signin/rejected?continue=https%3A%2F%2Fconsole.cloud.google.com%2Fapis%2Fcredentials";
  navTab.view.webContents.currentUrl = rejectedCloudUrl;
  navTab.view.webContents.emit("did-navigate", {}, rejectedCloudUrl);
  assert.deepEqual(launchedCalls.map((c) => c.url), ["https://console.cloud.google.com/apis/credentials"]);
  assert.equal(tm.getTabsSummary().find((t) => t.tabId === navTab.tabId)?.authHandoff?.mode, "routed");

  // Repeated did-navigate & SPA did-navigate-in-page must deduplicate without launching a second window
  navTab.view.webContents.emit("did-navigate", {}, rejectedCloudUrl);
  const strippedCloudUrl = "https://accounts.google.com/v3/signin/rejected";
  navTab.view.webContents.currentUrl = strippedCloudUrl;
  navTab.view.webContents.emit("did-navigate-in-page", {}, strippedCloudUrl);
  assert.equal(launchedCalls.length, 1);

  // User pressing Reload on the rejected tab force-launches Trusted Chrome (preserving continue target) and skips wc.reload()
  const reloadsBefore = navTab.view.webContents.reloadCalls;
  tm.reload(navTab.windowId);
  assert.equal(navTab.view.webContents.reloadCalls, reloadsBefore);
  assert.deepEqual(launchedCalls.map((c) => c.url), [
    "https://console.cloud.google.com/apis/credentials",
    "https://console.cloud.google.com/apis/credentials",
  ]);

  // Reloading a tab that was auto-routed via openTab/navigate (url is home.html, forceSyncOmnibox: true) relaunches Trusted Chrome instead of reloading home.html
  launchedCalls.length = 0;
  const autoRoutedHomeTab = tm.openTab("https://gemini.google.com/app");
  assert.equal(autoRoutedHomeTab.url, "file:///opt/cairn/home.html");
  assert.equal(launchedCalls.length, 1);
  tm.reload(autoRoutedHomeTab.windowId);
  assert.equal(autoRoutedHomeTab.view.webContents.reloadCalls, 0);
  assert.deepEqual(launchedCalls.map((c) => c.url), [
    "https://gemini.google.com/app",
    "https://gemini.google.com/app",
  ]);

  // Reloading a non-Google tab still calls wc.reload() normally
  const plainTab = tm.openTab("https://example.org");
  tm.reload(plainTab.windowId);
  assert.equal(plainTab.view.webContents.reloadCalls, 1);

  // In-page SPA navigation to /v3/signin/rejected when starting from a passive state immediately auto-routes
  const spaTab = tm.openTab("https://example.org/login");
  launchedCalls.length = 0;
  spaTab.view.webContents.currentUrl = rejectedCloudUrl;
  spaTab.view.webContents.emit("did-navigate-in-page", {}, rejectedCloudUrl);
  assert.deepEqual(launchedCalls.map((c) => c.url), ["https://console.cloud.google.com/apis/credentials"]);
  assert.equal(tm.getTabsSummary().find((t) => t.tabId === spaTab.tabId)?.authHandoff?.mode, "routed");

  // SPA replaceState after async spawn_failed (EACCES) must NOT double-spawn or clobber handoffUrl
  launchedCalls[0].opts.onError(Object.assign(new Error("EACCES"), { code: "EACCES" }));
  assert.equal(tm.getTabsSummary().find((t) => t.tabId === spaTab.tabId)?.authHandoff?.reason, "spawn_failed");
  spaTab.view.webContents.currentUrl = strippedCloudUrl;
  spaTab.view.webContents.emit("did-navigate-in-page", {}, strippedCloudUrl);
  assert.equal(launchedCalls.length, 1);
  assert.equal(tm.getTabsSummary().find((t) => t.tabId === spaTab.tabId)?.authHandoff?.handoffUrl, "https://console.cloud.google.com/apis/credentials");
  assert.equal(tm.getTabsSummary().find((t) => t.tabId === spaTab.tabId)?.authHandoff?.reason, "spawn_failed");

  const auth = "https://accounts.google.com/o/oauth2/v2/auth?client_id=example";
  const opener = "https://example.org/login";
  const error = (code) => Object.assign(new Error(code), { code });
  await t.test("all six error orders after two retries preserve only the latest generation", () => {
    for (const order of ["012", "021", "102", "120", "201", "210"]) {
      const r = tm.openTab(opener);
      const view = r.view.webContents;
      launchedCalls.length = 0;
      tm.navigate(auth, r.windowId);
      tm.reload(r.windowId);
      tm.reload(r.windowId);
      assert.deepEqual(launchedCalls.map((c) => c.url), [auth, auth, auth]);
      assert.deepEqual(view.loadedUrls, [opener]);
      assert.equal(view.reloadCalls, 0);
      let mode = "routed";
      for (const idx of order) {
        launchedCalls[idx].opts.onError(error(idx === "2" ? "EACCES" : "ENOENT"));
        if (idx === "2") mode = "rejected";
        assert.equal(r.authHandoff.mode, mode, order);
        assert.equal(r.authHandoff.forceSyncOmnibox, true);
        assert.equal(launchedCalls.length, 3);
      }
      assert.equal(r.authHandoff.reason, "spawn_failed");
      tm.closeTab({ tabId: r.tabId });
    }
  });
  await t.test("popup and omnibox launches cannot overwrite later navigation, retries or closed tabs", () => {
    for (const action of ["navigate", "home", "pending", "committed", "spa", "popup", "dismiss", "close"]) {
      launchedCalls.length = 0;
      const r = tm.openTab(opener);
      const view = r.view.webContents;
      const popup = (url) => view.windowOpenHandler({ url, disposition: "foreground-tab", features: "" });
      assert.deepEqual(popup(auth), { action: "deny" });
      assert.equal(r.url, opener);
      assert.equal(r.authHandoff.forceSyncOmnibox, false);
      assert.equal(launchedCalls.length, 1);
      launchedCalls[0].opts.onError(error("ENOENT"));
      assert.equal(r.authHandoff.reason, "no_system_browser");
      assert.equal(r.authHandoff.forceSyncOmnibox, false);
      tm.navigate(auth, r.windowId);
      assert.equal(launchedCalls.length, 2);
      assert.equal(r.authHandoff.forceSyncOmnibox, true);
      const next = "https://example.org/next";
      if (action === "navigate") tm.navigate(next, r.windowId);
      if (action === "home") tm.openHome(undefined, r.windowId);
      if (action === "pending") view.emit("will-navigate", { isMainFrame: true }, next);
      if (action === "committed") view.emit("did-navigate", {}, next);
      if (action === "spa") view.emit("did-navigate-in-page", {}, next, true);
      if (action === "popup") popup(GOOGLE_SIGNIN_FALLBACK_URL);
      if (action === "dismiss") tm.dismissAuthHandoff(r.windowId);
      if (action === "close") tm.closeTab({ tabId: r.tabId });
      const before = tm.getTabsSummary();
      launchedCalls[1].opts.onError(error("EACCES"));
      assert.deepEqual(tm.getTabsSummary(), before, action);
      assert.equal(launchedCalls.length, action === "popup" ? 3 : 2);
      if (action !== "close") tm.closeTab({ tabId: r.tabId });
    }
  });

  await t.test("missing Safari and failed open never navigate the embedded view", () => {
    launchMode = "darwin";
    for (const url of [auth, GOOGLE_SIGNIN_FALLBACK_URL]) {
      launchedCalls.length = 0;
      darwinOpts.isAppBundle = () => false;
      const r = tm.openTab(url);
      const view = r.view.webContents;
      assert.equal(r.authHandoff.reason, "no_system_browser");
      darwinOpts.isAppBundle = () => true;
      tm.reload(r.windowId);
      assert.equal(r.authHandoff.reason, "spawn_failed");
      const child = Object.assign(new EventEmitter(), { unref() {} });
      darwinOpts.spawnFn = () => child;
      tm.reload(r.windowId);
      assert.equal(r.authHandoff.browserName, "Safari");
      assert.deepEqual(launchedCalls.map((c) => c.url), [url, url, url]);
      assert.deepEqual(view.loadedUrls, [homeUrl]);
      assert.equal(view.reloadCalls, 0);
      tm.navigate(opener, r.windowId);
      child.emit("exit", 1);
      assert.equal(r.authHandoff, null);
      darwinOpts.spawnFn = () => { throw new Error("Unavailable"); };
    }
    homeUrl = auth;
    const fresh = tm.openTab(auth);
    assert.deepEqual(fresh.view.webContents.loadedUrls, ["about:blank"]);
  });

  await persistence.flush();
});

test("isSafeExternalHttpUrl normalization, Snap/ESR browser paths, hasTrustedChromeSingleton, and profile dir helper", async () => {
  assert.equal(isSafeExternalHttpUrl(" https://gemini.google.com "), "https://gemini.google.com/");
  assert.equal(isSafeExternalHttpUrl("https://example.com/a b"), "https://example.com/a%20b");
  assert.equal(isSafeExternalHttpUrl("https://example.com/\tbad"), null);
  assert.equal(isSafeExternalHttpUrl("https://example.com/\x00bad"), null);
  assert.equal(isSafeExternalHttpUrl("https://example.com/\x7fbad"), null);
  assert.equal(isSafeExternalHttpUrl("-flag-injection"), null);
  assert.equal(isSafeExternalHttpUrl("javascript:alert(1)"), null);

  assert.deepEqual(
    findSystemBrowser({ env: { PATH: "" }, isExecutable: (p) => p === "/snap/bin/chromium", realpath: (p) => p }),
    { binary: "/snap/bin/chromium", kind: "chromium", displayName: "Chromium" },
  );
  assert.deepEqual(
    findSystemBrowser({ env: { PATH: "" }, isExecutable: (p) => p === "/usr/bin/firefox-esr", realpath: (p) => p }),
    { binary: "/usr/bin/firefox-esr", kind: "firefox", displayName: "Firefox" },
  );
  assert.deepEqual(
    findSystemBrowser({ env: { PATH: "" }, isExecutable: (p) => p === "/snap/bin/firefox", realpath: (p) => p }),
    { binary: "/snap/bin/firefox", kind: "firefox", displayName: "Firefox" },
  );

  assert.equal(
    resolveDefaultTrustedChromeProfileDir("/home/alice"),
    join("/home/alice", ".local", "share", "cairn", "trusted-chrome"),
  );

  const dir = await mkdtemp(join(tmpdir(), "cairn-singleton-"));
  tempDirs.push(dir);
  assert.equal(hasTrustedChromeSingleton(dir), false);

  await writeFile(join(dir, "SingletonSocket"), "", "utf8");
  await symlink(`testhost-${process.pid}`, join(dir, "SingletonLock"));
  assert.equal(hasTrustedChromeSingleton(dir), true);

  await rm(join(dir, "SingletonLock"));
  await symlink("testhost-99999999", join(dir, "SingletonLock"));
  assert.equal(hasTrustedChromeSingleton(dir), false);

  // Live SingletonLock symlink without SingletonSocket must still return false
  await rm(join(dir, "SingletonLock"));
  await symlink(`testhost-${process.pid}`, join(dir, "SingletonLock"));
  await rm(join(dir, "SingletonSocket"));
  assert.equal(hasTrustedChromeSingleton(dir), false);

  assert.equal(
    classifyTrustedChromeSpawnError("https://gemini.google.com/app", Object.assign(new Error("ENOENT"), { code: "ENOENT" })).reason,
    "no_system_browser",
  );
  assert.equal(
    classifyTrustedChromeSpawnError("https://gemini.google.com/app", Object.assign(new Error("EACCES"), { code: "EACCES" })).reason,
    "spawn_failed",
  );
  assert.equal(
    classifyTrustedChromeSpawnError("https://gemini.google.com/app", Object.assign(new Error("ENOEXEC"), { code: "ENOEXEC" })).reason,
    "spawn_failed",
  );
});

test("shell-app cairn:openInSystemChrome routes gemini.google.com to Trusted Chrome and isolates async child errors by tabId", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cairn-shell-handoff-ipc-"));
  tempDirs.push(dir);
  const esbuild = await loadEsbuild();
  const fakeChromeBin = join(dir, "google-chrome");
  await writeFile(fakeChromeBin, "#!/bin/sh\nexit 0\n", "utf8");
  await chmod(fakeChromeBin, 0o755);

  const electronStub = join(dir, "electron-stub.mjs");
  const childStub = join(dir, "child-stub.mjs");
  const outFile = join(dir, "shell-app-bundle.mjs");

  await writeFile(
    electronStub,
    `
      import { EventEmitter } from "node:events";
      let nextWcId = 1;
      let nextWinId = 1;
      const log = globalThis.__shellHandoffTestLog;
      export const app = {
        userAgentFallback: "Mozilla/5.0 Cairn/3.0.0 Electron/45.0.0 Chrome/156.0.0.0 Safari/537.36",
        commandLine: { appendSwitch() {} },
        setName() {},
        getLocale: () => "en-US",
        whenReady: () => Promise.resolve(),
        getAppPath: () => ${JSON.stringify(dir)},
        on() {},
        quit() {},
        exit() {},
      };
      export const protocol = { registerSchemesAsPrivileged() {} };
      export const nativeTheme = { shouldUseDarkColors: true, on() {} };
      export const ipcMain = { handle(ch, fn) { log.ipcHandlers.set(ch, fn); } };
      export const shell = { openPath: async () => "", showItemInFolder() {} };
      export const Menu = { buildFromTemplate: () => ({ popup() {} }) };
      export const clipboard = { writeText() {} };
      export const nativeImage = { createFromPath: () => ({ isEmpty: () => true }) };
      export const screen = {
        getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } }),
        getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } }),
      };
      const uiSession = {
        protocol: { handle() {} },
        setUserAgent() {},
        on() {},
      };
      export const session = {
        defaultSession: { setUserAgent() {}, on() {} },
        fromPartition: () => uiSession,
      };
      export class WebContentsView {
        constructor() {
          const emitter = new EventEmitter();
          this.webContents = Object.assign(emitter, {
            id: nextWcId++,
            currentUrl: "",
            mainFrame: { url: "cairn-ui://shell/topbar.html" },
            destroyed: false,
            isDestroyed() { return this.destroyed; },
            loadURL(u) { this.currentUrl = u; return Promise.resolve(); },
            focus() {},
            setAudioMuted() {},
            setZoomFactor() {},
            getURL() { return this.currentUrl; },
            getTitle() { return "Tab"; },
            getZoomFactor() { return 1; },
            navigationHistory: { canGoBack: () => false, canGoForward: () => false },
            setWindowOpenHandler() {},
            send() {},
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
          this.contentView = { addChildView() {}, removeChildView() {} };
        }
        getBounds() { return { x: 0, y: 0, width: 1440, height: 900 }; }
        getNormalBounds() { return { x: 0, y: 0, width: 1440, height: 900 }; }
        getContentSize() { return [1440, 900]; }
        isDestroyed() { return false; }
        isMaximized() { return false; }
        isFullScreen() { return false; }
        setFullScreen() {}
        setBackgroundColor() {}
        minimize() {} maximize() {} unmaximize() {}
        close() {} show() {} restore() {} focus() {} isMinimized() { return false; }
      }
    `,
    "utf8",
  );

  await writeFile(
    childStub,
    `
      import { EventEmitter } from "node:events";
      export function execFile() {}
      export function spawn(bin, args, opts) {
        const child = new EventEmitter();
        child.unref = () => {};
        globalThis.__shellHandoffTestLog.spawns.push({ bin, args, opts, child });
        return child;
      }
    `,
    "utf8",
  );

  await esbuild.build({
    entryPoints: [join(pkgRoot, "src", "main", "shell-app.ts")],
    outfile: outFile,
    bundle: true,
    platform: "node",
    format: "esm",
    plugins: [
      {
        name: "stub-shell-handoff-ipc",
        setup(build) {
          build.onResolve({ filter: /^electron$/ }, () => ({ path: electronStub }));
          build.onResolve({ filter: /^node:child_process$/ }, () => ({ path: childStub }));
        },
      },
    ],
    logLevel: "silent",
  });

  const runnerPath = join(dir, "runner.mjs");
  await writeFile(
    runnerPath,
    `
      import assert from "node:assert/strict";
      let resolveReady;
      const ready = new Promise((r) => { resolveReady = r; });
      const log = globalThis.__shellHandoffTestLog = {
        ipcHandlers: new Map(),
        spawns: [],
      };
      const origSet = log.ipcHandlers.set.bind(log.ipcHandlers);
      log.ipcHandlers.set = (k, v) => {
        const res = origSet(k, v);
        if (k === "cairn:cockpitQuery") resolveReady();
        return res;
      };
      await import(${JSON.stringify(pathToFileURL(outFile).href)});
      await ready;

      const mainFrame = { url: "cairn-ui://shell/topbar.html" };
      const ipcEvent = { senderFrame: mainFrame, sender: { mainFrame } };
      const getState = log.ipcHandlers.get("cairn:getState");
      const openInSystemChrome = log.ipcHandlers.get("cairn:openInSystemChrome");
      const newTab = log.ipcHandlers.get("cairn:newTab");

      const initialState = await getState(ipcEvent, {});
      const tab1Id = initialState.activeTabId;
      assert.ok(tab1Id);

      // Calling openInSystemChrome("https://gemini.google.com/app") without matching activeTab URL or explicit tabId
      // must use Trusted Chrome Space AND must NOT mutate the unrelated active tab's banner
      const launched = await openInSystemChrome(ipcEvent, { url: "https://gemini.google.com/app" });
      assert.equal(launched, true);
      assert.equal(log.spawns.length, 1);
      assert.equal(log.spawns[0].bin, ${JSON.stringify(fakeChromeBin)});
      assert.equal(log.spawns[0].args.includes("--class=CairnTrusted"), process.platform !== "darwin");
      assert.equal(log.spawns[0].args.includes("https://gemini.google.com/app"), true);
      assert.equal(log.spawns[0].args.includes("--engine=chrome"), false);
      const afterUnmatched = await getState(ipcEvent, {});
      assert.equal(afterUnmatched.tabs.find((t) => t.tabId === tab1Id)?.authHandoff ?? null, null);

      // Explicit tabId (or matching activeTab URL) targets tab1Id and isolates async child EACCES after tab switch
      const targetedLaunch = await openInSystemChrome(ipcEvent, { url: "https://gemini.google.com/app", tabId: tab1Id });
      assert.equal(targetedLaunch, true);
      assert.equal(log.spawns.length, 2);

      // Switch to a second tab before child #1 emits EACCES: tab1 must get spawn_failed, tab2 must stay untouched
      const { tabId: tab2Id } = await newTab(ipcEvent, { url: "https://example.com" });
      assert.notEqual(tab2Id, tab1Id);
      log.spawns[1].child.emit("error", Object.assign(new Error("EACCES"), { code: "EACCES" }));

      const afterEacces = await getState(ipcEvent, {});
      const t1 = afterEacces.tabs.find((t) => t.tabId === tab1Id);
      const t2 = afterEacces.tabs.find((t) => t.tabId === tab2Id);
      assert.equal(t1?.authHandoff?.mode, "rejected");
      assert.equal(t1?.authHandoff?.reason, "spawn_failed");
      assert.equal(t2?.authHandoff ?? null, null);

      const retry = { url: "https://accounts.google.com/ServiceLogin", tabId: tab2Id };
      await openInSystemChrome(ipcEvent, retry);
      await openInSystemChrome(ipcEvent, retry);
      assert.equal(log.spawns.length, 4);
      log.spawns[2].child.emit("error", Object.assign(new Error("ENOENT"), { code: "ENOENT" }));
      const status = async () => (await getState(ipcEvent, {})).tabs.find((t) => t.tabId === tab2Id).authHandoff;
      assert.equal((await status()).mode, "routed");
      log.spawns[3].child.emit("error", Object.assign(new Error("EACCES"), { code: "EACCES" }));
      assert.equal((await status()).reason, "spawn_failed");

      // Default trustedGoogleAutoRoute is true; toggling false -> true on a rejected active tab immediately launches Trusted Chrome
      assert.equal(afterEacces.trustedGoogleAutoRoute, true);
      const setAutoRoute = log.ipcHandlers.get("cairn:set-trusted-google-auto-route");
      assert.deepEqual(await setAutoRoute(ipcEvent, { enabled: false }), { trustedGoogleAutoRoute: false });
      const { tabId: rejectedTabId } = await newTab(ipcEvent, {
        url: "https://accounts.google.com/v3/signin/rejected?continue=https%3A%2F%2Fconsole.cloud.google.com%2Fapis%2Fcredentials",
      });
      const spawnsBeforeEnable = log.spawns.length;
      assert.deepEqual(await setAutoRoute(ipcEvent, { enabled: true }), { trustedGoogleAutoRoute: true });
      assert.equal(log.spawns.length, spawnsBeforeEnable + 1);
      const latestSpawn = log.spawns[log.spawns.length - 1];
      assert.equal(latestSpawn.bin, ${JSON.stringify(fakeChromeBin)});
      assert.equal(latestSpawn.args.includes("--class=CairnTrusted"), process.platform !== "darwin");
      assert.equal(latestSpawn.args.includes("https://console.cloud.google.com/apis/credentials"), true);
      const afterEnable = await getState(ipcEvent, {});
      assert.equal(afterEnable.tabs.find((t) => t.tabId === rejectedTabId)?.authHandoff?.mode, "routed");

      // Idempotent setTrustedGoogleAutoRoute(true) when already routed must NOT spawn a duplicate Chrome window
      await setAutoRoute(ipcEvent, { enabled: true });
      assert.equal(log.spawns.length, spawnsBeforeEnable + 1);

      // Concurrent toggle-off while enabling must NOT spawn after store settles to false
      await setAutoRoute(ipcEvent, { enabled: false });
      const { tabId: raceTabId } = await newTab(ipcEvent, {
        url: "https://accounts.google.com/v3/signin/rejected?continue=https%3A%2F%2Fcolab.research.google.com%2F",
      });
      assert.ok(raceTabId);
      const spawnsBeforeRace = log.spawns.length;
      await Promise.all([
        setAutoRoute(ipcEvent, { enabled: true }),
        setAutoRoute(ipcEvent, { enabled: false }),
      ]);
      assert.equal(log.spawns.length, spawnsBeforeRace);
    `,
    "utf8",
  );

  await execFileAsync(process.execPath, [runnerPath], {
    env: {
      ...process.env,
      HOME: dir,
      CAIRN_STATE_DIR: join(dir, "state"),
      CAIRN_HOME_URL: "about:blank",
      CAIRN_SESSION_RESTORE: "0",
      CAIRN_SYSTEM_BROWSER_BIN: fakeChromeBin,
    },
  });
});

test("shell-app performTrustedChromeHandoff launches Trusted Chrome directly even with connected controlServer and never emits openInSystemChrome", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cairn-shell-handoff-sock-"));
  tempDirs.push(dir);
  const esbuild = await loadEsbuild();
  const fakeChromeBin = join(dir, "google-chrome");
  await writeFile(fakeChromeBin, "#!/bin/sh\nexit 0\n", "utf8");
  await chmod(fakeChromeBin, 0o755);

  const electronStub = join(dir, "electron-stub.mjs");
  const childStub = join(dir, "child-stub.mjs");
  const outFile = join(dir, "shell-app-bundle.mjs");
  const sockPath = join(dir, "cairn.sock");

  await writeFile(
    electronStub,
    `
      import { EventEmitter } from "node:events";
      let nextWcId = 1;
      let nextWinId = 1;
      const log = globalThis.__shellSockTestLog;
      export const app = {
        userAgentFallback: "Mozilla/5.0 Cairn/3.0.0 Electron/45.0.0 Chrome/156.0.0.0 Safari/537.36",
        commandLine: { appendSwitch() {} },
        setName() {},
        getLocale: () => "en-US",
        whenReady: () => Promise.resolve(),
        getAppPath: () => ${JSON.stringify(dir)},
        on() {},
        quit() {},
        exit() {},
      };
      export const protocol = { registerSchemesAsPrivileged() {} };
      export const nativeTheme = { shouldUseDarkColors: true, on() {} };
      export const ipcMain = { handle(ch, fn) { log.ipcHandlers.set(ch, fn); } };
      export const shell = { openPath: async () => "", showItemInFolder() {} };
      export const Menu = { buildFromTemplate: () => ({ popup() {} }) };
      export const clipboard = { writeText() {} };
      export const nativeImage = { createFromPath: () => ({ isEmpty: () => true }) };
      export const screen = {
        getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } }),
        getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } }),
      };
      const uiSession = { protocol: { handle() {} }, setUserAgent() {}, on() {} };
      export const session = { defaultSession: { setUserAgent() {}, on() {} }, fromPartition: () => uiSession };
      export class WebContentsView {
        constructor() {
          const emitter = new EventEmitter();
          this.webContents = Object.assign(emitter, {
            id: nextWcId++,
            currentUrl: "",
            mainFrame: { url: "cairn-ui://shell/topbar.html" },
            destroyed: false,
            isDestroyed() { return this.destroyed; },
            loadURL(u) { this.currentUrl = u; return Promise.resolve(); },
            focus() {},
            setAudioMuted() {},
            setZoomFactor() {},
            getURL() { return this.currentUrl; },
            getTitle() { return "Tab"; },
            getZoomFactor() { return 1; },
            navigationHistory: { canGoBack: () => false, canGoForward: () => false },
            setWindowOpenHandler() {},
            send() {},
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
          this.contentView = { addChildView() {}, removeChildView() {} };
        }
        getBounds() { return { x: 0, y: 0, width: 1440, height: 900 }; }
        getNormalBounds() { return { x: 0, y: 0, width: 1440, height: 900 }; }
        getContentSize() { return [1440, 900]; }
        isDestroyed() { return false; }
        isMaximized() { return false; }
        isFullScreen() { return false; }
        setFullScreen() {}
        setBackgroundColor() {}
        minimize() {} maximize() {} unmaximize() {}
        close() {} show() {} restore() {} focus() {} isMinimized() { return false; }
      }
    `,
    "utf8",
  );

  await writeFile(
    childStub,
    `
      import { EventEmitter } from "node:events";
      export function execFile() {}
      export function spawn(bin, args, opts) {
        const child = new EventEmitter();
        child.unref = () => {};
        globalThis.__shellSockTestLog.spawns.push({ bin, args, opts, child });
        return child;
      }
    `,
    "utf8",
  );

  await esbuild.build({
    entryPoints: [join(pkgRoot, "src", "main", "shell-app.ts")],
    outfile: outFile,
    bundle: true,
    platform: "node",
    format: "esm",
    plugins: [
      {
        name: "stub-shell-sock",
        setup(build) {
          build.onResolve({ filter: /^electron$/ }, () => ({ path: electronStub }));
          build.onResolve({ filter: /^node:child_process$/ }, () => ({ path: childStub }));
        },
      },
    ],
    logLevel: "silent",
  });

  const runnerPath = join(dir, "runner.mjs");
  await writeFile(
    runnerPath,
    `
      import assert from "node:assert/strict";
      import net from "node:net";
      let resolveReady;
      const ready = new Promise((r) => { resolveReady = r; });
      const log = globalThis.__shellSockTestLog = { ipcHandlers: new Map(), spawns: [] };
      const origSet = log.ipcHandlers.set.bind(log.ipcHandlers);
      log.ipcHandlers.set = (k, v) => {
        const res = origSet(k, v);
        if (k === "cairn:cockpitQuery") resolveReady();
        return res;
      };
      await import(${JSON.stringify(pathToFileURL(outFile).href)});
      await ready;

      // Connect a control-server client to prove performTrustedChromeHandoff does NOT delegate to host
      const { existsSync } = await import("node:fs");
      for (let i = 0; i < 50 && !existsSync(${JSON.stringify(sockPath)}); i += 1) {
        await new Promise((r) => setTimeout(r, 10));
      }
      const sock = net.createConnection(${JSON.stringify(sockPath)});
      await new Promise((r, reject) => {
        sock.once("connect", r);
        sock.once("error", reject);
      });
      const events = [];
      let buf = "";
      sock.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        const lines = buf.split("\\n");
        buf = lines.pop() ?? "";
        for (const line of lines) {
          if (line.trim()) events.push(JSON.parse(line));
        }
      });

      const mainFrame = { url: "cairn-ui://shell/topbar.html" };
      const ipcEvent = { senderFrame: mainFrame, sender: { mainFrame } };
      const authHandoffOpen = log.ipcHandlers.get("cairn:auth-handoff-open");
      const openInSystemChrome = log.ipcHandlers.get("cairn:openInSystemChrome");
      const createTabRes = await log.ipcHandlers.get("cairn:newTab")(ipcEvent, { url: "https://example.com" });
      assert.ok(createTabRes.tabId);

      // Trusted Chrome handoff must spawn genuine Chrome with --class=CairnTrusted and emit authHandoffRouted (NOT openInSystemChrome)
      const handoffRes = await authHandoffOpen(ipcEvent, {
        url: "https://accounts.google.com/v3/signin/rejected?continue=https%3A%2F%2Fconsole.cloud.google.com%2Fapis%2Fcredentials",
      });
      assert.equal(handoffRes.launched, true);
      assert.equal(log.spawns.length, 1);
      assert.equal(log.spawns[0].bin, ${JSON.stringify(fakeChromeBin)});
      assert.equal(log.spawns[0].args.includes("--class=CairnTrusted"), process.platform !== "darwin");
      assert.equal(log.spawns[0].args.includes("https://console.cloud.google.com/apis/credentials"), true);

      // Non-handoff cairn-chrome request must still emit openInSystemChrome for --engine=chrome path
      await openInSystemChrome(ipcEvent, { url: "https://example.com", mode: "cairn-chrome" });
      await new Promise((r) => setTimeout(r, 30));

      const eventNames = events.map((e) => e.event);
      assert.equal(eventNames.includes("authHandoffRouted"), true);
      const openChromeEvents = events.filter((e) => e.event === "openInSystemChrome");
      assert.equal(openChromeEvents.length, 1);
      assert.equal(openChromeEvents[0].data.url, "https://example.com");

      sock.destroy();
      process.exit(0);
    `,
    "utf8",
  );

  await execFileAsync(process.execPath, [runnerPath], {
    env: {
      ...process.env,
      HOME: dir,
      CAIRN_STATE_DIR: join(dir, "state"),
      CAIRN_SHELL_SOCK: sockPath,
      CAIRN_HOME_URL: "about:blank",
      CAIRN_SESSION_RESTORE: "0",
      CAIRN_SYSTEM_BROWSER_BIN: fakeChromeBin,
    },
  });
});
