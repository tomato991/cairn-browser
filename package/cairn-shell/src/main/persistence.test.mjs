import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  CLOSED_TAB_MAX_ENTRIES,
  DEFAULT_PERSISTED_STATE,
  HISTORY_MAX_ENTRIES,
  ShellPersistence,
  atomicWriteFile,
  readStoredThemeChoice,
  resolveStateDir,
  sanitizePersistedState,
  sanitizeSessionSnapshot,
  shouldRecordHistory,
  writeStoredThemeChoice,
} from "../../dist/lib/persistence.mjs";

const testDir = dirname(fileURLToPath(import.meta.url));
const pkgRoot = dirname(dirname(testDir));

const tempDirs = [];

async function makeTempStateDir() {
  const dir = await mkdtemp(join(tmpdir(), "cairn-shell-persist-"));
  tempDirs.push(dir);
  return dir;
}

async function loadEsbuild() {
  const candidates = [
    resolve(pkgRoot, "..", "cairn", "node_modules", "esbuild", "lib", "main.js"),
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
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

test("resolveStateDir honors CAIRN_STATE_DIR, XDG_CACHE_HOME, and defaults to ~/.cache/cairn/linux", () => {
  assert.equal(
    resolveStateDir({ CAIRN_STATE_DIR: "/tmp/custom-cairn-state" }),
    resolve("/tmp/custom-cairn-state"),
  );
  assert.equal(
    resolveStateDir({ XDG_CACHE_HOME: "/tmp/xdg-cache" }),
    resolve("/tmp/xdg-cache", "cairn", "linux"),
  );
  assert.match(resolveStateDir({}), /[/\\]\.cache[/\\]cairn[/\\]linux$/);
});

test("bookmarks add, toggle, remove, and persist atomically with 0600 mode", async () => {
  const stateDir = await makeTempStateDir();
  const store = new ShellPersistence(stateDir);

  const added = await store.toggleBookmark("https://example.com/docs", "Example Docs");
  assert.equal(added.bookmarked, true);
  assert.equal(added.bookmarks.length, 1);
  assert.equal(store.isBookmarked("https://example.com/docs"), true);

  const fileStat = await stat(store.bookmarksPath);
  assert.equal(fileStat.mode & 0o777, 0o600);

  const reloaded = new ShellPersistence(stateDir);
  assert.equal(reloaded.isBookmarked("https://example.com/docs"), true);
  assert.equal(reloaded.getBookmarks()[0].title, "Example Docs");

  const toggledOff = await reloaded.toggleBookmark("https://example.com/docs", "Example Docs");
  assert.equal(toggledOff.bookmarked, false);
  assert.equal(toggledOff.bookmarks.length, 0);

  await reloaded.toggleBookmark("https://news.ycombinator.com", "HN");
  const afterRemove = await reloaded.removeBookmark("https://news.ycombinator.com");
  assert.equal(afterRemove.length, 0);
});

test("history filters internal schemes, supports query, enforces 2000 cap, and clears", async () => {
  const stateDir = await makeTempStateDir();
  const store = new ShellPersistence(stateDir);

  assert.equal(shouldRecordHistory("about:blank"), false);
  assert.equal(shouldRecordHistory("about:blank#__cairn_corr=123"), false);
  assert.equal(shouldRecordHistory("cairn-ui://shell/topbar.html"), false);
  assert.equal(shouldRecordHistory("devtools://devtools/bundled/inspector.html"), false);
  assert.equal(shouldRecordHistory("https://example.org"), true);

  assert.equal(await store.appendHistory("about:blank", "Blank"), false);
  assert.equal(await store.appendHistory("cairn-ui://shell/topbar.html", "Topbar"), false);
  assert.equal(await store.appendHistory("https://alpha.example", "Alpha Site"), true);
  assert.equal(await store.appendHistory("https://beta.example", "Beta Docs"), true);

  const histStat = await stat(store.historyPath);
  assert.equal(histStat.mode & 0o777, 0o600);

  assert.equal(store.getHistory().length, 2);
  assert.equal(store.getHistory()[0].url, "https://beta.example");
  assert.equal(store.getHistory("alpha").length, 1);
  assert.equal(store.getHistory("docs").length, 1);

  const seedLines = [];
  for (let i = 0; i < HISTORY_MAX_ENTRIES + 50; i += 1) {
    seedLines.push(
      JSON.stringify({
        url: `https://site-${i}.example`,
        title: `Site ${i}`,
        visitedAt: 1700000000000 + i,
      }),
    );
  }
  await writeFile(store.historyPath, `${seedLines.join("\n")}\n`, { mode: 0o600 });

  const cappedStore = new ShellPersistence(stateDir);
  assert.equal(cappedStore.getHistory(undefined, HISTORY_MAX_ENTRIES + 100).length, HISTORY_MAX_ENTRIES);
  assert.equal(cappedStore.getHistory(undefined, 1)[0].url, `https://site-${HISTORY_MAX_ENTRIES + 49}.example`);

  await cappedStore.clearHistory();
  assert.equal(cappedStore.getHistory().length, 0);
  const emptyRaw = await readFile(cappedStore.historyPath, "utf8");
  assert.equal(emptyRaw, "");
});

test("closed-tab stack preserves LIFO order and caps at 30 entries", async () => {
  const stateDir = await makeTempStateDir();
  const store = new ShellPersistence(stateDir);

  assert.equal(store.canReopenClosedTab(), false);
  store.pushClosedTab({
    url: "about:blank",
    title: "Blank",
    spaceId: "default",
    isolation: "shared",
    closedAt: 1,
  });
  assert.equal(store.canReopenClosedTab(), false);

  for (let i = 0; i < CLOSED_TAB_MAX_ENTRIES + 5; i += 1) {
    store.pushClosedTab({
      url: `https://tab-${i}.example`,
      title: `Tab ${i}`,
      spaceId: "default",
      isolation: "shared",
      closedAt: i,
    });
  }

  let popped = 0;
  let firstPopped;
  while (store.canReopenClosedTab()) {
    const item = store.popClosedTab();
    if (!firstPopped) firstPopped = item;
    popped += 1;
  }
  assert.equal(popped, CLOSED_TAB_MAX_ENTRIES);
  assert.equal(firstPopped?.url, `https://tab-${CLOSED_TAB_MAX_ENTRIES + 4}.example`);
});

test("theme preference file writes and reads atomically with 0600 mode", async () => {
  const stateDir = await makeTempStateDir();
  assert.equal(readStoredThemeChoice(stateDir), "system");
  await writeStoredThemeChoice(stateDir, "aurora");
  assert.equal(readStoredThemeChoice(stateDir), "aurora");
  const mode = (await stat(join(stateDir, "theme.json"))).mode & 0o777;
  assert.equal(mode, 0o600);
});

test("session persistence enforces 0600 mode and double-gated ephemeral/internal URL allowlist", async () => {
  const stateDir = await makeTempStateDir();
  const store = new ShellPersistence(stateDir);

  await store.saveSession({
    version: 1,
    savedAt: 1700000000000,
    activeWindowIndex: 1,
    windows: [
      {
        bounds: { x: 10, y: 20, width: 1200, height: 800 },
        maximized: false,
        activeSpaceId: "ephemeral-only",
        activeTabIndex: 0,
        tabs: [
          {
            url: "https://secret.example",
            title: "Secret",
            spaceId: "ephemeral-only",
            spaceName: "Isolated 1",
            isolation: "ephemeral",
          },
          {
            url: "about:blank",
            title: "Blank",
            spaceId: "default",
            spaceName: "Default",
            isolation: "shared",
          },
        ],
      },
      {
        bounds: { x: 100, y: 120, width: 1280, height: 860 },
        maximized: true,
        activeSpaceId: "work",
        activeTabIndex: 2,
        tabs: [
          {
            url: "cairn-ui://shell/topbar.html",
            title: "Topbar",
            spaceId: "default",
            spaceName: "Default",
            isolation: "shared",
          },
          {
            url: "about:blank#__cairn_corr=abc",
            title: "Corr",
            spaceId: "default",
            spaceName: "Default",
            isolation: "shared",
          },
          {
            url: "https://docs.example.com/guide",
            title: "Docs Guide",
            spaceId: "work",
            spaceName: "Work",
            isolation: "profile",
            profileId: "work-1",
            zoomFactor: 1.25,
          },
          {
            url: "https://ephemeral-tab.example",
            title: "Ephemeral",
            spaceId: "iso",
            spaceName: "Iso",
            isolation: "ephemeral",
          },
          {
            url: "https://news.example.com",
            title: "News",
            spaceId: "default",
            spaceName: "Default",
            isolation: "shared",
          },
        ],
      },
    ],
  });

  const sessionStat = await stat(store.sessionPath);
  assert.equal(sessionStat.mode & 0o777, 0o600);

  const rawText = await readFile(store.sessionPath, "utf8");
  assert.equal(rawText.includes("ephemeral"), false);
  assert.equal(rawText.includes("about:blank"), false);
  assert.equal(rawText.includes("cairn-ui://"), false);
  assert.equal(rawText.includes("secret.example"), false);

  const parsedRaw = JSON.parse(rawText);
  assert.equal(parsedRaw.windows.length, 1);
  assert.equal(parsedRaw.activeWindowIndex, 0);
  assert.equal(parsedRaw.windows[0].activeTabIndex, 0);
  assert.deepEqual(
    parsedRaw.windows[0].tabs.map((t) => t.url),
    ["https://docs.example.com/guide", "https://news.example.com"],
  );

  // Read gate: manually injected ephemeral/internal records on disk are still stripped on load.
  await writeFile(
    store.sessionPath,
    JSON.stringify({
      version: 1,
      savedAt: 1700000000001,
      activeWindowIndex: 0,
      windows: [
        {
          maximized: false,
          activeSpaceId: "iso",
          activeTabIndex: 1,
          tabs: [
            { url: "https://injected-eph.example", title: "Eph", spaceId: "iso", spaceName: "Iso", isolation: "ephemeral" },
            { url: "javascript:alert(1)", title: "JS", spaceId: "default", spaceName: "Default", isolation: "shared" },
            { url: "cairn-ui://shell/overlay.html", title: "UI", spaceId: "default", spaceName: "Default", isolation: "shared" },
            { url: "https://safe.example/page", title: "Safe", spaceId: "default", spaceName: "Default", isolation: "shared" },
          ],
        },
      ],
    }),
    { mode: 0o600 },
  );

  const reloaded = store.loadSessionSync();
  assert.ok(reloaded);
  assert.equal(reloaded.windows.length, 1);
  assert.equal(reloaded.windows[0].tabs.length, 1);
  assert.equal(reloaded.windows[0].tabs[0].url, "https://safe.example/page");
  assert.equal(reloaded.windows[0].activeSpaceId, "default");

  // Corrupt JSON returns null gracefully.
  await writeFile(store.sessionPath, "{truncated-json", { mode: 0o600 });
  assert.equal(store.loadSessionSync(), null);
});

test("sanitizeSessionSnapshot enforces tabs[activeTabIndex].spaceId === activeSpaceId with same-space fallback", () => {
  const strippedActiveWithSameSpaceFallback = sanitizeSessionSnapshot({
    version: 1,
    savedAt: 1700000000010,
    activeWindowIndex: 0,
    windows: [
      {
        maximized: false,
        activeSpaceId: "work",
        activeTabIndex: 1,
        tabs: [
          { url: "https://work-surviving.example", title: "Work", spaceId: "work", spaceName: "Work", isolation: "profile", profileId: "p1" },
          { url: "javascript:alert(1)", title: "Bad", spaceId: "work", spaceName: "Work", isolation: "shared" },
          { url: "https://default.example", title: "Default", spaceId: "default", spaceName: "Default", isolation: "shared" },
        ],
      },
    ],
  });
  assert.ok(strippedActiveWithSameSpaceFallback);
  const win0 = strippedActiveWithSameSpaceFallback.windows[0];
  assert.equal(win0.activeTabIndex, 0);
  assert.equal(win0.activeSpaceId, "work");
  assert.equal(win0.tabs[win0.activeTabIndex].spaceId, win0.activeSpaceId);

  const mismatchedSpaceAlignedToActiveTab = sanitizeSessionSnapshot({
    version: 1,
    savedAt: 1700000000011,
    activeWindowIndex: 0,
    windows: [
      {
        maximized: false,
        activeSpaceId: "work",
        activeTabIndex: 0,
        tabs: [
          { url: "https://default.example", title: "Default", spaceId: "default", spaceName: "Default", isolation: "shared" },
          { url: "https://work.example", title: "Work", spaceId: "work", spaceName: "Work", isolation: "shared" },
        ],
      },
    ],
  });
  assert.ok(mismatchedSpaceAlignedToActiveTab);
  const winAligned = mismatchedSpaceAlignedToActiveTab.windows[0];
  assert.equal(winAligned.activeTabIndex, 0);
  assert.equal(winAligned.activeSpaceId, "default");
  assert.equal(winAligned.tabs[winAligned.activeTabIndex].spaceId, winAligned.activeSpaceId);
});

test("atomicWriteFile removes temp files on rename error and saveSession drains newer queued snapshot after transient error", async () => {
  const dir = await makeTempStateDir();
  const targetDir = join(dir, "occupied-dir");
  await mkdir(join(targetDir, "nested"), { recursive: true });
  await assert.rejects(() => atomicWriteFile(targetDir, "data\n", 0o600));
  const leftovers = (await readdir(dir)).filter((name) => name.endsWith(".tmp"));
  assert.deepEqual(leftovers, []);

  // Deterministic transient-error drain test: stub node:fs/promises rename so call #1 fails after a newer snapshot is queued.
  const esbuild = await loadEsbuild();
  const outFile = join(dir, "persistence-stubbed.mjs");
  await esbuild.build({
    entryPoints: [join(pkgRoot, "src", "main", "persistence.ts")],
    outfile: outFile,
    bundle: true,
    platform: "node",
    format: "esm",
    plugins: [
      {
        name: "stub-fs-promises",
        setup(build) {
          build.onResolve({ filter: /^node:fs\/promises$/ }, (args) =>
            args.namespace === "file" ? { path: "stub-fsp", namespace: "stub" } : undefined,
          );
          build.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
            contents: `
              import * as real from "node:fs/promises";
              export const { appendFile, mkdir, open, unlink } = real;
              export async function rename(src, dst) {
                if (typeof globalThis.__onRename === "function") {
                  await globalThis.__onRename(src, dst, real.rename);
                  return;
                }
                return real.rename(src, dst);
              }
            `,
            loader: "js",
          }));
        },
      },
    ],
    logLevel: "silent",
  });

  const { ShellPersistence: StubbedPersistence } = await import(pathToFileURL(outFile).href);
  const stateDir2 = await makeTempStateDir();
  const store2 = new StubbedPersistence(stateDir2);
  const makeSnap = (url) => ({
    version: 1,
    savedAt: 1700000000020,
    activeWindowIndex: 0,
    windows: [
      {
        maximized: false,
        activeSpaceId: "default",
        activeTabIndex: 0,
        tabs: [{ url, title: url, spaceId: "default", spaceName: "Default", isolation: "shared" }],
      },
    ],
  });

  let renameAttempts = 0;
  globalThis.__onRename = async (src, dst, realRename) => {
    renameAttempts += 1;
    if (renameAttempts === 1) {
      // Queue newer snapshot while snapshot #1 is in-flight, then fail snapshot #1.
      void store2.saveSession(makeSnap("https://newer-recovered.example"));
      throw Object.assign(new Error("transient EIO"), { code: "EIO" });
    }
    return realRename(src, dst);
  };
  try {
    await store2.saveSession(makeSnap("https://stale-failed.example"));
  } finally {
    delete globalThis.__onRename;
  }

  assert.equal(renameAttempts, 2);
  const persisted = store2.loadSessionSync();
  assert.ok(persisted);
  assert.equal(persisted.windows[0].tabs[0].url, "https://newer-recovered.example");
  const shellLeftovers = (await readdir(store2.shellDir)).filter((name) => name.endsWith(".tmp"));
  assert.deepEqual(shellLeftovers, []);

  // If the final queued write fails, saveSession still rejects.
  globalThis.__onRename = async () => {
    throw Object.assign(new Error("persistent EIO"), { code: "EIO" });
  };
  try {
    await assert.rejects(() => store2.saveSession(makeSnap("https://final-fail.example")), /persistent EIO/);
  } finally {
    delete globalThis.__onRename;
  }
});

