import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  INTERNAL_BLENDER_BRIDGE_TOKEN,
  isCopyleftLicense,
  loadBackendRegistry,
  probeBackends,
  runExternalBackend,
  validateBackendRegistry,
} from "../src/external-cli.mjs";
import {
  BLENDER_IOC_DENYLIST,
  scanLocalBlenderAddons,
} from "../src/blender-bridge.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFakeCli(dir, name, versionText = `${name} 0.1.0`) {
  const binPath = path.join(dir, name);
  fs.writeFileSync(
    binPath,
    `#!/bin/sh
if [ "$1" = "--version" ] || [ "$1" = "-version" ]; then
  echo "${versionText}"
  exit 0
fi
echo "BIN=${name} ARGS=$*"
`,
    { mode: 0o755 },
  );
  return binPath;
}

test("loadBackendRegistry loads plugins/backends.json with all 5 canonical backends", () => {
  const registry = loadBackendRegistry();
  assert.equal(registry.schemaVersion, 1);
  assert.deepEqual(Object.keys(registry.backends).sort(), [
    "blender",
    "ffmpeg",
    "hyperframes",
    "sculta",
    "tela",
  ]);
  assert.equal("forma" in registry.backends, false);
  assert.equal(registry.backends.sculta.upstreamRepo, "wrong-nebula/sculta");
  assert.deepEqual(registry.backends.sculta.previousRepos, [
    "wrong-nebula/forma",
  ]);
  assert.equal(registry.backends.sculta.envVar, "CAIRN_3D_SCULTA_BIN");
  assert.deepEqual(registry.backends.sculta.legacyEnvVars, [
    "CAIRN_3D_FORMA_BIN",
  ]);
  assert.deepEqual(registry.backends.ffmpeg.versionArgs, ["-version"]);
});

