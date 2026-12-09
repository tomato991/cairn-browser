import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  ALLOWED_MEDIA_EXTENSIONS,
  resolveExportRoot,
  resolveSafeDirPath,
  resolveSafeExportPath,
} from "../src/path-guard.mjs";
import {
  buildMinimalEnv,
  resolveToolBinary,
  runExternalCli,
  truncateBoundedOutput,
} from "../src/external-cli.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("resolveExportRoot follows CAIRN_VIDEO_EXPORT_ROOT -> exportRoot -> cwd precedence", () => {
  const fromEnv = resolveExportRoot({
    exportRoot: "/tmp/cli-root",
    env: { CAIRN_VIDEO_EXPORT_ROOT: "/tmp/env-root" },
    cwd: "/tmp/cwd-root",
  });
  assert.equal(fromEnv, path.resolve("/tmp/env-root"));

  const fromArg = resolveExportRoot({
    exportRoot: "/tmp/cli-root",
    env: {},
    cwd: "/tmp/cwd-root",
  });
  assert.equal(fromArg, path.resolve("/tmp/cli-root"));

  const fromCwd = resolveExportRoot({
    env: {},
    cwd: "/tmp/cwd-root",
  });
  assert.equal(fromCwd, path.resolve("/tmp/cwd-root"));

  assert.throws(
    () => resolveExportRoot({ env: { CAIRN_VIDEO_EXPORT_ROOT: "/tmp/bad\0" } }),
    /Null byte/i,
  );
});

test("resolveSafeExportPath enforces extension allowlist, realpath containment, and rejects leading '-' and symlinks", () => {
  const root = makeTempDir("cairn-video-jail-");
  const outside = makeTempDir("cairn-video-outside-");
  try {
    const realRoot = fs.realpathSync(root);

    assert.equal(ALLOWED_MEDIA_EXTENSIONS.size, 13);
    for (const ext of [
      ".mp4",
      ".mkv",
      ".mov",
      ".webm",
      ".wav",
      ".aac",
      ".m4a",
      ".json",
      ".html",
      ".css",
      ".js",
      ".png",
      ".ass",
    ]) {
      const resolved = resolveSafeExportPath(root, `artifacts/sample${ext}`);
      assert.equal(resolved, path.join(realRoot, "artifacts", `sample${ext}`));
    }

    assert.throws(() => resolveSafeExportPath(root, "bad\0.mp4"), /Null byte/i);
    assert.throws(() => resolveSafeExportPath(root, "../escape.mp4"), /traversal/i);
    assert.throws(
      () => resolveSafeExportPath(root, "sub/../../escape.mp4"),
      /traversal/i,
    );
    assert.throws(() => resolveSafeExportPath(root, "/etc/passwd.json"), /Absolute/i);
    assert.throws(() => resolveSafeExportPath(root, "C:\\out.mp4"), /Absolute/i);
    assert.throws(() => resolveSafeExportPath(root, "-flag.mp4"), /Leading '-'/i);
    assert.throws(
      () => resolveSafeExportPath(root, "dir/-inject.mp4"),
      /Leading '-'/i,
    );
    assert.throws(() => resolveSafeExportPath(root, "script.mjs"), /extension/i);
    assert.throws(() => resolveSafeExportPath(root, "noext"), /extension/i);

    const symDir = path.join(root, "sym-dir");
    fs.symlinkSync(outside, symDir);
    assert.throws(
      () => resolveSafeExportPath(root, "sym-dir/out.mp4"),
      /Symlink/i,
    );

    const outsideFile = path.join(outside, "secret.mp4");
    fs.writeFileSync(outsideFile, "DATA");
    fs.symlinkSync(outsideFile, path.join(root, "sym-file.mp4"));
    assert.throws(() => resolveSafeExportPath(root, "sym-file.mp4"), /Symlink/i);

    fs.symlinkSync(
      path.join(outside, "dangling.mp4"),
      path.join(root, "sym-dangling.mp4"),
    );
    assert.throws(
      () => resolveSafeExportPath(root, "sym-dangling.mp4"),
      /Symlink/i,
    );

    assert.equal(
      resolveSafeDirPath(root, "hf/title-card"),
      path.join(realRoot, "hf", "title-card"),
    );
    assert.throws(() => resolveSafeDirPath(root, "."), /subdirectory/i);
    assert.equal(resolveSafeDirPath(root, ".", { allowRoot: true }), realRoot);
    assert.throws(() => resolveSafeDirPath(root, "-bad-dir"), /Leading '-'/i);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("external-cli strips secrets, forces HYPERFRAMES_SKIP_SKILLS=1 & telemetry off, and fails closed without npx", async () => {
  const tmp = makeTempDir("cairn-video-cli-");
  try {
    const fakeBin = path.join(tmp, "hyperframes");
    fs.writeFileSync(
      fakeBin,
      `#!/bin/sh
echo "SKIP=$HYPERFRAMES_SKIP_SKILLS TELEMETRY=$HYPERFRAMES_TELEMETRY_DISABLED SECRET=$SECRET_TOKEN"
`,
      { mode: 0o755 },
    );

    const env = {
      PATH: tmp,
      HOME: tmp,
      TMPDIR: tmp,
      LANG: "C.UTF-8",
      LC_ALL: "C.UTF-8",
      DISPLAY: ":99",
      XAUTHORITY: "/tmp/.Xauthority",
      XDG_RUNTIME_DIR: "/run/user/1000",
      HYPERFRAMES_SKIP_SKILLS: "0",
      HYPERFRAMES_TELEMETRY_DISABLED: "0",
      SECRET_TOKEN: "must-never-leak",
    };

    const childEnv = buildMinimalEnv(env);
    assert.equal("SECRET_TOKEN" in childEnv, false);
    assert.equal(childEnv.HYPERFRAMES_SKIP_SKILLS, "1");
    assert.equal(childEnv.HYPERFRAMES_TELEMETRY_DISABLED, "1");
    assert.equal(childEnv.LANG, "C.UTF-8");
    assert.equal(childEnv.DISPLAY, ":99");

    const found = resolveToolBinary("hyperframes", { env });
    assert.equal(found.available, true);
    assert.equal(found.path, fakeBin);
    assert.equal(found.source, "PATH");

    const runRes = await runExternalCli("hyperframes", ["doctor"], { env });
    assert.match(runRes.stdout, /SKIP=1 TELEMETRY=1 SECRET=/);
    assert.equal(runRes.stdout.includes("must-never-leak"), false);

    const missing = resolveToolBinary("hyperframes", {
      env: { PATH: makeTempDir("cairn-video-empty-") },
    });
    assert.equal(missing.available, false);
    assert.match(missing.reason, /npm install -g hyperframes@0\.10\.25/);

    const overrideBad = resolveToolBinary("ffmpeg", {
      env: { CAIRN_VIDEO_FFMPEG_BIN: "-bad-flag" },
    });
    assert.equal(overrideBad.available, false);
    assert.match(overrideBad.reason, /Leading '-'/);

    await assert.rejects(
      () =>
        runExternalCli("ffmpeg", ["-version"], {
          env: { PATH: tmp },
        }),
      (err) => err.code === "CAIRN_VIDEO_BINARY_UNAVAILABLE",
    );

    const truncated = truncateBoundedOutput("a".repeat(100), 25);
    assert.match(truncated, /^a{25}\n\.\.\.\[truncated 75 chars\]$/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
