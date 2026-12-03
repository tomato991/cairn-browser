import assert from "node:assert/strict";
import { readFile, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { test } from "node:test";
import {
  assetsDirectory,
  homeUrl,
  themeArguments,
  themeDirectory,
} from "../../dist/src/linux/assets.js";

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
    themeDirectory({}, packageAssets),
    join(packageAssets, "chrome-theme"),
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

test("the build copies the icon, home page and theme manifest", async () => {
  for (const file of [
    "home.html",
    "cairn.svg",
    join("chrome-theme", "manifest.json"),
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
  assert.deepEqual(themeManifest.theme.colors.frame, [15, 19, 21]);

  const home = await readFile(join(bundledAssets, "home.html"), "utf8");
  assert.match(home, /src="\.\/cairn\.svg"/);

  // The bundled icon must be the real Cairn mark, not a placeholder.
  const bundledIcon = await readFile(join(bundledAssets, "cairn.svg"), "utf8");
  const sourceIcon = await readFile(
    join(pkgRoot, "..", "..", "docs", "assets", "cairn.svg"),
    "utf8",
  );
  assert.equal(bundledIcon, sourceIcon);
  assert.match(bundledIcon, /viewBox="0 0 512 512"/);
});
