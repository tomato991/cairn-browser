import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { test } from "node:test";
import {
  assetsDirectory,
  homeUrl,
  themeArguments,
  themeDirectory,
} from "../../dist/src/linux/assets.js";
import { CAIRN_VERSION } from "../../dist/src/version.js";

const pkgRoot = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const packageAssets = join(pkgRoot, "assets");
const bundledAssets = join(pkgRoot, "dist", "out", "assets");

test("assets resolve next to the bundle and in the source tree", () => {
  assert.equal(assetsDirectory(), packageAssets);
  assert.equal(
    assetsDirectory(
      pathToFileURL(join(pkgRoot, "dist", "out", "index.js")).href,
    ),
    bundledAssets,
  );
  assert.equal(
    themeDirectory({ CAIRN_THEME: "dark" }, packageAssets),
    join(packageAssets, "chrome-theme"),
  );
  assert.equal(
    themeDirectory({ CAIRN_THEME: "light" }, packageAssets),
    join(packageAssets, "chrome-theme-light"),
  );
  assert.equal(
    homeUrl({}, packageAssets),
    pathToFileURL(join(packageAssets, "home.html")).href,
  );
  assert.equal(homeUrl({ CAIRN_HOME: "0" }, packageAssets), undefined);
  assert.equal(homeUrl({ EGO_HOME: "0" }, packageAssets), undefined);
  assert.deepEqual(
    themeArguments({ CAIRN_CHROME_THEME: "0" }, packageAssets),
    [],
  );
});

test("the loaded theme directory follows the resolved preference", async () => {
  const directory = await mkdtemp(join(tmpdir(), "cairn-assets-"));
  try {
    await writeFile(
      join(directory, "theme.json"),
      JSON.stringify({ mode: "light" }),
      "utf8",
    );
    const env = { EGO_LINUX_STATE_DIR: directory };
    assert.equal(
      themeDirectory(env, packageAssets),
      join(packageAssets, "chrome-theme-light"),
    );
    assert.equal(
      themeDirectory({ ...env, CAIRN_THEME: "dark" }, packageAssets),
      join(packageAssets, "chrome-theme"),
    );
    await writeFile(
      join(directory, "theme.json"),
      JSON.stringify({ mode: "dark" }),
      "utf8",
    );
    assert.equal(
      themeDirectory(env, packageAssets),
      join(packageAssets, "chrome-theme"),
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("the build copies the icon, home page and theme manifest", async () => {
  for (const file of [
    "home.html",
    "cairn.svg",
    join("chrome-theme", "manifest.json"),
    join("chrome-theme-light", "manifest.json"),
  ]) {
    assert.ok((await stat(join(bundledAssets, file))).isFile(), file);
  }

  const themeManifest = JSON.parse(
    await readFile(
      join(bundledAssets, "chrome-theme", "manifest.json"),
      "utf8",
    ),
  );
  assert.equal(themeManifest.manifest_version, 3);
  assert.deepEqual(themeManifest.theme.colors, {
    frame: [24, 24, 26],
    frame_inactive: [34, 34, 36],
    toolbar: [34, 34, 36],
    tab_text: [245, 245, 247],
    tab_background_text: [142, 142, 147],
    bookmark_text: [245, 245, 247],
    ntp_background: [24, 24, 26],
    ntp_text: [245, 245, 247],
    button_background: [10, 132, 255],
  });

  const lightManifest = JSON.parse(
    await readFile(
      join(bundledAssets, "chrome-theme-light", "manifest.json"),
      "utf8",
    ),
  );
  assert.equal(lightManifest.manifest_version, 3);
  assert.deepEqual(lightManifest.theme.colors, {
    frame: [245, 245, 247],
    frame_inactive: [232, 232, 237],
    toolbar: [255, 255, 255],
    tab_text: [29, 29, 31],
    tab_background_text: [110, 110, 115],
    bookmark_text: [29, 29, 31],
    ntp_background: [245, 245, 247],
    ntp_text: [29, 29, 31],
    button_background: [0, 122, 255],
  });

  const home = await readFile(join(bundledAssets, "home.html"), "utf8");
  assert.match(home, /src="\.\/cairn\.svg"/);
  assert.match(home, /data-theme-choice="system"/);
  assert.match(home, /data-theme-choice="light"/);
  assert.match(home, /data-theme-choice="dark"/);
  assert.match(home, /role="radiogroup"/);
  assert.match(home, /localStorage\.getItem\("cairn-theme"\)/);
  assert.match(home, /prefers-color-scheme: light/);
  assert.match(home, /location\.hash = "theme=" \+ choice/);
  assert.match(home, /history\.replaceState/);
  assert.match(home, /new URLSearchParams\(location\.search\)\.get\("theme"\)/);
  assert.match(home, /"theme=" \+ resolved/);
  assert.match(home, /persistThemeInUrl\(resolved\);\s*\}, 200\);/);
  assert.match(
    home,
    new RegExp(`Cairn ${CAIRN_VERSION.replaceAll(".", "\\.")}`),
  );

  // The bundled icon must be the real Cairn mark, not a placeholder.
  const bundledIcon = await readFile(join(bundledAssets, "cairn.svg"), "utf8");
  const sourceIcon = await readFile(
    join(pkgRoot, "..", "..", "docs", "assets", "cairn.svg"),
    "utf8",
  );
  assert.equal(bundledIcon, sourceIcon);
  assert.match(bundledIcon, /viewBox="0 0 512 512"/);
});
