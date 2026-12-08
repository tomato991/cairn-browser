import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, stat, truncate, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { loadEsbuild } from "../../scripts/build.mjs";
import { ControlRpcError, ControlServer } from "../../dist/lib/control-server.mjs";
import { HISTORY_MAX_ENTRIES, ShellPersistence } from "../../dist/lib/persistence.mjs";
import { SHELL_TOPBAR_HEIGHT } from "../../dist/lib/types.mjs";

const execFileAsync = promisify(execFile);

const testDir = dirname(fileURLToPath(import.meta.url));
const pkgRoot = dirname(dirname(testDir));
const tempDirs = [];
const cleanupFns = [];

function makeRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

afterEach(async () => {
  while (cleanupFns.length > 0) await cleanupFns.pop()?.();
  while (tempDirs.length > 0) await rm(tempDirs.pop(), { recursive: true, force: true });
});

test("Persistence fuzz (100 seeds): concurrent history/bookmark/clear + random EOF truncation preserves invariants", async () => {
  const root = await mkdtemp(join(tmpdir(), "cairn-inv-persist-"));
  tempDirs.push(root);

  for (let seed = 1; seed <= 100; seed += 1) {
    const rng = makeRng(seed * 977 + 13);
    const dir = join(root, `seed-${seed}`);
    const store = new ShellPersistence(dir);
    const expectedBookmarks = new Set();
    const urlPool = Array.from({ length: 12 }, (_, i) => `https://s${seed}-u${i}.example/path`);

    const ops = [];
    const batchCount = 18 + Math.floor(rng() * 16);
    for (let step = 0; step < batchCount; step += 1) {
      const roll = rng();
      const url = urlPool[Math.floor(rng() * urlPool.length)];
      if (roll < 0.52) {
        ops.push(store.appendHistory(url, `Title-${seed}-${step}`));
      } else if (roll < 0.88) {
        if (expectedBookmarks.has(url)) expectedBookmarks.delete(url);
        else expectedBookmarks.add(url);
        ops.push(store.toggleBookmark(url, `Bookmark-${step}`));
      } else if (roll < 0.95) {
        expectedBookmarks.delete(url);
        ops.push(store.removeBookmark(url));
      } else {
        ops.push(store.clearHistory());
      }
    }
    await Promise.all(ops);
    await store.flush();

    if (existsSync(store.historyPath)) {
      const st = await stat(store.historyPath);
      if (st.size > 0) {
        const cut = Math.floor(rng() * Math.min(st.size, 64));
        if (cut > 0) await truncate(store.historyPath, st.size - cut);
      }
    }

    const reloaded = new ShellPersistence(dir);
    const hist = reloaded.getHistory(undefined, HISTORY_MAX_ENTRIES + 500);
    assert.ok(hist.length <= HISTORY_MAX_ENTRIES, `seed=${seed} exceeded HISTORY_MAX_ENTRIES`);
    assert.equal(reloaded.getBookmarks().length, expectedBookmarks.size, `seed=${seed} bookmark count mismatch`);
    for (const u of urlPool) {
      assert.equal(reloaded.isBookmarked(u), expectedBookmarks.has(u), `seed=${seed} parity mismatch for ${u}`);
    }

    // Appending after an EOF mid-line truncation must still reload cleanly without corrupting the new entry.
    const markerUrl = `https://after-trunc-${seed}.example/ok`;
    await reloaded.appendHistory(markerUrl, "AfterTrunc");
    await reloaded.flush();
    const reloaded2 = new ShellPersistence(dir);
    assert.equal(reloaded2.getHistory(undefined, 1)[0]?.url, markerUrl, `seed=${seed} post-truncation append lost`);
  }
});

test("Persistence compaction: >2500 history appends compact atomically and enforce 2000 cap", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cairn-inv-compact-"));
  tempDirs.push(dir);
  const store = new ShellPersistence(dir);

  for (let i = 0; i < 2501; i += 1) {
    await store.appendHistory(`https://compact-${i}.example`, `Title ${i}`);
  }
  await store.flush();

  const compactedLines = (await readFile(store.historyPath, "utf8")).trim().split("\n");
  assert.equal(compactedLines.length, HISTORY_MAX_ENTRIES);

  for (let i = 2501; i < 2520; i += 1) {
    await store.appendHistory(`https://compact-${i}.example`, `Title ${i}`);
  }
  await store.flush();

  const afterLines = (await readFile(store.historyPath, "utf8")).trim().split("\n");
  assert.equal(afterLines.length, HISTORY_MAX_ENTRIES + 19);
  const reloaded = new ShellPersistence(dir);
  assert.equal(reloaded.getHistory(undefined, 3000).length, HISTORY_MAX_ENTRIES);
  assert.equal(reloaded.getHistory(undefined, 1)[0].url, "https://compact-2519.example");
});

