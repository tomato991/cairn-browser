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
  sanitizeHttpNavigationUrl,
  sanitizeUserAgent,
} from "../../dist/lib/types.mjs";

const testDir = dirname(fileURLToPath(import.meta.url));
const pkgRoot = dirname(dirname(testDir));

test("sanitizeUserAgent removes Electron, Cairn, and cairn-shell tokens and aligns Chrome version", () => {
  const raw =
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Cairn/3.0.0 cairn-shell/3.0.0 Chrome/156.0.8078.109 Electron/45.5.0 Safari/537.36";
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

test("normalizeNavigationInput handles cairn://home, cairn://3d, URLs, localhost, and search queries", () => {
  const home = "file:///opt/cairn/assets/home.html";
  const studio = "file:///opt/cairn/shell/app/studio/3d-studio.html";
  assert.equal(normalizeNavigationInput("cairn://home", home), home);
  assert.equal(normalizeNavigationInput("cairn://3d", home, studio), studio);
  assert.equal(normalizeNavigationInput("CAIRN://3D/", home, studio), studio);
  assert.equal(normalizeNavigationInput("https://example.com", home), "https://example.com");
  assert.equal(normalizeNavigationInput("localhost:3000/app", home), "http://localhost:3000/app");
  assert.equal(normalizeNavigationInput("github.com/trending", home), "https://github.com/trending");
  assert.equal(
    normalizeNavigationInput("cairn native shell", home),
    "https://duckduckgo.com/?q=cairn%20native%20shell",
  );
});

test("sanitizeHttpNavigationUrl and normalizeNavigationInput unwrap terminal-wrapped OAuth URLs without corrupting search/file inputs", () => {
  const home = "file:///opt/cairn/assets/home.html";
  // (a) multi-line wrapped Google OAuth URL with 5-space and 1-space indent
  const wrappedOAuth =
    "https://accounts.google.com/o/oauth2/v2/auth?client_id=764086051850-6qr4p6gpi6hn506pt8ejuq83di341hur.apps.googleu\n     sercontent.com&redirect_uri=http://localhost\n :8085/";
  const expectedOAuth =
    "https://accounts.google.com/o/oauth2/v2/auth?client_id=764086051850-6qr4p6gpi6hn506pt8ejuq83di341hur.apps.googleusercontent.com&redirect_uri=http://localhost:8085/";
  assert.equal(sanitizeHttpNavigationUrl(wrappedOAuth), expectedOAuth);
  assert.equal(normalizeNavigationInput(wrappedOAuth, home), expectedOAuth);

  // (b) already-flattened 5-space terminal wrap padding
  const flattenedOAuth =
    "https://accounts.google.com/o/oauth2/v2/auth?client_id=764086051850-6qr4p6gpi6hn506pt8ejuq83di341hur.apps.googleu     sercontent.com";
  assert.equal(
    normalizeNavigationInput(flattenedOAuth, home),
    "https://accounts.google.com/o/oauth2/v2/auth?client_id=764086051850-6qr4p6gpi6hn506pt8ejuq83di341hur.apps.googleusercontent.com",
  );

  // (c) space in authority
  assert.equal(
    normalizeNavigationInput("https://accounts. google.com/o/oauth2", home),
    "https://accounts.google.com/o/oauth2",
  );

  // (d) preservation of single space in query
  assert.equal(
    normalizeNavigationInput("https://example.com/s?q=hello world", home),
    "https://example.com/s?q=hello world",
  );

  // (e) preservation of file:// path with double space and normal search queries
  assert.equal(normalizeNavigationInput("file:///tmp/my  doc.html", home), "file:///tmp/my  doc.html");
  assert.equal(
    normalizeNavigationInput("cairn  native shell", home),
    "https://duckduckgo.com/?q=cairn%20%20native%20shell",
  );
});

test("build.mjs emits dist/main.cjs, dist/preload-ui.cjs, dist/package.json, and dist/studio/3d-studio.{html,js,css}", async () => {
  await buildShell();
  const distDir = join(pkgRoot, "dist");
  assert.equal(existsSync(join(distDir, "main.cjs")), true);
  assert.equal(existsSync(join(distDir, "preload-ui.cjs")), true);
  assert.equal(existsSync(join(distDir, "package.json")), true);
  assert.equal(existsSync(join(distDir, "studio", "3d-studio.html")), true);
  assert.equal(existsSync(join(distDir, "studio", "3d-studio.js")), true);
  assert.equal(existsSync(join(distDir, "studio", "3d-studio.css")), true);

  const distPkg = JSON.parse(await readFile(join(distDir, "package.json"), "utf8"));
  assert.equal(distPkg.name, "cairn-shell");
  assert.equal(distPkg.version, "3.0.0");
  assert.equal(distPkg.main, "main.cjs");
});
