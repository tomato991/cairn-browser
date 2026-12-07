import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  detectCCompiler,
  parseArgs,
  runNativeAccelBench,
} from "./native-accel-bench.mjs";

const benchDir = dirname(fileURLToPath(import.meta.url));
const pkgDir = resolve(benchDir, "../..");
const scriptPath = join(benchDir, "native-accel-bench.mjs");

function runCli(args, envOverrides = {}) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [scriptPath, ...args], {
      cwd: pkgDir,
      env: { ...process.env, ...envOverrides },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("error", rejectRun);
    child.on("exit", (code, signal) => {
      resolveRun({ code, signal, stdout, stderr });
    });
  });
}

test("parseArgs applies defaults and validates flags", () => {
  assert.deepEqual(parseArgs(["--quick", "--json"]), {
    outPath: null,
    iterations: 3,
    quick: true,
    json: true,
  });
  assert.deepEqual(parseArgs(["--iterations", "5", "--out", "/tmp/x.json"]), {
    outPath: "/tmp/x.json",
    iterations: 5,
    quick: false,
    json: false,
  });
  assert.throws(() => parseArgs(["--iterations", "0"]), /--iterations/);
  assert.throws(() => parseArgs(["--unknown"]), /Unknown argument/);
});

test("gracefully skips when no C compiler is available on PATH", async () => {
  const emptyPathEnv = { PATH: "/nonexistent-bin-dir" };
  assert.equal(detectCCompiler(emptyPathEnv), null);

  const report = await runNativeAccelBench(
    { outPath: null, iterations: 1, quick: true, json: true },
    { env: emptyPathEnv },
  );
  assert.equal(report.status, "skipped");
  assert.equal(report.reason, "no_c_compiler");

  const cliRes = await runCli(["--quick", "--json"], emptyPathEnv);
  assert.equal(cliRes.code, 0, cliRes.stderr);
  const parsed = JSON.parse(cliRes.stdout);
  assert.equal(parsed.status, "skipped");
  assert.equal(parsed.reason, "no_c_compiler");
});

test("CLI --quick --json runs all 4 experiments, matches checksums, writes --out, and cleans temp dirs", async () => {
  const compiler = detectCCompiler();
  if (!compiler) {
    return;
  }

  const beforeTmp = new Set(
    (await readdir(tmpdir())).filter((n) =>
      n.startsWith("cairn-native-bench-"),
    ),
  );
  const outDir = await mkdtemp(join(tmpdir(), "cairn-native-out-"));
  const outPath = join(outDir, "report.json");

  try {
    const t0 = performance.now();
    const res = await runCli(["--quick", "--json", "--out", outPath]);
    const elapsedMs = performance.now() - t0;

    assert.equal(res.code, 0, `stderr=${res.stderr}`);
    assert.ok(
      elapsedMs <= 3000,
      `--quick exceeded 3s budget: ${elapsedMs.toFixed(1)}ms`,
    );

    const report = JSON.parse(res.stdout);
    const written = JSON.parse(await readFile(outPath, "utf8"));
    assert.deepEqual(written, report);

    assert.equal(report.status, "ok");
    assert.equal(report.iterations, 3);
    assert.equal(report.quick, true);
    assert.ok(["gcc", "clang", "cc"].includes(report.compiler));

    const expA = report.experiments.expA_coldCliVersion;
    assert.equal(expA.verifiedEqual, true);
    assert.ok(expA.speedupX > 0);
    assert.ok(expA.js.p50Ms > 0 && expA.c99.p50Ms > 0);

    const expB = report.experiments.expB_coldUdsPing;
    assert.equal(expB.verifiedEqual, true);
    assert.equal(expB.expectedOutput, "PONG cairn-daemon 1");
    assert.ok(expB.speedupX > 0);

    for (const sizeKey of ["128kb", "1mb"]) {
      const expC = report.experiments.expC_htmlScanner.sizes[sizeKey];
      assert.equal(expC.verifiedEqual, true);
      assert.ok(expC.tagCount > 0);
      assert.ok(expC.attrCount > 0);
      assert.ok(expC.entityCount > 0);
      assert.ok(expC.speedupX > 0);
      assert.ok(expC.js.throughputMbSec > 0 && expC.c99.throughputMbSec > 0);
    }

    for (const boxKey of ["500", "5000"]) {
      const expD = report.experiments.expD_aabbOcclusion.sizes[boxKey];
      assert.equal(expD.verifiedEqual, true);
      assert.ok(expD.occludedCount > 0);
      assert.ok(expD.speedupX > 0);
      assert.match(expD.amdahlEndToEndGainPctRange, /%/);
    }

    assert.equal(report.recommendation.length, 4);
    for (const rec of report.recommendation) {
      assert.ok(
        ["HIGH_ROI_NATIVE", "MEDIUM_ROI_OPTIONAL", "KEEP_IN_JS"].includes(
          rec.classification,
        ),
      );
    }

    const afterTmp = (await readdir(tmpdir())).filter(
      (n) => n.startsWith("cairn-native-bench-") && !beforeTmp.has(n),
    );
    assert.deepEqual(afterTmp, []);
  } finally {
    await rm(outDir, { recursive: true, force: true });
  }
});
