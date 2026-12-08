import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { buildShell } from "../../scripts/build.mjs";
import {
  normalizeNavigationInput,
  resolvePartition,
  sanitizeUserAgent,
} from "../../dist/lib/types.mjs";

const testDir = dirname(fileURLToPath(import.meta.url));
const pkgRoot = dirname(dirname(testDir));

test("sanitizeUserAgent removes Electron, Cairn, and cairn-shell tokens and aligns Chrome version", () => {
  const raw =
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Cairn/1.8.0 cairn-shell/1.8.0 Chrome/156.0.8078.109 Electron/45.5.0 Safari/537.36";
  const clean = sanitizeUserAgent(raw, "156.0.8078.109");
  assert.equal(/electron/i.test(clean), false);
  assert.equal(/cairn/i.test(clean), false);
  assert.match(clean, /Chrome\/156\.0\.8078\.109/);
  assert.match(clean, /Safari\/537\.36/);
});

test("resolvePartition maps shared, ephemeral, and profile isolation modes accurately", () => {
  assert.equal(resolvePartition("sp1", "shared"), "persist:cairn-default");
  assert.equal(resolvePartition("sp1", "ephemeral"), "ephemeral:sp1");
  assert.equal(resolvePartition("sp1", "ephemeral").startsWith("persist:"), false);
  assert.equal(resolvePartition("sp1", "profile", "work-1"), "persist:profile-work-1");
});

test("normalizeNavigationInput handles cairn://home, URLs, localhost, and search queries", () => {
  const home = "file:///opt/cairn/assets/home.html";
  assert.equal(normalizeNavigationInput("cairn://home", home), home);
  assert.equal(normalizeNavigationInput("https://example.com", home), "https://example.com");
  assert.equal(normalizeNavigationInput("localhost:3000/app", home), "http://localhost:3000/app");
  assert.equal(normalizeNavigationInput("github.com/trending", home), "https://github.com/trending");
  assert.equal(
    normalizeNavigationInput("cairn native shell", home),
    "https://duckduckgo.com/?q=cairn%20native%20shell",
  );
});

test("build.mjs emits dist/main.cjs, dist/preload-ui.cjs, and dist/package.json", async () => {
  await buildShell();
  const distDir = join(pkgRoot, "dist");
  assert.equal(existsSync(join(distDir, "main.cjs")), true);
  assert.equal(existsSync(join(distDir, "preload-ui.cjs")), true);
  assert.equal(existsSync(join(distDir, "package.json")), true);

  const distPkg = JSON.parse(await readFile(join(distDir, "package.json"), "utf8"));
  assert.equal(distPkg.name, "cairn-shell");
  assert.equal(distPkg.version, "1.8.0");
  assert.equal(distPkg.main, "main.cjs");
});
