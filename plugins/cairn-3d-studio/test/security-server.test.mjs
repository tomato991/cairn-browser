import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { resolveSafeExportPath } from "../src/path-guard.mjs";
import {
  buildMinimalEnv,
  probeBackends,
  runExternalBackend,
} from "../src/external-cli.mjs";
import { STRICT_CSP, createPreviewServer } from "../src/preview-server.mjs";
import { StudioScene, loadDemoScene } from "../src/scene.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("resolveSafeExportPath accepts valid relative exports and blocks escapes/symlinks/extensions", () => {
  const root = makeTempDir("cairn-3d-jail-");
  const outside = makeTempDir("cairn-3d-outside-");
  try {
    const safe1 = resolveSafeExportPath(root, "part.glb");
    assert.equal(safe1, path.join(fs.realpathSync(root), "part.glb"));

    const safe2 = resolveSafeExportPath(root, "nested/sub/model.stl");
    assert.equal(
      safe2,
      path.join(fs.realpathSync(root), "nested", "sub", "model.stl"),
    );

    const safe3 = resolveSafeExportPath(root, "mesh.OBJ");
    assert.equal(safe3, path.join(fs.realpathSync(root), "mesh.OBJ"));

    // Traversal, absolute, null byte, and extension rejections
    assert.throws(
      () => resolveSafeExportPath(root, "../escape.glb"),
      /traversal/i,
    );
    assert.throws(
      () => resolveSafeExportPath(root, "nested/../../escape.glb"),
      /traversal/i,
    );
    assert.throws(
      () => resolveSafeExportPath(root, "/tmp/abs.glb"),
      /Absolute/i,
    );
    assert.throws(
      () => resolveSafeExportPath(root, "C:\\win.glb"),
      /Absolute/i,
    );
    assert.throws(() => resolveSafeExportPath(root, "bad\0.glb"), /Null byte/i);
    assert.throws(
      () => resolveSafeExportPath(root, "script.mjs"),
      /extension/i,
    );
    assert.throws(() => resolveSafeExportPath(root, "noext"), /extension/i);

    // Symlink directory escape
    const symDir = path.join(root, "escape-dir");
    fs.symlinkSync(outside, symDir);
    assert.throws(
      () => resolveSafeExportPath(root, "escape-dir/model.glb"),
      /Symlink/i,
    );

    // Symlink file escape
    const outsideTarget = path.join(outside, "target.glb");
    fs.writeFileSync(outsideTarget, "test");
    const symFile = path.join(root, "link.glb");
    fs.symlinkSync(outsideTarget, symFile);
    assert.throws(() => resolveSafeExportPath(root, "link.glb"), /Symlink/i);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("external-cli probes safely with minimal env and falls back to builtin-csg", async () => {
  const tmp = makeTempDir("cairn-3d-cli-");
  try {
    const fakeBin = path.join(tmp, "fake-forma");
    // Script prints its env keys so we verify SECRET_TOKEN is stripped
    fs.writeFileSync(
      fakeBin,
      `#!/bin/sh\necho "ENV_KEYS=$(env | cut -d= -f1 | sort | tr '\\n' ',')" \n`,
      { mode: 0o755 },
    );

    const env = {
      PATH: process.env.PATH,
      HOME: tmp,
      TMPDIR: tmp,
      SECRET_TOKEN: "must-not-leak",
      CAIRN_3D_FORMA_BIN: fakeBin,
      CAIRN_3D_BLENDER_BIN: "/nonexistent/blender-missing",
    };

    const minimal = buildMinimalEnv(env);
    assert.equal("SECRET_TOKEN" in minimal, false);
    assert.equal(minimal.HOME, tmp);

    const probe = await probeBackends({ env });
    assert.equal(probe.activeDefault, "builtin-csg");
    assert.equal(probe.backends["builtin-csg"].available, true);
    assert.equal(probe.backends.forma.available, true);
    assert.equal(probe.backends.blender.available, false);

    const runOk = await runExternalBackend({ backend: "forma", args: [], env });
    assert.equal(runOk.backendUsed, "forma");
    assert.equal(runOk.fallback, false);
    assert.ok(!runOk.stdout.includes("SECRET_TOKEN"));

    const runFallback = await runExternalBackend({
      backend: "blender",
      args: ["--version"],
      env,
      fallback: () => ({ engine: "builtin-csg", ok: true }),
    });
    assert.equal(runFallback.backendUsed, "builtin-csg");
    assert.equal(runFallback.fallback, true);
    assert.deepEqual(runFallback.result, { engine: "builtin-csg", ok: true });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("preview-server binds loopback only, enforces CSP, streams SSE, and closes in <100ms", async () => {
  const scene = loadDemoScene(new StudioScene());
  await assert.rejects(
    () => createPreviewServer({ scene, host: "0.0.0.0" }),
    /loopback/i,
  );

  const vendorDir = makeTempDir("cairn-3d-three-");
  fs.writeFileSync(
    path.join(vendorDir, "three.module.js"),
    "export const REVISION = 'local';\n",
  );

  const srv = await createPreviewServer({ scene, threeDir: vendorDir });
  try {
    assert.match(srv.url, /^http:\/\/127\.0\.0\.1:\d+$/);

    const htmlRes = await fetch(`${srv.url}/`);
    assert.equal(htmlRes.status, 200);
    assert.equal(htmlRes.headers.get("content-security-policy"), STRICT_CSP);
    assert.equal(htmlRes.headers.get("x-content-type-options"), "nosniff");
    const html = await htmlRes.text();
    assert.ok(!html.includes("https://") && !html.includes("http://"));

    const cssRes = await fetch(`${srv.url}/studio.css`);
    assert.equal(cssRes.status, 200);
    const jsRes = await fetch(`${srv.url}/studio.js`);
    assert.equal(jsRes.status, 200);
    const jsText = await jsRes.text();
    assert.ok(jsText.includes("__CAIRN_3D_STUDIO__"));

    const jsonRes = await fetch(`${srv.url}/scene.json`);
    assert.equal(jsonRes.status, 200);
    const jsonData = await jsonRes.json();
    assert.equal(jsonData.nodeCount, 4);
    assert.equal(jsonData.threeAdapterAvailable, true);

    const glbRes = await fetch(`${srv.url}/scene.glb`);
    assert.equal(glbRes.status, 200);
    const glbBuf = Buffer.from(await glbRes.arrayBuffer());
    assert.equal(glbBuf.readUInt32LE(0), 0x46546c67);

    // Local vendor module allowed; traversal rejected
    const threeRes = await fetch(`${srv.url}/vendor/three.module.js`);
    assert.equal(threeRes.status, 200);
    const badVendorRes = await fetch(`${srv.url}/vendor/..%2Fsecret.js`);
    assert.equal(badVendorRes.status, 404);

    // SSE stream receives initial revision and live mutation event
    const eventsReceived = [];
    const sseReq = http.get(`${srv.url}/events`);
    await new Promise((resolve, reject) => {
      sseReq.on("error", reject);
      sseReq.on("response", (res) => {
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          eventsReceived.push(chunk);
          const joined = eventsReceived.join("");
          if (
            joined.includes('"reason":"connect"') &&
            eventsReceived.length === 1
          ) {
            scene.addPrimitive("live_cube", "box", {
              width: 0.5,
              height: 0.5,
              depth: 0.5,
            });
          }
          if (joined.includes('"reason":"addPrimitive"')) {
            resolve();
          }
        });
      });
    });

    // Close server while SSE stream is still open -> must finish in <100ms
    const t0 = performance.now();
    await srv.close();
    const elapsedMs = performance.now() - t0;
    assert.ok(
      elapsedMs < 100,
      `Expected close() < 100ms, got ${elapsedMs.toFixed(1)}ms`,
    );
    sseReq.destroy();
  } finally {
    await srv.close();
    fs.rmSync(vendorDir, { recursive: true, force: true });
  }
});
