import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { runLiveWebBench } from "../../scripts/bench/live-web-bench.mjs";
import {
  parsePlaybookHealArgs,
  runPlaybookHeal100Bench,
} from "../../scripts/bench/playbook-heal-100-bench.mjs";

const testDir = dirname(fileURLToPath(import.meta.url));
const pkgDir = resolve(testDir, "../..");
const benchScriptPath = join(
  pkgDir,
  "scripts/bench/playbook-heal-100-bench.mjs",
);

function runBenchSubprocess(args) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [benchScriptPath, ...args], {
      cwd: pkgDir,
      env: { ...process.env },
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

test("parsePlaybookHealArgs parses defaults and validates flags", () => {
  const defaults = parsePlaybookHealArgs([]);
  assert.equal(defaults.runs, 100);
  assert.equal(defaults.trigger, "401");
  assert.equal(defaults.out, null);

  const custom = parsePlaybookHealArgs([
    "--runs",
    "20",
    "--trigger",
    "schema_drift",
    "--out",
    "scripts/bench/artifacts/test.json",
  ]);
  assert.equal(custom.runs, 20);
  assert.equal(custom.trigger, "schema_drift");
  assert.ok(custom.out.endsWith("scripts/bench/artifacts/test.json"));

  assert.throws(
    () => parsePlaybookHealArgs(["--trigger", "unknown"]),
    /Unsupported --trigger/,
  );
});

test("100-run self-healing playbook benchmark emits valid metrics without host path leaks", async () => {
  const beforeTmp = new Set(
    (await readdir(tmpdir())).filter((name) =>
      name.startsWith("cairn-pb-heal-bench-"),
    ),
  );
  const workDir = await mkdtemp(join(tmpdir(), "cairn-pb-heal-test-"));
  const outPath = join(workDir, "playbook-heal-100.json");

  try {
    const res = await runBenchSubprocess(["--out", outPath]);
    assert.equal(res.code, 0, `stderr=${res.stderr}`);

    const rawJson = await readFile(outPath, "utf8");
    assert.equal(
      rawJson.includes("/home/"),
      false,
      "JSON artifact must not leak /home/ paths",
    );
    assert.equal(
      rawJson.includes("/tmp/"),
      false,
      "JSON artifact must not leak /tmp/ paths",
    );

    const report = JSON.parse(rawJson);
    assert.deepEqual(report, JSON.parse(res.stdout));

    assert.equal(report.totalRuns, 100);
    assert.equal(report.phases.coldRecord.runs, 1);
    assert.equal(report.phases.warmPreHeal.runs, 49);
    assert.equal(report.phases.autoHeal.runs, 1);
    assert.equal(report.phases.warmPostHeal.runs, 49);
    assert.equal(report.warmHits, 98);
    assert.equal(report.heals, 1);

    assert.equal(report.zeroPlaintextVerified, true);
    assert.equal(report.storePermsVerified, true);
    assert.equal(report.schemaDriftVerified, true);
    assert.equal(report.auth401Verified, true);

    assert.ok(
      report.healRecoveryMs > 0 && Number.isFinite(report.healRecoveryMs),
      `Invalid healRecoveryMs: ${report.healRecoveryMs}`,
    );
    assert.ok(
      report.amortizedSpeedup >= 5,
      `Expected amortizedSpeedup >= 5, got ${report.amortizedSpeedup}`,
    );
    assert.ok(report.warmSpeedup > report.amortizedSpeedup);
    assert.ok(report.tokensSavedTotal > 0);
    assert.ok(report.tokensSavedPct > 0 && report.tokensSavedPct < 100);
    assert.ok(report.p50Ms > 0 && report.p95Ms >= report.p50Ms);
    assert.ok(report.totalLatencyMs > 0);

    assert.deepEqual(
      report.sampledCurve.map((p) => p.run),
      [1, 2, 10, 25, 50, 51, 52, 75, 100],
    );
    assert.equal(report.storeStats.version, 2);
    assert.equal(report.storeStats.healCount, 1);
    assert.equal(report.storeStats.stats.runs, 100);
    assert.equal(report.storeStats.stats.fastHits, 98);
    assert.equal(report.secondaryVerification.verified, true);
    assert.equal(report.secondaryVerification.healReason, "schema_drift");

    const afterTmp = (await readdir(tmpdir())).filter(
      (name) => name.startsWith("cairn-pb-heal-bench-") && !beforeTmp.has(name),
    );
    assert.deepEqual(afterTmp, []);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test("playbook heal benchmark supports primary --trigger schema_drift mode", async () => {
  const report = await runPlaybookHeal100Bench({
    runs: 10,
    trigger: "schema_drift",
  });
  assert.equal(report.trigger, "schema_drift");
  assert.equal(report.totalRuns, 10);
  assert.equal(report.phases.coldRecord.runs, 1);
  assert.equal(report.phases.warmPreHeal.runs, 4);
  assert.equal(report.phases.autoHeal.runs, 1);
  assert.equal(report.phases.warmPostHeal.runs, 4);
  assert.equal(report.warmHits, 8);
  assert.equal(report.heals, 1);
  assert.equal(report.schemaDriftVerified, true);
  assert.equal(report.auth401Verified, true);
  assert.equal(report.secondaryVerification.healReason, "http_auth_401");
});

test("live-web-bench classifies empty_dom and HTTP 200 waf_challenge interstitials honestly", async () => {
  const mockFetch = async (url) => {
    if (url.includes("/empty-spa")) {
      return new Response(
        `<!doctype html><html><head><title>Empty SPA</title></head><body><div id="app"></div><script>window.__boot = true;</script></body></html>`,
        { status: 200, headers: { "content-type": "text/html" } },
      );
    }
    if (url.includes("/interstitial-200")) {
      return new Response(
        `<!doctype html><html><head><title>Just a moment...</title></head><body><div>Checking your browser before accessing...</div></body></html>`,
        { status: 200, headers: { "content-type": "text/html" } },
      );
    }
    return new Response(
      `<!doctype html><html><head><title>Docs</title></head><body><main><h1>Valid Page</h1><p>Readable body text</p></main></body></html>`,
      { status: 200, headers: { "content-type": "text/html" } },
    );
  };

  const report = await runLiveWebBench({
    noChrome: true,
    timeoutMs: 2500,
    preflightResult: {
      checked: true,
      reachable: true,
      simulated: true,
      probes: [],
    },
    fetchImpl: mockFetch,
    urls: [
      { id: "valid-doc", category: "docs", url: "https://mock.example/doc" },
      {
        id: "empty-dom-spa",
        category: "registry",
        url: "https://mock.example/empty-spa",
      },
      {
        id: "bot-interstitial",
        category: "spa",
        url: "https://mock.example/interstitial-200",
      },
    ],
  });

  assert.equal(report.counts.total, 3);
  assert.equal(report.counts.succeeded, 1);
  assert.equal(report.counts.ok, 1);
  assert.equal(report.counts.escalated_ok, 0);
  assert.equal(report.counts.empty_dom, 1);
  assert.equal(report.counts.waf_or_challenge, 1);

  const byId = Object.fromEntries(report.results.map((r) => [r.id, r]));
  assert.equal(byId["valid-doc"].outcome, "ok");
  assert.equal(byId["empty-dom-spa"].outcome, "empty_dom");
  assert.equal(byId["empty-dom-spa"].nodeCount, 0);
  assert.equal(byId["empty-dom-spa"].estimatedTokens, 0);
  assert.equal(byId["bot-interstitial"].outcome, "waf_or_challenge");
  assert.match(byId["bot-interstitial"].error ?? "", /skipped without bypass/);
});