test("ControlServer NDJSON framing fuzz (100 seeds): mid-UTF8 splits, >4 MiB multi-line batches, FRAME_TOO_LARGE, prototype guard", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cairn-inv-ctl-"));
  tempDirs.push(dir);
  const sockPath = join(dir, "ctl.sock");
  const server = new ControlServer(sockPath, {
    ping: () => ({ ok: true, pid: 1, electronVersion: "45", chromeVersion: "156", protocolVersion: 1 }),
    getState: () => ({}),
    createTab: (p) => ({ tabId: String(p.spaceId), correlationId: "c", windowId: 1, partition: "p" }),
    bindTarget: () => { throw new ControlRpcError("INVALID_PARAMS", "x"); },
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

  const sendAndReadLines = (sock, expectedCount) =>
    new Promise((resolvePromise, rejectPromise) => {
      let raw = "";
      const out = [];
      const timer = setTimeout(() => rejectPromise(new Error(`Timed out waiting for ${expectedCount} lines (got ${out.length})`)), 5000);
      const onData = (d) => {
        raw += d.toString("utf8");
        let idx = raw.indexOf("\n");
        while (idx !== -1) {
          const line = raw.slice(0, idx).trim();
          raw = raw.slice(idx + 1);
          if (line) out.push(JSON.parse(line));
          if (out.length === expectedCount) {
            clearTimeout(timer);
            sock.off("data", onData);
            resolvePromise(out);
            return;
          }
          idx = raw.indexOf("\n");
        }
      };
      sock.on("data", onData);
    });

  // 100 seeds of fragmented multi-byte UTF-8 emoji chunks + prototype method checks
  const sock = connect(sockPath);
  cleanupFns.push(() => sock.destroy());
  await new Promise((r) => sock.once("connect", r));

  for (let seed = 1; seed <= 100; seed += 1) {
    const rng = makeRng(seed * 313 + 7);
    const label = `seed-${seed}-🚀🧪🎉中文-${"x".repeat(Math.floor(rng() * 64))}`;
    const protoMethods = ["__proto__", "constructor", "toString", "valueOf", "hasOwnProperty"];
    const badMethod = protoMethods[seed % protoMethods.length];
    const payload = Buffer.from(
      `${JSON.stringify({ id: `utf-${seed}`, method: "createTab", params: { spaceId: label } })}\n` +
      `${JSON.stringify({ id: `proto-${seed}`, method: badMethod, params: {} })}\n`,
      "utf8",
    );

    const waitRes = sendAndReadLines(sock, 2);
    // Split at 1-byte or small random sizes to force splits inside 4-byte UTF-8 emoji sequences
    let pos = 0;
    while (pos < payload.length) {
      const step = rng() < 0.5 ? 1 : 1 + Math.floor(rng() * 5);
      sock.write(payload.subarray(pos, pos + step));
      pos += step;
    }
    const resps = await waitRes;
    const byId = new Map(resps.map((r) => [r.id, r]));
    const okResp = byId.get(`utf-${seed}`);
    const badResp = byId.get(`proto-${seed}`);
    assert.equal(okResp?.ok, true);
    assert.equal(okResp?.result.tabId, label, `seed=${seed} UTF-8 corrupted`);
    assert.equal(badResp?.ok, false);
    assert.equal(badResp?.error.code, "METHOD_NOT_FOUND", `seed=${seed} prototype method ${badMethod} allowed`);
  }

  // Batched multi-line chunk > 4 MiB total where each individual line < 4 MiB must succeed
  const bigPad = "a".repeat(1024 * 1024);
  const batchLines = Array.from({ length: 5 }, (_, i) =>
    JSON.stringify({ id: `batch-${i}`, method: "createTab", params: { spaceId: `${i}-${bigPad}` } }),
  ).join("\n") + "\n";
  assert.ok(Buffer.byteLength(batchLines) > 5 * 1024 * 1024);
  const waitBatch = sendAndReadLines(sock, 5);
  sock.write(Buffer.from(batchLines, "utf8"));
  const batchResps = await waitBatch;
  assert.equal(batchResps.length, 5);
  for (const r of batchResps) assert.equal(r.ok, true);

  // Single > 4 MiB line must return FRAME_TOO_LARGE and close socket
  const sockOver = connect(sockPath);
  cleanupFns.push(() => sockOver.destroy());
  await new Promise((r) => sockOver.once("connect", r));
  const oversizedResult = await new Promise((resolvePromise) => {
    let acc = "";
    let closed = false;
    sockOver.on("data", (d) => { acc += d.toString("utf8"); });
    sockOver.on("close", () => {
      closed = true;
      resolvePromise({ msg: JSON.parse(acc.trim()), closed });
    });
    const overLine = `${JSON.stringify({ id: "over", method: "createTab", params: { spaceId: "x".repeat(4 * 1024 * 1024 + 64) } })}\n`;
    sockOver.write(overLine);
  });
  assert.equal(oversizedResult.msg.ok, false);
  assert.equal(oversizedResult.msg.error.code, "FRAME_TOO_LARGE");
  assert.equal(oversizedResult.closed, true);
});

test("Microtask state coalescing, hidden-overlay IPC skip, bounds cache, and focus restoration (100 seeds)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cairn-inv-wm-"));
  tempDirs.push(dir);
  const esbuild = await loadEsbuild();

  const stubPlugin = {
    name: "stub-electron",
    setup(build) {
      build.onResolve({ filter: /^electron$/ }, () => ({ path: "electron", namespace: "stub" }));
      build.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
        contents: `
          let nextId = 1;
          export class WebContentsView {
            constructor() {
              this.boundsCalls = [];
              this.webContents = {
                id: nextId++,
                sent: [],
                execCalls: 0,
                focusCalls: 0,
                destroyed: false,
                isDestroyed() { return this.destroyed; },
                on() {},
                loadURL() { return Promise.resolve(); },
                send(ch, data) { this.sent.push({ ch, data }); },
                focus() { this.focusCalls += 1; },
                executeJavaScript() { this.execCalls += 1; return Promise.resolve(); },
              };
            }
            setBackgroundColor() {}
            setBounds(r) { this.boundsCalls.push(r); }
          }
          export class BaseWindow {
            constructor() {
              this.id = 1;
              this.children = [];
              this.contentView = {
                addChildView: (v) => { if (!this.children.includes(v)) this.children.push(v); },
                removeChildView: (v) => { this.children = this.children.filter((x) => x !== v); },
              };
            }
            on() {}
            getContentSize() { return [1440, 900]; }
            isDestroyed() { return false; }
            isMaximized() { return false; }
            isFullScreen() { return false; }
            setFullScreen() {}
            setBackgroundColor() {}
            minimize() {} maximize() {} unmaximize() {} close() {} show() {} restore() {} focus() {} isMinimized() { return false; }
          }
          export const nativeImage = { createFromPath: () => ({ isEmpty: () => true }) };
          export const clipboard = { writeText() {} };
          export const Menu = { buildFromTemplate: () => ({ popup() {} }) };
          export const session = { fromPartition: () => ({}) };
        `,
        loader: "js",
      }));
    },
  };

  const outFile = join(dir, "wm.mjs");
  await esbuild.build({
    entryPoints: [join(pkgRoot, "src", "main", "window-manager.ts")],
    outfile: outFile,
    bundle: true,
    platform: "node",
    format: "esm",
    plugins: [stubPlugin],
    logLevel: "silent",
  });

  const { WindowManager } = await import(pathToFileURL(outFile).href);

  let overlay = "none";
  const makeState = () => ({
    version: "2.0.0", chromeVersion: "156", electronVersion: "45", theme: "dark", resolvedTheme: "dark",
    activeSpaceId: "default", activeTabId: "t1", activeOverlay: overlay, windowMaximized: false, fullscreen: false,
    canReopenClosedTab: false, spaces: [], tabs: [], downloads: [], bookmarks: [],
    findState: { active: false, text: "", activeMatchOrdinal: 0, matches: 0 },
  });

  let stateChangeCount = 0;
  const wm = new WindowManager({
    preloadPath: join(pkgRoot, "dist", "preload-ui.cjs"),
    appPath: pkgRoot,
    getInitialTheme: () => "dark",
    getState: makeState,
    onWindowClosed: () => {},
    onWindowStateChanged: () => { stateChangeCount += 1; },
  });
  const managed = wm.createWindow();
  const topBar = managed.topBarView.webContents;
  assert.equal(managed.overlayView, null, "overlayView must be lazily created only when opened");

  // Coalesce 10 sync mutations in 1 tick via queueMicrotask while overlay is hidden
  let dirty = false;
  const emitState = () => {
    if (dirty) return;
    dirty = true;
    queueMicrotask(() => { dirty = false; wm.broadcastState(makeState()); });
  };
  for (let i = 0; i < 10; i += 1) emitState();
  await new Promise((r) => queueMicrotask(() => queueMicrotask(r)));

  assert.equal(topBar.sent.filter((m) => m.ch === "cairn:state").length, 1);
  assert.equal(managed.overlayView, null);

  // Unchanged broadcastState must allocate 0 redundant IPC sends
  const sendsBeforeDup = topBar.sent.length;
  wm.broadcastState(makeState());
  wm.broadcastState(makeState());
  assert.equal(topBar.sent.length, sendsBeforeDup);

  // Verify focusOmnibox uses IPC channel instead of executeJavaScript
  wm.focusOmnibox();
  assert.equal(topBar.execCalls, 0);
  assert.equal(topBar.sent.some((m) => m.ch === "cairn:focusOmnibox"), true);

  // Verify bounds caching skips redundant setBounds calls
  const beforeBoundsCalls = managed.topBarView.boundsCalls.length;
  wm.layoutWindow(managed.windowId);
  wm.layoutWindow(managed.windowId);
  assert.equal(managed.topBarView.boundsCalls.length, beforeBoundsCalls);

  // 100-seed overlay transition + hidden-overlay IPC skip check
  const tabView = {
    webContents: { id: 99, focusCalls: 0, isDestroyed: () => false, focus() { this.focusCalls += 1; } },
    setBounds() {},
  };
  wm.mountTabView(managed.windowId, tabView);
  const kinds = ["none", "menu", "find", "bookmarks", "history", "downloads"];
  const rng = makeRng(42);
  let prev = "none";
  for (let i = 0; i < 100; i += 1) {
    const next = kinds[Math.floor(rng() * kinds.length)];
    const beforeOverlaySends = managed.overlayView ? managed.overlayView.webContents.sent.length : 0;
    const beforeTabFocus = tabView.webContents.focusCalls;
    overlay = next;
    wm.setOverlayState(next);
    wm.broadcastState(makeState());

    const afterOverlaySends = managed.overlayView ? managed.overlayView.webContents.sent.length : 0;
    const deltaSends = afterOverlaySends - beforeOverlaySends;
    if (prev === next) assert.equal(deltaSends, 0);
    else assert.equal(deltaSends, 1);

    if (prev !== "none" && next === "none") {
      assert.equal(tabView.webContents.focusCalls, beforeTabFocus + 1);
    }
    if (next === "find") {
      const lastOverlayRect = managed.overlayView.boundsCalls[managed.overlayView.boundsCalls.length - 1];
      assert.equal(lastOverlayRect.height, 96);
    }
    prev = next;
  }

  assert.equal(SHELL_TOPBAR_HEIGHT, 86);
  const preloadSrc = await readFile(join(pkgRoot, "src", "main", "preload-ui.ts"), "utf8");
  assert.match(preloadSrc, /onFocusOmnibox/);
});