test("PersistedState trustedGoogleAutoRoute defaults to true, persists explicit opt-out atomically with 0600, and fails safe to true", async () => {
  assert.deepEqual(DEFAULT_PERSISTED_STATE, { trustedGoogleAutoRoute: true });
  assert.deepEqual(sanitizePersistedState(null), { trustedGoogleAutoRoute: true });
  assert.deepEqual(sanitizePersistedState({}), { trustedGoogleAutoRoute: true });
  assert.deepEqual(sanitizePersistedState({ trustedGoogleAutoRoute: "yes" }), { trustedGoogleAutoRoute: true });
  assert.deepEqual(sanitizePersistedState({ trustedGoogleAutoRoute: false }), { trustedGoogleAutoRoute: false });
  assert.deepEqual(sanitizePersistedState({ trustedGoogleAutoRoute: true }), { trustedGoogleAutoRoute: true });

  const stateDir = await makeTempStateDir();
  const store = new ShellPersistence(stateDir);
  assert.equal(store.getTrustedGoogleAutoRoute(), true);
  assert.deepEqual(store.getState(), { trustedGoogleAutoRoute: true });

  assert.equal(await store.setTrustedGoogleAutoRoute(false), false);
  assert.equal(store.getTrustedGoogleAutoRoute(), false);
  const prefStat = await stat(store.preferencesPath);
  assert.equal(prefStat.mode & 0o777, 0o600);

  const reloaded = new ShellPersistence(stateDir);
  assert.equal(reloaded.getTrustedGoogleAutoRoute(), false);

  assert.equal(await reloaded.setTrustedGoogleAutoRoute(true), true);
  assert.equal(new ShellPersistence(stateDir).getTrustedGoogleAutoRoute(), true);

  // Corrupt JSON fails safe to default true
  await writeFile(reloaded.preferencesPath, "{broken-json", "utf8");
  const corruptStore = new ShellPersistence(stateDir);
  assert.equal(corruptStore.getTrustedGoogleAutoRoute(), true);
});

