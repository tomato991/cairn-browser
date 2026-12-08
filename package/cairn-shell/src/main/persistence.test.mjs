import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import {
  CLOSED_TAB_MAX_ENTRIES,
  HISTORY_MAX_ENTRIES,
  ShellPersistence,
  readStoredThemeChoice,
  shouldRecordHistory,
  writeStoredThemeChoice,
} from "../../dist/lib/persistence.mjs";

const tempDirs = [];

async function makeTempStateDir() {
  const dir = await mkdtemp(join(tmpdir(), "cairn-shell-persist-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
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