test("AI Cockpit lazy WebContentsView, split bounds, z-order, hidden IPC skip, and CSP connect-src 'none'", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cairn-inv-cockpit-"));
  tempDirs.push(dir);
  const esbuild = await loadEsbuild();

  let contentSize = [1440, 900];
  const stubPlugin = {
    name: "stub-electron-cockpit",
    setup(build) {
      build.onResolve({ filter: /^electron$/ }, () => ({ path: "electron", namespace: "stub" }));
      build.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
        contents: `
          let nextId = 1;
          export class WebContentsView {
            constructor() {
              this.boundsCalls = [];
              this.bgColors = [];
              this.webContents = {
                id: nextId++,
                sent: [],
                loadedUrls: [],
                focusCalls: 0,
                destroyed: false,
                isDestroyed() { return this.destroyed; },
                on() {},
                loadURL(u) { this.loadedUrls.push(u); return Promise.resolve(); },
                send(ch, data) { this.sent.push({ ch, data }); },
                focus() { this.focusCalls += 1; },
              };
            }
            setBackgroundColor(c) { this.bgColors.push(c); }
            setBounds(r) { this.boundsCalls.push(r); }
          }
          export class BaseWindow {
            constructor() {
              this.id = 1;
              this.children = [];
              this.fullScreen = false;
              this.contentView = {
                addChildView: (v) => {
                  this.children = this.children.filter((x) => x !== v);
                  this.children.push(v);
                },
                removeChildView: (v) => { this.children = this.children.filter((x) => x !== v); },
              };
            }
            on() {}
            getContentSize() { return globalThis.__cairnTestContentSize(); }
            isDestroyed() { return false; }
            isMaximized() { return false; }
            isFullScreen() { return this.fullScreen; }
            setFullScreen(v) { this.fullScreen = v; }
            setBackgroundColor() {}
            show() {} focus() {} close() {}
          }
          export const nativeImage = { createFromPath: () => ({ isEmpty: () => true }) };
          export const clipboard = { writeText() {} };
          export const Menu = { buildFromTemplate: () => ({ popup() {} }) };
          export const session = { fromPartition: () => ({}) };
        `,
        loader: "js",
      }));
    },
  };

  globalThis.__cairnTestContentSize = () => contentSize;
  cleanupFns.push(() => { delete globalThis.__cairnTestContentSize; });

  const outFile = join(dir, "wm.mjs");
  await esbuild.build({
    entryPoints: [join(pkgRoot, "src", "main", "window-manager.ts")],
    outfile: outFile,
    bundle: true,
    platform: "node",
    format: "esm",
    plugins: [stubPlugin],
    logLevel: "silent",
  });

  const { COCKPIT_URL, WindowManager } = await import(pathToFileURL(outFile).href);
  const { INTERNAL_UI_HTML_ALLOWLIST, isInternalUiNavigationAllowed } = await import("../../dist/lib/security.mjs");

  let wmRef;
  let overlay = "none";
  const makeState = () => ({
    version: "2.0.0", chromeVersion: "156", electronVersion: "45", theme: "dark", resolvedTheme: "dark",
    activeSpaceId: "default", activeTabId: "t1", activeOverlay: overlay, windowMaximized: false, fullscreen: false,
    cockpitOpen: wmRef ? wmRef.isCockpitOpen() : false,
    canReopenClosedTab: false, spaces: [], tabs: [], downloads: [], bookmarks: [],
    findState: { active: false, text: "", activeMatchOrdinal: 0, matches: 0 },
  });

  let stateChangeCount = 0;
  const wm = new WindowManager({
    preloadPath: join(pkgRoot, "dist", "preload-ui.cjs"),
    appPath: pkgRoot,
    getInitialTheme: () => "dark",
    getState: makeState,
    onWindowClosed: () => {},
    onWindowStateChanged: () => { stateChangeCount += 1; },
  });
  wmRef = wm;

  const managed = wm.createWindow();
  assert.equal(managed.cockpitView, null, "cockpitView must be null at boot");
  assert.equal(managed.cockpitOpen, false);

  const tabView = {
    boundsCalls: [],
    webContents: { id: 900, focusCalls: 0, isDestroyed: () => false, focus() { this.focusCalls += 1; }, on() {} },
    setBounds(r) { this.boundsCalls.push(r); },
  };
  wm.mountTabView(managed.windowId, tabView);
  assert.equal(managed.cockpitView, null);

  // Open cockpit -> lazily creates cockpitView and splits 1440px width (1080 + 360)
  const stateChangesBeforeOpen = stateChangeCount;
  assert.equal(wm.toggleCockpit(managed.windowId), true);
  assert.equal(stateChangeCount, stateChangesBeforeOpen + 1, "toggleCockpit(open) must fire onWindowStateChanged");
  assert.ok(managed.cockpitView, "cockpitView created on first open");
  assert.equal(
    wm.getWindowIdForWebContents(managed.cockpitView.webContents),
    managed.windowId,
    "cockpitView.webContents must map back to its owning windowId",
  );
  assert.equal(managed.cockpitView.webContents.loadedUrls[0], COCKPIT_URL);
  assert.deepEqual(tabView.boundsCalls.at(-1), { x: 0, y: 86, width: 1080, height: 814 });
  assert.deepEqual(managed.cockpitView.boundsCalls.at(-1), { x: 1080, y: 86, width: 360, height: 814 });

  // Narrow window clamps cockpit width to 45% (720 * 0.45 = 324)
  contentSize = [720, 900];
  wm.layoutWindow(managed.windowId);
  assert.deepEqual(tabView.boundsCalls.at(-1), { x: 0, y: 86, width: 396, height: 814 });
  assert.deepEqual(managed.cockpitView.boundsCalls.at(-1), { x: 396, y: 86, width: 324, height: 814 });
  contentSize = [1440, 900];
  wm.layoutWindow(managed.windowId);

  // Overlay stays topmost above cockpitView & mountedTabView, and find height stays 96
  overlay = "find";
  wm.setOverlayState("find", undefined, managed.windowId);
  assert.equal(managed.win.children.at(-1), managed.overlayView);
  assert.equal(managed.overlayView.boundsCalls.at(-1).height, 96);

  // Re-mounting a tab keeps overlayView topmost above cockpitView
  wm.mountTabView(managed.windowId, tabView);
  assert.equal(managed.win.children.at(-1), managed.overlayView);
  overlay = "none";
  wm.setOverlayState("none", undefined, managed.windowId);

  // Fullscreen hides topbar and cockpit while tab fills 1440x900
  wm.toggleFullscreen(managed.windowId);
  assert.deepEqual(tabView.boundsCalls.at(-1), { x: 0, y: 0, width: 1440, height: 900 });
  assert.deepEqual(managed.cockpitView.boundsCalls.at(-1), { x: 0, y: 0, width: 0, height: 0 });
  wm.toggleFullscreen(managed.windowId);

  // Closing cockpit restores full tab width and focus to mountedTabView, and hidden cockpit skips redundant IPC
  const focusBeforeClose = tabView.webContents.focusCalls;
  const stateChangesBeforeClose = stateChangeCount;
  assert.equal(wm.toggleCockpit(managed.windowId), false);
  assert.equal(stateChangeCount, stateChangesBeforeClose + 1, "toggleCockpit(close) must fire onWindowStateChanged");
  assert.deepEqual(tabView.boundsCalls.at(-1), { x: 0, y: 86, width: 1440, height: 814 });
  assert.deepEqual(managed.cockpitView.boundsCalls.at(-1), { x: 0, y: 0, width: 0, height: 0 });
  assert.equal(tabView.webContents.focusCalls, focusBeforeClose + 1);

  wm.broadcastState(makeState()); // 1 transition broadcast (true -> false)
  const sentAfterClose = managed.cockpitView.webContents.sent.filter((m) => m.ch === "cairn:state").length;
  wm.broadcastState(makeState());
  wm.broadcastState(makeState());
  assert.equal(managed.cockpitView.webContents.sent.filter((m) => m.ch === "cairn:state").length, sentAfterClose);

  // Verify CSP connect-src 'none' and strict internal UI HTML allowlist
  const shellAppSrc = await readFile(join(pkgRoot, "src", "main", "shell-app.ts"), "utf8");
  const cspLine = shellAppSrc.split("\n").find((l) => l.includes("INTERNAL_UI_CSP"));
  assert.ok(cspLine && cspLine.includes("connect-src 'none'"), "INTERNAL_UI_CSP must enforce connect-src 'none'");
  assert.equal(INTERNAL_UI_HTML_ALLOWLIST.has("cockpit.html"), true);
  assert.equal(isInternalUiNavigationAllowed("cairn-ui://shell/cockpit.html"), true);
  assert.equal(isInternalUiNavigationAllowed("cairn-ui://shell/evil.html"), false);

  // Verify Ctrl+Shift+A toggles cockpit while Ctrl+A is NOT intercepted
  const tvOut = join(dir, "tab-views.mjs");
  await esbuild.build({
    entryPoints: [join(pkgRoot, "src", "main", "tab-views.ts")],
    outfile: tvOut,
    bundle: true,
    platform: "node",
    format: "esm",
    plugins: [stubPlugin],
    logLevel: "silent",
  });
  const { TabViewManager } = await import(pathToFileURL(tvOut).href);
  const tm = new TabViewManager({
    windowManager: wm,
    persistence: {
      getBookmarks: () => [], isBookmarked: () => false, canReopenClosedTab: () => false,
      appendHistory: async () => false, saveSession: async () => {},
    },
    downloads: { list: () => [] },
    getHomeUrl: () => "about:blank",
    getUserAgent: () => "Mozilla/5.0",
    emitState: () => {},
    emitEvent: () => {},
    sessionPersistenceEnabled: false,
  });

  let ctrlAPrevented = false;
  tm.handleKeyboardShortcut(
    { type: "keyDown", key: "a", control: true, shift: false, alt: false, meta: false },
    { preventDefault: () => { ctrlAPrevented = true; } },
    managed.topBarView.webContents,
  );
  assert.equal(ctrlAPrevented, false, "Ctrl+A (Select All) must not be intercepted");
  assert.equal(wm.isCockpitOpen(managed.windowId), false);

  let ctrlShiftAPrevented = false;
  tm.handleKeyboardShortcut(
    { type: "keyDown", key: "A", control: true, shift: true, alt: false, meta: false },
    { preventDefault: () => { ctrlShiftAPrevented = true; } },
    managed.topBarView.webContents,
  );
  assert.equal(ctrlShiftAPrevented, true, "Ctrl+Shift+A must toggle AI Cockpit");
  assert.equal(wm.isCockpitOpen(managed.windowId), true);

  let repeatPrevented = false;
  tm.handleKeyboardShortcut(
    { type: "keyDown", key: "A", control: true, shift: true, alt: false, meta: false, isAutoRepeat: true },
    { preventDefault: () => { repeatPrevented = true; } },
    managed.topBarView.webContents,
  );
  assert.equal(repeatPrevented, true, "Ctrl+Shift+A auto-repeat must still preventDefault");
  assert.equal(wm.isCockpitOpen(managed.windowId), true, "Ctrl+Shift+A auto-repeat must not oscillate cockpit state");
});

