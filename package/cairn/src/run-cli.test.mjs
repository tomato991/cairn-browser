import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { runMain } from "../dist/src/run.js";

const pkgRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const cliBundle = join(pkgRoot, "dist", "out", "index.js");

function makeSink() {
  let out = "";
  let err = "";
  return {
    stdout: {
      write(chunk) {
        out += String(chunk);
      },
    },
    stderr: {
      write(chunk) {
        err += String(chunk);
      },
    },
    read: () => ({ stdout: out, stderr: err }),
  };
}

test("runMain handles nodejs --sdk-path <path> and --sdk-path=<path> with external bundle", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cairn-sdk-path-"));
  try {
    const fakeSdk = join(dir, "fake-sdk.mjs");
    await writeFile(
      fakeSdk,
      `export async function runMain(options) {
  options.stdout.write("FAKE_SDK:" + (options.stdinText ?? "").trim() + "\\n");
  return 0;
}
`,
      "utf8",
    );

    const s1 = makeSink();
    const code1 = await runMain({
      argv: ["nodejs", "--sdk-path", fakeSdk],
      stdinText: "console.log('hi')",
      stdout: s1.stdout,
      stderr: s1.stderr,
    });
    assert.equal(code1, 0);
    assert.equal(s1.read().stdout, "FAKE_SDK:console.log('hi')\n");

    const s2 = makeSink();
    const code2 = await runMain({
      argv: [`--sdk-path=${fakeSdk}`],
      stdinText: "return 42;",
      stdout: s2.stdout,
      stderr: s2.stderr,
    });
    assert.equal(code2, 0);
    assert.equal(s2.read().stdout, "FAKE_SDK:return 42;\n");

    // Also verify end-to-end via the bundled CLI process.
    const proc = spawnSync(
      process.execPath,
      [cliBundle, "nodejs", "--sdk-path", fakeSdk],
      {
        input: "hello()",
        encoding: "utf8",
        env: { ...process.env, EGO_LINUX_AUTO_START: "0" },
      },
    );
    assert.equal(proc.status, 0, proc.stderr);
    assert.equal(proc.stdout, "FAKE_SDK:hello()\n");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("runMain executes inline -e / --eval without reading stdin", async () => {
  const s1 = makeSink();
  const exit1 = await runMain({
    argv: ["-e", "console.log('inline-e', 2 + 3)"],
    stdout: s1.stdout,
    stderr: s1.stderr,
  });
  assert.equal(exit1, 0);
  assert.equal(s1.read().stdout, "inline-e 5\n");

  const s2 = makeSink();
  const exit2 = await runMain({
    argv: ["nodejs", "--eval", "cliLog('eval-ok')"],
    stdout: s2.stdout,
    stderr: s2.stderr,
  });
  assert.equal(exit2, 0);
  assert.equal(s2.read().stdout, "eval-ok\n");

  const s3 = makeSink();
  const exit3 = await runMain({
    argv: ["nodejs", "--eval=console.log('eq-eval')"],
    stdout: s3.stdout,
    stderr: s3.stderr,
  });
  assert.equal(exit3, 0);
  assert.equal(s3.read().stdout, "eq-eval\n");
});

test("runMain accepts --sdk-path pointing to the bundled CLI itself", () => {
  const proc = spawnSync(
    process.execPath,
    [
      cliBundle,
      "nodejs",
      "--sdk-path",
      cliBundle,
      "-e",
      "console.log('self-ok')",
    ],
    {
      encoding: "utf8",
      env: { ...process.env, EGO_LINUX_AUTO_START: "0" },
    },
  );
  assert.equal(proc.status, 0, proc.stderr);
  assert.equal(proc.stdout, "self-ok\n");
});

test("runMain reports clear errors for missing --sdk-path value, missing file, and missing -e value", async () => {
  const sMissingVal = makeSink();
  const exitMissingVal = await runMain({
    argv: ["nodejs", "--sdk-path"],
    stdout: sMissingVal.stdout,
    stderr: sMissingVal.stderr,
  });
  assert.equal(exitMissingVal, 2);
  assert.match(sMissingVal.read().stderr, /--sdk-path requires a path/);

  const sEmptyEq = makeSink();
  const exitEmptyEq = await runMain({
    argv: ["--sdk-path="],
    stdout: sEmptyEq.stdout,
    stderr: sEmptyEq.stderr,
  });
  assert.equal(exitEmptyEq, 2);
  assert.match(sEmptyEq.read().stderr, /--sdk-path requires a path/);

  const sMissingFile = makeSink();
  const missingBundle = join(tmpdir(), "nonexistent-cairn-sdk-bundle-404.mjs");
  const exitMissingFile = await runMain({
    argv: ["nodejs", "--sdk-path", missingBundle],
    stdinText: "console.log(1)",
    stdout: sMissingFile.stdout,
    stderr: sMissingFile.stderr,
  });
  assert.equal(exitMissingFile, 1);
  assert.match(sMissingFile.read().stderr, /SDK bundle not found/);
  assert.doesNotMatch(
    sMissingFile.read().stderr,
    /unknown option.*sdk-path|unrecognized option.*sdk-path/i,
  );

  const sMissingEval = makeSink();
  const exitMissingEval = await runMain({
    argv: ["nodejs", "-e"],
    stdout: sMissingEval.stdout,
    stderr: sMissingEval.stderr,
  });
  assert.equal(exitMissingEval, 2);
  assert.match(sMissingEval.read().stderr, /-e requires a JavaScript argument/);
});

test("runMain --help omits prominent ego-browser alias branding while preserving EGO_* note and open usage", async () => {
  const sink = makeSink();
  const code = await runMain({
    argv: ["--help"],
    stdout: sink.stdout,
    stderr: sink.stderr,
  });
  assert.equal(code, 0);
  const out = sink.read().stdout;
  assert.doesNotMatch(out, /compat alias:\s*ego-browser/);
  assert.doesNotMatch(out, /remains an alias/);
  assert.match(out, /EGO_\*/);
  assert.match(out, /cairn open \[URL\] \[--browser\|--app\]/);
});

test("runMain rejects conflicting or unknown flags for cairn open with exit code 2", async () => {
  const conflict = makeSink();
  const conflictCode = await runMain({
    argv: ["open", "--browser", "--app"],
    stdout: conflict.stdout,
    stderr: conflict.stderr,
  });
  assert.equal(conflictCode, 2);
  assert.match(
    conflict.read().stderr,
    /cairn open \[URL\] \[--browser\|--app\]/,
  );
  assert.doesNotMatch(conflict.read().stderr, /compat alias:\s*ego-browser/);

  const unknown = makeSink();
  const unknownCode = await runMain({
    argv: ["open", "--unknown"],
    stdout: unknown.stdout,
    stderr: unknown.stderr,
  });
  assert.equal(unknownCode, 2);
  assert.match(
    unknown.read().stderr,
    /cairn open \[URL\] \[--browser\|--app\]/,
  );
});
