import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, stat, truncate } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ControlRpcError, ControlServer } from "../../dist/lib/control-server.mjs";
import { HISTORY_MAX_ENTRIES, ShellPersistence } from "../../dist/lib/persistence.mjs";
import { SHELL_TOPBAR_HEIGHT } from "../../dist/lib/types.mjs";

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

async function loadEsbuild() {
  for (const p of [
    resolve(pkgRoot, "..", "cairn", "node_modules", "esbuild", "lib", "main.js"),
    resolve(pkgRoot, "node_modules", "esbuild", "lib", "main.js"),
  ]) {
    if (existsSync(p)) return await import(pathToFileURL(p).href);
  }
  return await import("esbuild");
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
    version: "1.8.0", chromeVersion: "156", electronVersion: "45", theme: "dark", resolvedTheme: "dark",
    activeSpaceId: "default", activeTabId: "t1", activeOverlay: overlay, windowMaximized: false, fullscreen: false,
    canReopenClosedTab: false, spaces: [], tabs: [], downloads: [], bookmarks: [],
    findState: { active: false, text: "", activeMatchOrdinal: 0, matches: 0 },
  });

  const wm = new WindowManager({
    preloadPath: join(pkgRoot, "dist", "preload-ui.cjs"),
    appPath: pkgRoot,
    getInitialTheme: () => "dark",
    getState: makeState,
    onWindowClosed: () => {},
    onWindowStateChanged: () => {},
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
  await new Promise((r) => queueMicrotask(() => setTimeout(r, 10)));

  assert.equal(topBar.sent.filter((m) => m.ch === "cairn:state").length, 1);
  assert.equal(managed.overlayView, null);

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
    if (prev === "none" && next === "none") assert.equal(deltaSends, 0);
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