test("shell-app cairn:cockpitQuery isolates tabs per window and aborts in-flight requests on window close/quit", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cairn-inv-cockpit-ipc-"));
  tempDirs.push(dir);
  const esbuild = await loadEsbuild();
  const outFile = join(dir, "shell-app-cockpit.mjs");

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
          quit() { this.emit("before-quit", { preventDefault() {} }); },
          exit() {},
        });
        globalThis.__cockpitIpcLog.app = app;
        export const ipcMain = {
          handle(ch, fn) { globalThis.__cockpitIpcLog.handlers.set(ch, fn); },
        };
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
          constructor(opts) { globalThis.__cockpitIpcLog.wmOpts = opts; }
          getActiveWindowId() { return 1; }
          ensureActiveWindow() { return { windowId: 1 }; }
          getWindow(id) { return globalThis.__cockpitIpcLog.closedWindows.has(id) ? undefined : { windowId: id }; }
          isWindowMaximized() { return false; }
          isWindowFullscreen() { return false; }
          isCockpitOpen() { return true; }
          getWindowIdForWebContents(wc) { return wc?.closed ? undefined : wc?.windowId; }
          broadcastState() {}
        }
      `,
    ),
    writeFile(
      tvStub,
      `
        export class TabViewManager {
          getActiveSpaceId() { return "default"; }
          getActiveTabId(winId) { return winId === 2 ? "t-win2" : "t-win1"; }
          getActiveOverlay() { return "none"; }
          getOverlayAnchor() { return undefined; }
          getActiveTab(winId) {
            return winId === 2
              ? { tabId: "t-win2", windowId: 2, title: "Window B Secret", url: "https://win-b.example/private" }
              : { tabId: "t-win1", windowId: 1, title: "Window A Docs", url: "https://win-a.example/docs" };
          }
          getSpacesSummary() { return [{ spaceId: "default", name: "Default", isolation: "shared", status: "idle", tabCount: 2 }]; }
          getTabsSummary() {
            return [
              { tabId: "t-win1", windowId: 1, spaceId: "default", title: "Window A Docs", url: "https://win-a.example/docs", active: true },
              { tabId: "t-win2", windowId: 2, spaceId: "default", title: "Window B Secret", url: "https://win-b.example/private", active: true },
            ];
          }
          getFindState() { return { active: false, text: "", activeMatchOrdinal: 0, matches: 0 }; }
          newTabFromUi() { return { tabId: "t-win1", windowId: 1 }; }
          restoreSession() { return false; }
          handleWindowClosed() {}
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
        name: "stub-shell-app-cockpit-ipc",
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

  const runnerPath = join(dir, "run-cockpit-isolation.mjs");
  await writeFile(
    runnerPath,
    `
      import assert from "node:assert/strict";
      let resolveHandlersReady;
      const handlersReady = new Promise((r) => { resolveHandlersReady = r; });
      const handlers = new Map();
      const origSet = handlers.set.bind(handlers);
      handlers.set = (k, v) => {
        const res = origSet(k, v);
        if (k === "cairn:cockpitQuery") resolveHandlersReady();
        return res;
      };
      globalThis.__cockpitIpcLog = { handlers, wmOpts: null, closedWindows: new Set() };
      const fetchCalls = [];
      let fetchWaiter = null;
      const waitForFetchCount = (targetCount) => {
        if (fetchCalls.length >= targetCount) return Promise.resolve();
        return new Promise((resolve) => {
          fetchWaiter = () => {
            if (fetchCalls.length >= targetCount) {
              fetchWaiter = null;
              resolve();
            }
          };
        });
      };
      globalThis.fetch = async (_url, init) => {
        fetchCalls.push({ body: JSON.parse(String(init.body)), signal: init.signal });
        fetchWaiter?.();
        return await new Promise((_resolve, reject) => {
          init.signal.addEventListener("abort", () => reject(init.signal.reason ?? new DOMException("Aborted", "AbortError")), { once: true });
        });
      };

      await import(${JSON.stringify(pathToFileURL(outFile).href)});
      await handlersReady;

      const cockpitQuery = globalThis.__cockpitIpcLog.handlers.get("cairn:cockpitQuery");
      assert.equal(typeof cockpitQuery, "function");

      const frame1 = { url: "cairn-ui://shell/cockpit.html" };
      const resTabsWin1 = await cockpitQuery(
        { senderFrame: frame1, sender: { windowId: 1, mainFrame: frame1 } },
        { prompt: "/tabs" },
      );
      assert.equal(resTabsWin1.ok, true);
      assert.match(resTabsWin1.reply, /Window tabs \\(1\\):/);
      assert.match(resTabsWin1.reply, /Window A Docs/);
      assert.equal(resTabsWin1.reply.includes("Window B Secret"), false, "Window B tabs must be excluded from Window A");
      assert.equal(resTabsWin1.reply.includes("win-b.example"), false);

      // Verify window-scoped in-flight abort on window close
      process.env.CAIRN_COCKPIT_ENDPOINT = "http://127.0.0.1:11434/api/chat";
      const pendingWin1 = cockpitQuery(
        { senderFrame: frame1, sender: { windowId: 1, mainFrame: frame1 } },
        { prompt: "summarize win1" },
      );
      await waitForFetchCount(1);
      assert.equal(fetchCalls.length, 1);
      assert.equal(fetchCalls[0].body.context.tabCount, 1);
      assert.equal(fetchCalls[0].body.context.origin, "https://win-a.example");
      globalThis.__cockpitIpcLog.closedWindows.add(1);
      globalThis.__cockpitIpcLog.wmOpts.onWindowClosed(1);
      const abortedRes = await pendingWin1;
      assert.equal(abortedRes.ok, false);
      assert.equal(abortedRes.error, "ABORTED");
      assert.equal(fetchCalls[0].signal.aborted, true);

      // Stale/closed sender must fail closed with ABORTED and leak zero cross-window tabs
      const staleSlashRes = await cockpitQuery(
        { senderFrame: frame1, sender: { windowId: 1, closed: true, isDestroyed: () => true, mainFrame: frame1 } },
        { prompt: "/tabs" },
      );
      assert.equal(staleSlashRes.ok, false);
      assert.equal(staleSlashRes.error, "ABORTED");
      assert.equal(staleSlashRes.reply.includes("Window B Secret"), false);
      assert.equal(staleSlashRes.reply.includes("win-b.example"), false);
      assert.equal(staleSlashRes.reply.includes("Window A Docs"), false);

      const staleLlmRes = await cockpitQuery(
        { senderFrame: frame1, sender: { windowId: 1, mainFrame: frame1 } },
        { prompt: "leak tabs?" },
      );
      assert.equal(staleLlmRes.ok, false);
      assert.equal(staleLlmRes.error, "ABORTED");
      assert.equal(fetchCalls.length, 1, "stale sender must not issue network fetch");

      // Verify before-quit aborts remaining in-flight cockpit requests across windows
      const frame2 = { url: "cairn-ui://shell/cockpit.html" };
      const pendingWin2 = cockpitQuery(
        { senderFrame: frame2, sender: { windowId: 2, mainFrame: frame2 } },
        { prompt: "summarize win2" },
      );
      await waitForFetchCount(2);
      assert.equal(fetchCalls.length, 2);
      assert.equal(fetchCalls[1].body.context.origin, "https://win-b.example");
      globalThis.__cockpitIpcLog.app?.quit?.();
      const quitAbortedRes = await pendingWin2;
      assert.equal(quitAbortedRes.ok, false);
      assert.equal(quitAbortedRes.error, "ABORTED");
      assert.equal(fetchCalls[1].signal.aborted, true);
    `,
  );

  await execFileAsync(process.execPath, [runnerPath], {
    env: { ...process.env, CAIRN_SHELL_SOCK: "", CAIRN_BOOT_URL: "", CAIRN_COCKPIT_ENDPOINT: "" },
  });
});
