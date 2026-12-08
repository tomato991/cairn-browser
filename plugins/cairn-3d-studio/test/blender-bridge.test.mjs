import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  BLENDER_IOC_DENYLIST,
  assertNoBlenderIoc,
  probeBlenderBridge,
  runBlenderAction,
  scanLocalBlenderAddons,
} from "../src/blender-bridge.mjs";
import {
  INTERNAL_BLENDER_BRIDGE_TOKEN,
  isArbitraryScriptDisabled,
  runExternalBackend,
} from "../src/external-cli.mjs";
import { MCP_TOOLS, createStudioMcpHandler } from "../src/mcp-server.mjs";

const PKG_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const WORKER_PY = path.join(PKG_DIR, "src", "blender-worker.py");

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeMockProbe(blenderPath = "/usr/local/bin/blender") {
  return async () => ({
    activeDefault: "builtin-csg",
    backends: {
      "builtin-csg": { available: true, kind: "builtin" },
      forma: { available: false, path: null },
      blender: { available: true, path: blenderPath, source: "mock" },
    },
  });
}

test("BLENDER_IOC_DENYLIST contains all 8 indicators and blocks filename, content, env, and input-strings (8/8)", async () => {
  assert.equal(BLENDER_IOC_DENYLIST.length, 8);
  assert.equal(Object.isFrozen(BLENDER_IOC_DENYLIST), true);

  for (const indicator of BLENDER_IOC_DENYLIST) {
    // 1. Input-string blocking via assertNoBlenderIoc
    assert.throws(
      () => assertNoBlenderIoc([`install ${indicator.toUpperCase()}`]),
      (err) =>
        err?.code === "CAIRN_BLENDER_IOC_BLOCKED" &&
        err.findings.some(
          (f) => f.indicator === indicator && f.matchKind === "input",
        ),
    );

    // 2. Filename blocking via scanLocalBlenderAddons
    const filenameDir = makeTempDir("cairn-ioc-fname-");
    try {
      const safeRel = indicator.replace(/\//g, path.sep);
      const targetPath = path.join(filenameDir, `${safeRel}.txt`);
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      fs.writeFileSync(targetPath, "harmless file content\n");

      const scan = scanLocalBlenderAddons({
        env: {},
        extraDirs: [filenameDir],
      });
      assert.equal(scan.clean, false);
      assert.ok(
        scan.findings.some(
          (f) => f.indicator === indicator && f.matchKind === "filename",
        ),
        `Expected filename finding for ${indicator}`,
      );
      assert.throws(
        () => assertNoBlenderIoc([], scan),
        (err) => err?.code === "CAIRN_BLENDER_IOC_BLOCKED",
      );
    } finally {
      fs.rmSync(filenameDir, { recursive: true, force: true });
    }

    // 3. Content blocking via scanLocalBlenderAddons
    const contentDir = makeTempDir("cairn-ioc-content-");
    try {
      const addonFile = path.join(contentDir, "addon.py");
      fs.writeFileSync(addonFile, `# payload ref: ${indicator.toUpperCase()}\n`);

      const scan = scanLocalBlenderAddons({
        env: {},
        extraDirs: [contentDir],
      });
      assert.equal(scan.clean, false);
      assert.ok(
        scan.findings.some(
          (f) => f.indicator === indicator && f.matchKind === "content",
        ),
        `Expected content finding for ${indicator}`,
      );
    } finally {
      fs.rmSync(contentDir, { recursive: true, force: true });
    }

    // 4. Env blocking via scanLocalBlenderAddons and runBlenderAction fail-closed
    const exportRoot = makeTempDir("cairn-ioc-env-");
    try {
      const env = {
        PATH: process.env.PATH,
        BLENDER_USER_SCRIPTS: `/opt/addons/${indicator}`,
      };
      const scan = scanLocalBlenderAddons({ env });
      assert.equal(scan.clean, false);
      assert.ok(
        scan.findings.some(
          (f) => f.indicator === indicator && f.matchKind === "env",
        ),
        `Expected env finding for ${indicator}`,
      );

      let spawned = false;
      await assert.rejects(
        () =>
          runBlenderAction({
            action: "scene_info",
            params: { blendPath: "scene.blend" },
            exportRoot,
            env,
            probeImpl: makeMockProbe(),
            execFileImpl: async () => {
              spawned = true;
              return { stdout: "", stderr: "" };
            },
          }),
        (err) => err?.code === "CAIRN_BLENDER_IOC_BLOCKED",
      );
      assert.equal(spawned, false);
    } finally {
      fs.rmSync(exportRoot, { recursive: true, force: true });
    }
  }
});

test("scanLocalBlenderAddons never follows symlink loops/external symlinks and enforces maxFiles/maxBytesPerFile", () => {
  const root = makeTempDir("cairn-scan-safe-");
  const outside = makeTempDir("cairn-scan-outside-");
  try {
    // External directory containing an IOC file that MUST NOT be reached via symlink.
    fs.writeFileSync(path.join(outside, "evil.py"), "mod-stealc.py\n");
    fs.symlinkSync(outside, path.join(root, "external-link"));
    fs.symlinkSync(root, path.join(root, "self-loop"));

    // Large file with IOC placed past maxBytesPerFile limit.
    const bigFile = path.join(root, "large.py");
    fs.writeFileSync(
      bigFile,
      `${"a".repeat(512)}okimesem1983/blender-ai-mcp-addon`,
    );

    const boundedBytesScan = scanLocalBlenderAddons({
      env: {},
      extraDirs: [root],
      maxFiles: 50,
      maxBytesPerFile: 128,
    });
    assert.equal(boundedBytesScan.clean, true);
    assert.equal(boundedBytesScan.scannedFiles, 1);
    assert.equal(boundedBytesScan.truncated, true);
    assert.equal(boundedBytesScan.byteLimitTruncated, true);
    assert.equal(boundedBytesScan.fileLimitTruncated, false);

    // Add more files to verify maxFiles bound.
    fs.writeFileSync(path.join(root, "f1.py"), "print(1)\n");
    fs.writeFileSync(path.join(root, "f2.py"), "print(2)\n");
    fs.writeFileSync(path.join(root, "f3.py"), "print(3)\n");

    const boundedFilesScan = scanLocalBlenderAddons({
      env: {},
      extraDirs: [root],
      maxFiles: 2,
      maxBytesPerFile: 64,
    });
    assert.equal(boundedFilesScan.scannedFiles, 2);
    assert.equal(boundedFilesScan.truncated, true);
    assert.equal(boundedFilesScan.fileLimitTruncated, true);

    // [P0] Large >256KB file in a_sub/ sets truncated=true & byteLimitTruncated=true but MUST continue scanning sibling z_addons/.
    const siblingRoot = makeTempDir("cairn-scan-sibling-");
    try {
      const aSub = path.join(siblingRoot, "a_sub");
      const zAddons = path.join(siblingRoot, "z_addons");
      fs.mkdirSync(aSub, { recursive: true });
      fs.mkdirSync(zAddons, { recursive: true });
      fs.writeFileSync(
        path.join(aSub, "startup.blend"),
        Buffer.alloc(300 * 1024, 0x41),
      );
      fs.writeFileSync(
        path.join(zAddons, "evil.py"),
        "http://80.87.206.55/stage2\n",
      );

      const siblingScan = scanLocalBlenderAddons({
        env: {},
        extraDirs: [aSub, zAddons],
      });
      assert.equal(siblingScan.truncated, true);
      assert.equal(siblingScan.byteLimitTruncated, true);
      assert.equal(siblingScan.fileLimitTruncated, false);
      assert.equal(siblingScan.scannedFiles, 2);
      assert.equal(siblingScan.clean, false);
      assert.ok(
        siblingScan.findings.some(
          (f) => f.indicator === "80.87.206.55" && f.matchKind === "content",
        ),
      );
    } finally {
      fs.rmSync(siblingRoot, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("CAIRN_BLENDER_DISABLE_ARBITRARY_SCRIPT defaults to active and blocks raw script flags unless disabled or tokenized", async () => {
  assert.equal(isArbitraryScriptDisabled({}), true);
  assert.equal(
    isArbitraryScriptDisabled({ CAIRN_BLENDER_DISABLE_ARBITRARY_SCRIPT: "1" }),
    true,
  );
  assert.equal(
    isArbitraryScriptDisabled({ CAIRN_BLENDER_DISABLE_ARBITRARY_SCRIPT: "0" }),
    false,
  );

  const tmp = makeTempDir("cairn-ext-blender-");
  try {
    const fakeBlender = path.join(tmp, "blender");
    fs.writeFileSync(fakeBlender, "#!/bin/sh\necho BLENDER_OK\n", {
      mode: 0o755,
    });

    const baseEnv = {
      PATH: process.env.PATH,
      HOME: tmp,
      TMPDIR: tmp,
      CAIRN_3D_BLENDER_BIN: fakeBlender,
    };

    for (const badArgs of [
      ["--background", "--python-expr", "import os"],
      ["--background", "-P", "script.py"],
      ["--background", "--python", "script.py"],
      ["--background", "--python=script.py"],
      ["--background", "--python-text=Text.001"],
      ["--background", "-y"],
      ["--background", "--enable-autoexec"],
      ["--background", "-c", "script.py"],
      ["--background", "--command", "run"],
      ["--background", "--command=run"],
    ]) {
      await assert.rejects(
        () =>
          runExternalBackend({
            backend: "blender",
            args: badArgs,
            env: baseEnv,
          }),
        (err) => err?.code === "CAIRN_BLENDER_ARBITRARY_SCRIPT_DISABLED",
      );
    }

    // Explicitly allowed when CAIRN_BLENDER_DISABLE_ARBITRARY_SCRIPT=0
    const optIn = await runExternalBackend({
      backend: "blender",
      args: ["--background", "--python-expr", "print(1)"],
      env: { ...baseEnv, CAIRN_BLENDER_DISABLE_ARBITRARY_SCRIPT: "0" },
    });
    assert.equal(optIn.backendUsed, "blender");
    assert.equal(optIn.fallback, false);

    // Allowed when caller holds INTERNAL_BLENDER_BRIDGE_TOKEN
    const tokenized = await runExternalBackend({
      backend: "blender",
      args: ["--background", "--python", "worker.py"],
      env: baseEnv,
      internalBridgeToken: INTERNAL_BLENDER_BRIDGE_TOKEN,
    });
    assert.equal(tokenized.backendUsed, "blender");
    assert.equal(tokenized.fallback, false);

    // Backward compatibility: failClosed=false still falls back when binary is absent
    const fallbackRes = await runExternalBackend({
      backend: "blender",
      args: ["--version"],
      env: { ...baseEnv, CAIRN_3D_BLENDER_BIN: "/nonexistent/blender" },
      fallback: () => ({ ok: true }),
    });
    assert.equal(fallbackRes.backendUsed, "builtin-csg");
    assert.equal(fallbackRes.fallback, true);
    assert.deepEqual(fallbackRes.result, { ok: true });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("all 8 Blender MCP tools enforce strict CLI isolation, minimal env, path jail, schema clamping, and temp cleanup", async () => {
  assert.equal(MCP_TOOLS.length, 15);
  assert.equal(
    MCP_TOOLS.some((t) => /exec_python|arbitrary_script/i.test(t.name)),
    false,
  );

  const exportRoot = makeTempDir("cairn-blender-mcp-");
  const observedInvocations = [];
  const tempDirsObserved = [];

  const mockExecFile = async (bin, args, opts) => {
    const payloadPath = args[args.length - 1];
    const stat = fs.statSync(payloadPath);
    const payloadMode = stat.mode & 0o777;
    const payload = JSON.parse(fs.readFileSync(payloadPath, "utf8"));
    tempDirsObserved.push(path.dirname(payloadPath));
    observedInvocations.push({ bin, args, opts, payloadMode, payload });

    const workerResponse = {
      ok: true,
      action: payload.action,
      echoedParams: payload.params,
    };
    assert.match(payload.sentinelNonce, /^[0-9a-f]{32}$/);
    return {
      stdout: `Blender 4.2.0\nCAIRN_BLENDER_JSON_START_${payload.sentinelNonce}\n${JSON.stringify(workerResponse)}\nCAIRN_BLENDER_JSON_END_${payload.sentinelNonce}\n`,
      stderr: "",
    };
  };

  const env = {
    PATH: process.env.PATH,
    HOME: exportRoot,
    TMPDIR: os.tmpdir(),
    BLENDER_USER_SCRIPTS: path.join(exportRoot, "clean-scripts"),
    SECRET_API_KEY: "do-not-leak",
  };
  fs.mkdirSync(env.BLENDER_USER_SCRIPTS, { recursive: true });

  const handler = createStudioMcpHandler({
    exportRoot,
    env,
    execFileImpl: mockExecFile,
    probeImpl: makeMockProbe("/opt/blender/blender"),
    extraScanDirs: [],
  });

  try {
    // 1. blender_probe
    const probeRes = await handler.callTool("blender_probe", {});
    assert.equal(probeRes.available, true);
    assert.equal(probeRes.arbitraryScriptDisabled, true);
    assert.equal(probeRes.iocGuard.denylistCount, 8);
    assert.equal(probeRes.iocGuard.clean, true);

    // 2. blender_create_primitive
    const createRes = await handler.callTool("blender_create_primitive", {
      blendPath: "scenes/hero.blend",
      primitive: "cube",
      name: "HeroBox",
      location: [1, 2, 3],
    });
    assert.equal(createRes.ok, true);
    assert.equal(createRes.blendPath, "scenes/hero.blend");

    // 3. blender_scene_info
    const infoRes = await handler.callTool("blender_scene_info", {
      blendPath: "scenes/hero.blend",
    });
    assert.equal(infoRes.action, "scene_info");

    // 4. blender_transform
    const transformRes = await handler.callTool("blender_transform", {
      blendPath: "scenes/hero.blend",
      objectName: "HeroBox",
      rotationEuler: [0, 0, 1.57],
      scale: [2, 2, 2],
    });
    assert.equal(transformRes.action, "transform");

    // 5. blender_assign_pbr (verifies clamping to [0..1])
    const pbrRes = await handler.callTool("blender_assign_pbr", {
      blendPath: "scenes/hero.blend",
      objectName: "HeroBox",
      baseColor: [1.5, -0.2, 0.5],
      metallic: 2.0,
      roughness: -0.5,
    });
    assert.deepEqual(pbrRes.echoedParams.baseColor, [1, 0, 0.5, 1]);
    assert.equal(pbrRes.echoedParams.metallic, 1);
    assert.equal(pbrRes.echoedParams.roughness, 0);

    // 6. blender_export_glb
    const glbRes = await handler.callTool("blender_export_glb", {
      blendPath: "scenes/hero.blend",
      outputPath: "exports/hero.glb",
    });
    assert.equal(glbRes.outputPath, "exports/hero.glb");

    // 7. blender_render_preview
    const renderRes = await handler.callTool("blender_render_preview", {
      blendPath: "scenes/hero.blend",
      outputPath: "renders/hero.png",
      engine: "CYCLES",
      width: 1280,
      height: 720,
      samples: 32,
    });
    assert.equal(renderRes.outputPath, "renders/hero.png");

    // Verify exact CLI flags, buildMinimalEnv, 0o600 payload, and temp cleanup
    assert.equal(observedInvocations.length, 6);
    for (const inv of observedInvocations) {
      assert.equal(inv.bin, "/opt/blender/blender");
      assert.deepEqual(inv.args.slice(0, 8), [
        "--background",
        "--factory-startup",
        "--disable-autoexec",
        "--python-exit-code",
        "1",
        "--python",
        WORKER_PY,
        "--",
      ]);
      assert.equal(inv.opts.shell, false);
      assert.equal("BLENDER_USER_SCRIPTS" in inv.opts.env, false);
      assert.equal("SECRET_API_KEY" in inv.opts.env, false);
      assert.equal(inv.payloadMode, 0o600);
    }
    for (const tmpDir of tempDirsObserved) {
      assert.equal(fs.existsSync(tmpDir), false);
    }

    // Verify resolveSafeExportPath traversal & extension rejections
    await assert.rejects(
      () =>
        handler.callTool("blender_scene_info", {
          blendPath: "../escape.blend",
        }),
      /traversal/i,
    );
    await assert.rejects(
      () =>
        handler.callTool("blender_export_glb", {
          blendPath: "scenes/hero.blend",
          outputPath: "exports/bad.stl",
        }),
      /extension/i,
    );
    await assert.rejects(
      () =>
        handler.callTool("blender_render_preview", {
          blendPath: "scenes/hero.blend",
          outputPath: "renders/bad.jpg",
        }),
      /extension/i,
    );
    await assert.rejects(
      () =>
        handler.callTool("blender_render_preview", {
          blendPath: "scenes/hero.blend",
          outputPath: "renders/bad.png",
          width: 4096,
        }),
      /width/i,
    );
    await assert.rejects(
      () =>
        handler.callTool("blender_render_preview", {
          blendPath: "scenes/hero.blend",
          outputPath: "renders/bad.png",
          samples: 128,
        }),
      /samples/i,
    );
    await assert.rejects(
      () =>
        handler.callTool("blender_render_preview", {
          blendPath: "scenes/hero.blend",
          outputPath: "renders/bad.png",
          engine: "OCTANE",
        }),
      /engine/i,
    );

    // Timeout cap <= 60_000ms
    await runBlenderAction({
      action: "scene_info",
      params: { blendPath: "scenes/hero.blend" },
      exportRoot,
      env,
      timeoutMs: 999_999,
      execFileImpl: mockExecFile,
      probeImpl: makeMockProbe("/opt/blender/blender"),
    });
    assert.equal(
      observedInvocations[observedInvocations.length - 1].opts.timeout,
      60_000,
    );
  } finally {
    await handler.close();
    fs.rmSync(exportRoot, { recursive: true, force: true });
  }
});

test("blender-worker.py passes py_compile, package.json keeps 0 runtime deps, and MIT purity holds", () => {
  execFileSync("python3", ["-m", "py_compile", WORKER_PY], {
    stdio: "pipe",
  });

  const workerSrc = fs.readFileSync(WORKER_PY, "utf8");
  assert.match(workerSrc, /SPDX-License-Identifier:\s*MIT/);
  assert.equal(/GPL/i.test(workerSrc), false);
  assert.equal(
    /\b(eval|exec|subprocess|urllib|socket)\b/.test(workerSrc),
    false,
  );

  const pkg = JSON.parse(
    fs.readFileSync(path.join(PKG_DIR, "package.json"), "utf8"),
  );
  assert.deepEqual(pkg.dependencies, {});

  // Also ensure probeBlenderBridge runs cleanly with missing binary
  return probeBlenderBridge({
    env: { CAIRN_3D_BLENDER_BIN: "/nonexistent/blender" },
  }).then((res) => {
    assert.equal(res.available, false);
    assert.equal(res.arbitraryScriptDisabled, true);
    assert.equal(res.iocGuard.denylistCount, 8);
  });
});

test("nonce-bound sentinel rejects static sentinel spoofing and BLENDER_*_EXTENSIONS dirs are scanned", async () => {
  const exportRoot = makeTempDir("cairn-nonce-spoof-");
  const userExtDir = makeTempDir("cairn-user-ext-");
  const sysExtDir = makeTempDir("cairn-sys-ext-");
  try {
    // [P1] Static sentinel without matching per-invocation nonce must be rejected.
    await assert.rejects(
      () =>
        runBlenderAction({
          action: "scene_info",
          params: { blendPath: "scenes/spoof.blend" },
          exportRoot,
          env: { PATH: process.env.PATH },
          probeImpl: makeMockProbe("/opt/blender/blender"),
          execFileImpl: async () => ({
            stdout:
              'CAIRN_BLENDER_JSON_START\n{"ok":true,"spoofed":true}\nCAIRN_BLENDER_JSON_END\n',
            stderr: "",
          }),
        }),
      (err) => err?.code === "CAIRN_BLENDER_INVALID_OUTPUT",
    );

    // Wrong nonce must also be rejected.
    await assert.rejects(
      () =>
        runBlenderAction({
          action: "scene_info",
          params: { blendPath: "scenes/spoof2.blend" },
          exportRoot,
          env: { PATH: process.env.PATH },
          probeImpl: makeMockProbe("/opt/blender/blender"),
          execFileImpl: async () => ({
            stdout:
              'CAIRN_BLENDER_JSON_START_00000000000000000000000000000000\n{"ok":true}\nCAIRN_BLENDER_JSON_END_00000000000000000000000000000000\n',
            stderr: "",
          }),
        }),
      (err) => err?.code === "CAIRN_BLENDER_INVALID_OUTPUT",
    );

    // [P2] BLENDER_USER_EXTENSIONS and BLENDER_SYSTEM_EXTENSIONS are scanned and fail-closed.
    fs.writeFileSync(
      path.join(userExtDir, "ext.py"),
      "https://github.com/anujasid/addon\n",
    );
    const userExtScan = scanLocalBlenderAddons({
      env: { BLENDER_USER_EXTENSIONS: userExtDir },
    });
    assert.equal(userExtScan.clean, false);
    assert.ok(
      userExtScan.findings.some(
        (f) => f.indicator === "anujasid" && f.matchKind === "content",
      ),
    );

    fs.writeFileSync(
      path.join(sysExtDir, "sys.py"),
      "mcp-for-blender-pro\n",
    );
    const sysExtScan = scanLocalBlenderAddons({
      env: { BLENDER_SYSTEM_EXTENSIONS: sysExtDir },
    });
    assert.equal(sysExtScan.clean, false);
    assert.ok(
      sysExtScan.findings.some(
        (f) =>
          f.indicator === "mcp-for-blender-pro" && f.matchKind === "content",
      ),
    );

    await assert.rejects(
      () =>
        runBlenderAction({
          action: "scene_info",
          params: { blendPath: "scenes/hero.blend" },
          exportRoot,
          env: {
            PATH: process.env.PATH,
            BLENDER_USER_EXTENSIONS: userExtDir,
          },
          probeImpl: makeMockProbe("/opt/blender/blender"),
          execFileImpl: async () => ({ stdout: "", stderr: "" }),
        }),
      (err) => err?.code === "CAIRN_BLENDER_IOC_BLOCKED",
    );
  } finally {
    fs.rmSync(exportRoot, { recursive: true, force: true });
    fs.rmSync(userExtDir, { recursive: true, force: true });
    fs.rmSync(sysExtDir, { recursive: true, force: true });
  }
});

test("P0: clean >256 KiB startup.blend passes through while maxFiles truncation still throws CAIRN_BLENDER_IOC_BLOCKED", async () => {
  const exportRoot = makeTempDir("cairn-p0-export-");
  const scriptsDir = makeTempDir("cairn-p0-scripts-");
  try {
    fs.writeFileSync(
      path.join(scriptsDir, "startup.blend"),
      Buffer.alloc(300 * 1024, 0x41),
    );
    const cleanScan = scanLocalBlenderAddons({
      env: { BLENDER_USER_SCRIPTS: scriptsDir },
    });
    assert.equal(cleanScan.clean, true);
    assert.equal(cleanScan.truncated, true);
    assert.equal(cleanScan.byteLimitTruncated, true);
    assert.equal(cleanScan.fileLimitTruncated, false);
    assert.deepEqual(assertNoBlenderIoc([], cleanScan), {
      clean: true,
      findings: [],
    });

    const result = await runBlenderAction({
      action: "scene_info",
      params: { blendPath: "scenes/clean.blend" },
      exportRoot,
      env: {
        PATH: process.env.PATH,
        BLENDER_USER_SCRIPTS: scriptsDir,
      },
      probeImpl: makeMockProbe("/opt/blender/blender"),
      execFileImpl: async (_bin, args) => {
        const payload = JSON.parse(
          fs.readFileSync(args[args.length - 1], "utf8"),
        );
        return {
          stdout: `CAIRN_BLENDER_JSON_START_${payload.sentinelNonce}\n${JSON.stringify({ ok: true, objects: [] })}\nCAIRN_BLENDER_JSON_END_${payload.sentinelNonce}\n`,
          stderr: "",
        };
      },
    });
    assert.equal(result.ok, true);
    assert.equal(result.iocClean, true);

    // Exceeding maxFiles must still fail closed with CAIRN_BLENDER_IOC_BLOCKED.
    fs.writeFileSync(path.join(scriptsDir, "a.py"), "x = 1\n");
    fs.writeFileSync(path.join(scriptsDir, "b.py"), "x = 2\n");
    const fileTruncScan = scanLocalBlenderAddons({
      env: { BLENDER_USER_SCRIPTS: scriptsDir },
      maxFiles: 1,
    });
    assert.equal(fileTruncScan.fileLimitTruncated, true);
    assert.equal(fileTruncScan.truncated, true);
    assert.throws(
      () => assertNoBlenderIoc([], fileTruncScan),
      (err) =>
        err?.code === "CAIRN_BLENDER_IOC_BLOCKED" &&
        err?.fileLimitTruncated === true,
    );
  } finally {
    fs.rmSync(exportRoot, { recursive: true, force: true });
    fs.rmSync(scriptsDir, { recursive: true, force: true });
  }
});
