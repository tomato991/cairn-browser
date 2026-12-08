import assert from "node:assert/strict";
import {
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { test } from "node:test";
import {
  RESOLVED_THEMES,
  THEME_CATALOG,
  THEME_MODES,
  clearSystemThemeCache,
  detectSystemTheme,
  environmentTheme,
  isResolvedTheme,
  isThemeMode,
  parseColorScheme,
  preferredThemeMode,
  readThemePreference,
  resolveTheme,
  themeFromGtkTheme,
  themeRestartNeeded,
  themeDirectoryFor,
  themeModeFromUrl,
  themeUrlWithResolved,
  themePreferencePath,
  themeStateDirectory,
  themeSwitchEnabled,
  writeThemePreference,
} from "../../dist/src/linux/theme.js";
import { stateRoot } from "../../dist/src/linux/client.js";
import {
  themeArguments,
  themeAssetDirectories,
  themeDirectory,
} from "../../dist/src/linux/assets.js";

const pkgRoot = dirname(dirname(dirname(fileURLToPath(import.meta.url))));

const envFor = (directory, extra = {}) => ({
  EGO_LINUX_STATE_DIR: directory,
  ...extra,
});

async function withState(run) {
  const directory = await mkdtemp(join(tmpdir(), "cairn-theme-"));
  try {
    return await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("theme modes, catalog, and color-scheme parsing", () => {
  assert.deepEqual(RESOLVED_THEMES, [
    "dark",
    "light",
    "aurora",
    "amber",
    "crimson",
    "paper",
  ]);
  assert.deepEqual(THEME_MODES, [
    "system",
    "dark",
    "light",
    "aurora",
    "amber",
    "crimson",
    "paper",
  ]);
  assert.equal(THEME_CATALOG.length, 6);
  for (const mode of THEME_MODES) assert.equal(isThemeMode(mode), true);
  for (const theme of RESOLVED_THEMES) {
    assert.equal(isResolvedTheme(theme), true);
    assert.equal(resolveTheme(theme), theme);
  }
  assert.equal(isResolvedTheme("system"), false);
  assert.equal(isThemeMode("auto"), false);
  assert.equal(isThemeMode("sepia"), false);
  assert.equal(parseColorScheme("'prefer-dark'\n"), "dark");
  assert.equal(parseColorScheme("'prefer-light'"), "light");
  assert.equal(parseColorScheme("'default'"), undefined);
  assert.equal(parseColorScheme("garbage"), undefined);
  assert.equal(themeFromGtkTheme("'Yaru'"), "light");
  assert.equal(themeFromGtkTheme("'Yaru-dark'"), "dark");
  assert.equal(themeFromGtkTheme("Adwaita-dark\n"), "dark");
  assert.equal(themeFromGtkTheme(""), undefined);
  assert.equal(themeFromGtkTheme(undefined), undefined);
});

test("the preference defaults to system and is stored atomically", async () => {
  await withState(async (directory) => {
    const env = envFor(directory);
    assert.equal(readThemePreference(env), "system");
    assert.equal(themePreferencePath(env), join(directory, "theme.json"));

    await writeThemePreference("light", env);
    assert.equal(readThemePreference(env), "light");
    const file = await stat(themePreferencePath(env));
    assert.equal(file.mode & 0o777, 0o600);
    assert.deepEqual(await readdir(directory), ["theme.json"]);

    await writeThemePreference("dark", env);
    assert.equal(readThemePreference(env), "dark");
    assert.deepEqual(
      JSON.parse(await readFile(themePreferencePath(env), "utf8")),
      {
        mode: "dark",
      },
    );
  });
});

test("a malformed preference falls back to system", async () => {
  await withState(async (directory) => {
    const env = envFor(directory);
    await writeFile(themePreferencePath(env), "{not json", "utf8");
    assert.equal(readThemePreference(env), "system");
    await writeFile(
      themePreferencePath(env),
      JSON.stringify({ mode: "sepia" }),
      "utf8",
    );
    assert.equal(readThemePreference(env), "system");
  });
});

test("preference order is explicit env, then state, then system", async () => {
  await withState(async (directory) => {
    const stored = envFor(directory);
    assert.equal(preferredThemeMode(stored), "system");
    await writeThemePreference("dark", stored);
    assert.equal(preferredThemeMode(stored), "dark");
    const forced = envFor(directory, { CAIRN_THEME: "light" });
    assert.equal(environmentTheme(forced), "light");
    assert.equal(preferredThemeMode(forced), "light");
    assert.equal(environmentTheme({ CAIRN_THEME: "sepia" }), undefined);
    assert.equal(
      preferredThemeMode(envFor(directory, { CAIRN_THEME: "sepia" })),
      "dark",
    );
  });
});

test("a resolved shell that already matches does not restart", () => {
  assert.equal(themeRestartNeeded("dark", "dark"), false);
  assert.equal(themeRestartNeeded("light", "light"), false);
  assert.equal(themeRestartNeeded("aurora", "aurora"), false);
  assert.equal(themeRestartNeeded("dark", "light"), true);
  assert.equal(themeRestartNeeded("light", "dark"), true);
  assert.equal(themeRestartNeeded("dark", "amber"), true);
  assert.equal(themeRestartNeeded("paper", "crimson"), true);
});

test("state directory mirrors the Linux state root", () => {
  for (const env of [
    {},
    { XDG_CACHE_HOME: "/tmp/xdg-cache" },
    { EGO_LINUX_STATE_DIR: "/tmp/ego-state" },
  ]) {
    assert.equal(themeStateDirectory(env), resolve(stateRoot(env)));
  }
});

test("theme directories follow the resolved shell across all 6 themes", () => {
  const assets = join(pkgRoot, "assets");
  assert.equal(themeDirectoryFor("dark", assets), join(assets, "chrome-theme"));
  assert.equal(
    themeDirectoryFor("light", assets),
    join(assets, "chrome-theme-light"),
  );
  assert.equal(
    themeDirectoryFor("aurora", assets),
    join(assets, "chrome-theme-aurora"),
  );
  assert.equal(
    themeDirectoryFor("amber", assets),
    join(assets, "chrome-theme-amber"),
  );
  assert.equal(
    themeDirectoryFor("crimson", assets),
    join(assets, "chrome-theme-crimson"),
  );
  assert.equal(
    themeDirectoryFor("paper", assets),
    join(assets, "chrome-theme-paper"),
  );
  const allDirs = themeAssetDirectories(assets);
  for (const entry of THEME_CATALOG) {
    assert.equal(allDirs[entry.id], join(assets, entry.dir));
  }
  assert.equal(themeDirectoryFor("light", undefined), undefined);
  assert.equal(themeDirectoryFor("dark", "/nonexistent"), undefined);
});

test("an explicit theme mode wins over a dark process env", () => {
  const assets = join(pkgRoot, "assets");
  const pinned = { CAIRN_THEME: "dark", EGO_THEME: "dark" };
  assert.equal(
    themeDirectory(pinned, assets, "light"),
    join(assets, "chrome-theme-light"),
  );
  assert.equal(
    themeDirectory(pinned, assets, "dark"),
    join(assets, "chrome-theme"),
  );
  assert.deepEqual(themeArguments(pinned, assets, "light"), [
    `--load-extension=${join(assets, "chrome-theme-light")}`,
    `--disable-extensions-except=${join(assets, "chrome-theme-light")}`,
  ]);
  assert.equal(
    themeDirectory({ ...pinned, CAIRN_CHROME_THEME: "0" }, assets, "light"),
    undefined,
  );
});

test("only the bundled home page fragment requests a theme", () => {
  const home = pathToFileURL(join(pkgRoot, "assets", "home.html")).href;
  assert.equal(themeModeFromUrl(`${home}#theme=light`, home), "light");
  assert.equal(themeModeFromUrl(`${home}?x=1#theme=dark`, home), "dark");
  assert.equal(themeModeFromUrl(`${home}#theme=system`, home), "system");
  assert.equal(themeModeFromUrl(`${home}#theme=aurora`, home), "aurora");
  assert.equal(themeModeFromUrl(`${home}#theme=amber`, home), "amber");
  assert.equal(themeModeFromUrl(`${home}#theme=crimson`, home), "crimson");
  assert.equal(themeModeFromUrl(`${home}#theme=paper`, home), "paper");
  assert.equal(themeModeFromUrl(`${home}#theme=sepia`, home), undefined);
  assert.equal(themeModeFromUrl(`${home}#tasks`, home), undefined);
  assert.equal(
    themeModeFromUrl(`${home}#theme=light&view=tasks`, home),
    undefined,
  );
  assert.equal(
    themeModeFromUrl(`${home}#view=tasks&theme=light`, home),
    undefined,
  );
  assert.equal(
    themeModeFromUrl("https://example.com/#theme=light", home),
    undefined,
  );
  assert.equal(
    themeModeFromUrl(
      pathToFileURL(join(tmpdir(), "home.html")).href + "#theme=light",
      home,
    ),
    undefined,
  );
  assert.equal(themeModeFromUrl(`${home}#theme=light`, undefined), undefined);
});

test("home URLs carry the resolved theme in the query", () => {
  const home = pathToFileURL(join(pkgRoot, "assets", "home.html")).href;
  const next = new URL(
    themeUrlWithResolved(
      `${home}?chrome=1&sessions=2#theme=dark`,
      "light",
      home,
    ),
  );
  assert.equal(next.searchParams.get("theme"), "light");
  assert.equal(next.searchParams.get("chrome"), "1");
  assert.equal(next.searchParams.get("sessions"), "2");
  assert.equal(next.hash, "");
  assert.equal(next.pathname, new URL(home).pathname);
  assert.equal(
    themeUrlWithResolved(`${home}#tasks`, "dark", home).endsWith("#tasks"),
    false,
  );
  assert.equal(
    themeUrlWithResolved("https://example.com/", "dark", home),
    undefined,
  );
  assert.equal(
    themeUrlWithResolved(
      pathToFileURL(join(tmpdir(), "home.html")).href,
      "dark",
      home,
    ),
    undefined,
  );
  assert.equal(
    themeUrlWithResolved(`${home}?theme=dark`, "dark", undefined),
    undefined,
  );
});

test("CAIRN_THEME_SWITCH=0 disables automatic restarts", () => {
  assert.equal(themeSwitchEnabled({}), true);
  assert.equal(themeSwitchEnabled({ CAIRN_THEME_SWITCH: "1" }), true);
  assert.equal(themeSwitchEnabled({ CAIRN_THEME_SWITCH: "0" }), false);
  assert.equal(themeSwitchEnabled({ EGO_THEME_SWITCH: "0" }), false);
});

test("detectSystemTheme memoizes gsettings calls and skips forks for explicit themes", async () => {
  const { chmod, mkdir } = await import("node:fs/promises");
  await withState(async (directory) => {
    const binDir = join(directory, "bin");
    await mkdir(binDir, { recursive: true });
    const countFile = join(directory, "gsettings.count");
    const fakeGsettings = join(binDir, "gsettings");
    await writeFile(
      fakeGsettings,
      `#!/bin/sh
echo 1 >> ${JSON.stringify(countFile)}
echo "org.gnome.desktop.interface color-scheme 'prefer-light'"
`,
      "utf8",
    );
    await chmod(fakeGsettings, 0o755);

    const env = {
      ...envFor(directory),
      PATH: `${binDir}:${process.env.PATH ?? ""}`,
    };
    clearSystemThemeCache();

    // Explicit themes never spawn gsettings.
    assert.equal(resolveTheme("aurora", env), "aurora");
    assert.equal(resolveTheme("dark", env), "dark");
    await assert.rejects(readFile(countFile, "utf8"), { code: "ENOENT" });

    // First system probe spawns gsettings once; second hits in-process cache.
    assert.equal(detectSystemTheme(env), "light");
    assert.equal(resolveTheme("system", env), "light");
    assert.equal(detectSystemTheme(env), "light");
    const callsBeforeWrite = (await readFile(countFile, "utf8"))
      .trim()
      .split("\n").length;
    assert.equal(callsBeforeWrite, 1);

    // Saving preference clears the cache so the next system probe re-reads.
    await writeThemePreference("system", env);
    assert.equal(detectSystemTheme(env), "light");
    const callsAfterWrite = (await readFile(countFile, "utf8"))
      .trim()
      .split("\n").length;
    assert.equal(callsAfterWrite, 2);
  });
});