test("probeBackends resolves sculta, sculta-cli, forma, forma-cli on PATH and keeps forma alias", async () => {
  for (const binName of ["sculta", "sculta-cli", "forma", "forma-cli"]) {
    const tmp = makeTempDir(`cairn-path-${binName}-`);
    try {
      const binPath = writeFakeCli(tmp, binName, `${binName} 1.2.3`);
      const probe = await probeBackends({
        env: { PATH: `${tmp}${path.delimiter}/usr/bin${path.delimiter}/bin` },
        verifyVersion: true,
      });
      assert.equal(probe.backends.sculta.available, true);
      assert.equal(probe.backends.sculta.path, binPath);
      assert.equal(probe.backends.sculta.source, "PATH");
      assert.equal(probe.backends.sculta.version, `${binName} 1.2.3`);
      assert.equal(probe.backends.forma.aliasOf, "sculta");
      assert.equal(probe.backends.forma.path, binPath);
      assert.equal(probe.backends.forma.version, `${binName} 1.2.3`);
      assert.ok("blender" in probe.backends);
      assert.ok("tela" in probe.backends);
      assert.ok("hyperframes" in probe.backends);
      assert.ok("ffmpeg" in probe.backends);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
});

test("CAIRN_3D_SCULTA_BIN takes precedence over CAIRN_3D_FORMA_BIN and legacy var works as fallback", async () => {
  const tmp = makeTempDir("cairn-sculta-prec-");
  try {
    const scultaBin = writeFakeCli(tmp, "custom-sculta", "sculta 2.0.0");
    const formaBin = writeFakeCli(tmp, "custom-forma", "forma 1.0.0");

    const bothProbe = await probeBackends({
      env: {
        PATH: "",
        CAIRN_3D_SCULTA_BIN: scultaBin,
        CAIRN_3D_FORMA_BIN: formaBin,
      },
    });
    assert.equal(bothProbe.backends.sculta.available, true);
    assert.equal(bothProbe.backends.sculta.path, scultaBin);
    assert.equal(bothProbe.backends.sculta.source, "CAIRN_3D_SCULTA_BIN");
    assert.equal(bothProbe.backends.forma.path, scultaBin);
    assert.equal(bothProbe.backends.forma.aliasOf, "sculta");

    const legacyProbe = await probeBackends({
      env: {
        PATH: "",
        CAIRN_3D_SCULTA_BIN: "   ",
        CAIRN_3D_FORMA_BIN: formaBin,
      },
    });
    assert.equal(legacyProbe.backends.sculta.available, true);
    assert.equal(legacyProbe.backends.sculta.path, formaBin);
    assert.equal(legacyProbe.backends.sculta.source, "CAIRN_3D_FORMA_BIN");

    const invalidOverrideProbe = await probeBackends({
      env: {
        PATH: "",
        CAIRN_3D_SCULTA_BIN: "/nonexistent/sculta-missing",
        CAIRN_3D_FORMA_BIN: formaBin,
      },
    });
    assert.equal(invalidOverrideProbe.backends.sculta.available, false);
    assert.equal(
      invalidOverrideProbe.backends.sculta.source,
      "CAIRN_3D_SCULTA_BIN",
    );
    assert.ok(invalidOverrideProbe.backends.sculta.reason);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("runExternalBackend routes backend='forma' transparently to sculta and preserves fallback", async () => {
  const tmp = makeTempDir("cairn-sculta-run-");
  try {
    const scultaBin = writeFakeCli(tmp, "sculta-runner");
    const env = {
      PATH: tmp,
      HOME: tmp,
      TMPDIR: tmp,
      CAIRN_3D_SCULTA_BIN: scultaBin,
    };

    const resForma = await runExternalBackend({
      backend: "forma",
      args: ["--export", "part.glb"],
      env,
    });
    assert.equal(resForma.resolvedBackend, "sculta");
    assert.equal(resForma.fallback, false);
    assert.match(resForma.stdout, /BIN=sculta-runner ARGS=--export part\.glb/);

    const resSculta = await runExternalBackend({
      backend: "sculta",
      args: ["--check"],
      env,
    });
    assert.equal(resSculta.backendUsed, "sculta");
    assert.equal(resSculta.resolvedBackend, "sculta");
    assert.equal(resSculta.fallback, false);

    const resFallback = await runExternalBackend({
      backend: "forma",
      args: ["--export", "part.glb"],
      env: { PATH: "" },
      fallback: () => ({ ok: true, engine: "builtin-csg" }),
    });
    assert.equal(resFallback.backendUsed, "builtin-csg");
    assert.equal(resFallback.resolvedBackend, "sculta");
    assert.equal(resFallback.fallback, true);
    assert.deepEqual(resFallback.result, { ok: true, engine: "builtin-csg" });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("validateBackendRegistry fails closed with CAIRN_LICENSE_ISOLATION_VIOLATION for copyleft in builtin-mit", () => {
  for (const copyleft of [
    "GPL-3.0-or-later",
    "AGPL-3.0-only",
    "LGPL-2.1-or-later",
    "SSPL-1.0",
    "CC-BY-SA-4.0",
    "(MIT OR GPL-3.0-or-later)",
    "MIT AND GPL-2.0-only",
  ]) {
    assert.equal(isCopyleftLicense(copyleft), true);
    assert.throws(
      () =>
        validateBackendRegistry({
          schemaVersion: 1,
          backends: {
            bad: {
              license: copyleft,
              isolationMode: "builtin-mit",
            },
          },
        }),
      (err) => err?.code === "CAIRN_LICENSE_ISOLATION_VIOLATION",
    );
  }

  for (const permissive of ["MIT", "Apache-2.0", "BSD-3-Clause", "ISC"]) {
    assert.equal(isCopyleftLicense(permissive), false);
  }

  const valid = validateBackendRegistry({
    schemaVersion: 1,
    backends: {
      mitTool: { license: "MIT", isolationMode: "builtin-mit" },
      gplTool: { license: "GPL-3.0-or-later", isolationMode: "mcp-stdio" },
    },
  });
  assert.equal(valid.schemaVersion, 1);
});

test("runExternalBackend blocks arbitrary Blender scripts and blender-bridge exports remain intact", async () => {
  const tmp = makeTempDir("cairn-blender-guard-");
  try {
    const fakeBlender = writeFakeCli(tmp, "fake-blender");
    const env = {
      PATH: tmp,
      HOME: tmp,
      TMPDIR: tmp,
      CAIRN_3D_BLENDER_BIN: fakeBlender,
    };

    await assert.rejects(
      () =>
        runExternalBackend({
          backend: "blender",
          args: ["--background", "--python-expr", "import os"],
          env,
        }),
      (err) => err?.code === "CAIRN_BLENDER_ARBITRARY_SCRIPT_DISABLED",
    );

    const tokenized = await runExternalBackend({
      backend: "blender",
      args: ["--background", "--python", "worker.py"],
      env,
      internalBridgeToken: INTERNAL_BLENDER_BRIDGE_TOKEN,
    });
    assert.equal(tokenized.backendUsed, "blender");
    assert.equal(tokenized.resolvedBackend, "blender");
    assert.equal(tokenized.fallback, false);

    assert.equal(BLENDER_IOC_DENYLIST.length, 8);
    assert.equal(typeof scanLocalBlenderAddons, "function");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
