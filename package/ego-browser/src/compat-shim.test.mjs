import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const shim = fileURLToPath(
  new URL("../../cairn-compat/bin/ego-browser.mjs", import.meta.url),
);

async function makeFakeCairn(dir, body) {
  const path = join(dir, "cairn");
  await writeFile(path, body);
  await chmod(path, 0o755);
  return path;
}

function runShim(args, env) {
  return spawnSync(process.execPath, [shim, ...args], {
    encoding: "utf8",
    env: { PATH: "", ...env },
  });
}

test("the shim forwards argv and the exit code through CAIRN_BIN", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cairn-compat-"));
  try {
    const fake = await makeFakeCairn(
      dir,
      "#!/bin/sh\nprintf '%s\\n' \"fake-cairn:$*\"\nexit 7\n",
    );
    const result = runShim(["--version", "extra arg"], { CAIRN_BIN: fake });

    assert.equal(result.status, 7);
    assert.equal(result.stdout, "fake-cairn:--version extra arg\n");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the shim falls back to cairn on PATH", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cairn-compat-"));
  try {
    await makeFakeCairn(
      dir,
      "#!/bin/sh\nprintf '%s\\n' \"path-cairn:$*\"\nexit 0\n",
    );
    const result = runShim(["doctor"], { PATH: dir });

    assert.equal(result.status, 0);
    assert.equal(result.stdout, "path-cairn:doctor\n");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the shim forwards argv with spaces and special characters", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cairn-compat-"));
  try {
    const fake = await makeFakeCairn(
      dir,
      "#!/bin/sh\nprintf '%s\\n' \"args:$*\"\nexit 0\n",
    );
    const result = runShim(["arg with spaces", "x&y", "z'q"], {
      CAIRN_BIN: fake,
    });

    assert.equal(result.status, 0);
    assert.equal(result.stdout, "args:arg with spaces x&y z'q\n");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the shim refuses a cairn on PATH that resolves back to itself", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cairn-compat-"));
  try {
    await symlink(shim, join(dir, "cairn"));
    const result = runShim(["status"], { PATH: dir });

    assert.equal(result.status, 127);
    assert.match(result.stderr, /cairn CLI was not found/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the shim exits 127 with an install hint when cairn is missing", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cairn-compat-"));
  try {
    const result = runShim(["status"], { PATH: dir });
    assert.equal(result.status, 127);
    assert.match(result.stderr, /cairn CLI was not found/);
    assert.match(result.stderr, /CAIRN_BIN/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