test("setTrustedGoogleAutoRoute drains newer queued write after transient rename error", async () => {
  const dir = await makeTempStateDir();
  const esbuild = await loadEsbuild();
  const outFile = join(dir, "persistence-pref-stubbed.mjs");
  await esbuild.build({
    entryPoints: [join(pkgRoot, "src", "main", "persistence.ts")],
    outfile: outFile,
    bundle: true,
    platform: "node",
    format: "esm",
    plugins: [
      {
        name: "stub-fs-promises-pref",
        setup(build) {
          build.onResolve({ filter: /^node:fs\/promises$/ }, (args) =>
            args.namespace === "file" ? { path: "stub-fsp-pref", namespace: "stub" } : undefined,
          );
          build.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
            contents: `
              import * as real from "node:fs/promises";
              export const { appendFile, mkdir, open, unlink } = real;
              export async function rename(src, dst) {
                if (typeof globalThis.__onPrefRename === "function") {
                  await globalThis.__onPrefRename(src, dst, real.rename);
                  return;
                }
                return real.rename(src, dst);
              }
            `,
            loader: "js",
          }));
        },
      },
    ],
    logLevel: "silent",
  });

  const { ShellPersistence: StubbedPersistence } = await import(pathToFileURL(outFile).href);
  const stateDir2 = await makeTempStateDir();
  const store2 = new StubbedPersistence(stateDir2);

  let renameAttempts = 0;
  globalThis.__onPrefRename = async (src, dst, realRename) => {
    renameAttempts += 1;
    if (renameAttempts === 1) {
      // Queue second preference update while write #1 is in-flight, then fail write #1.
      void store2.setTrustedGoogleAutoRoute(false);
      throw Object.assign(new Error("transient EIO"), { code: "EIO" });
    }
    return realRename(src, dst);
  };
  let resolvedVal;
  try {
    resolvedVal = await store2.setTrustedGoogleAutoRoute(true);
  } finally {
    delete globalThis.__onPrefRename;
  }

  assert.equal(resolvedVal, false);
  assert.equal(renameAttempts, 2);
  assert.equal(store2.getTrustedGoogleAutoRoute(), false);
  const reloaded = new StubbedPersistence(stateDir2);
  assert.equal(reloaded.getTrustedGoogleAutoRoute(), false);

  // If the final queued write fails, setTrustedGoogleAutoRoute still rejects and resets flush state.
  globalThis.__onPrefRename = async () => {
    throw Object.assign(new Error("persistent EIO"), { code: "EIO" });
  };
  try {
    await assert.rejects(() => store2.setTrustedGoogleAutoRoute(true), /persistent EIO/);
  } finally {
    delete globalThis.__onPrefRename;
  }

  // Subsequent write recovers cleanly because preferencesDirty/preferencesFlush were reset.
  await store2.setTrustedGoogleAutoRoute(true);
  assert.equal(new StubbedPersistence(stateDir2).getTrustedGoogleAutoRoute(), true);
});
