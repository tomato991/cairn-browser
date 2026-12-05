import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_LLM_MODEL,
  DEFAULT_LLM_URL,
  computeVisionFormulaTokens,
  createStdioMcpClient,
  parseMatrixBenchArgs,
  runMatrixBench,
  sanitizeReportPaths,
} from "../../scripts/bench/matrix-harness-bench.mjs";

const testDir = dirname(fileURLToPath(import.meta.url));
const pkgDir = resolve(testDir, "../..");
const benchScriptPath = join(pkgDir, "scripts/bench/matrix-harness-bench.mjs");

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

test("parseMatrixBenchArgs parses defaults, flags, and rejects invalid values", () => {
  const defaults = parseMatrixBenchArgs([]);
  assert.equal(defaults.iterations, 5);
  assert.equal(defaults.repeat, 20);
  assert.equal(defaults.withLlm, false);
  assert.equal(defaults.llmUrl, DEFAULT_LLM_URL);
  assert.equal(defaults.llmModel, DEFAULT_LLM_MODEL);
  assert.equal(defaults.noMcp, false);
  assert.equal(defaults.noPlaywright, false);
  assert.equal(defaults.out, null);

  const parsed = parseMatrixBenchArgs([
    "--iterations",
    "3",
    "--repeat=10",
    "--with-llm",
    "--llm-url",
    "http://127.0.0.1:9999/v1/chat/completions",
    "--llm-model",
    "test-model",
    "--no-mcp",
    "--no-playwright",
    "--out",
    "scripts/bench/artifacts/matrix-test.json",
  ]);
  assert.equal(parsed.iterations, 3);
  assert.equal(parsed.repeat, 10);
  assert.equal(parsed.withLlm, true);
  assert.equal(parsed.llmUrl, "http://127.0.0.1:9999/v1/chat/completions");
  assert.equal(parsed.llmModel, "test-model");
  assert.equal(parsed.noMcp, true);
  assert.equal(parsed.noPlaywright, true);
  assert.ok(parsed.out.endsWith("scripts/bench/artifacts/matrix-test.json"));

  assert.throws(
    () => parseMatrixBenchArgs(["--iterations", "0"]),
    /Invalid --iterations/,
  );
  assert.throws(
    () => parseMatrixBenchArgs(["--repeat", "1"]),
    /Invalid --repeat/,
  );
  assert.throws(
    () => parseMatrixBenchArgs(["--bogus-flag"]),
    /Unknown argument/,
  );
});

test("sanitizeReportPaths redacts host paths while preserving model IDs", () => {
  const input = {
    model: "/models/Qwen3.5-4B-RLVR-v3.2.2-Soup-Q4_K_M.gguf",
    err: "failed reading /home/alice/project/secret.txt and /tmp/scratch-123/out.json",
    nested: ["/Users/bob/Desktop/a.png"],
  };
  const sanitized = sanitizeReportPaths(input);
  assert.equal(
    sanitized.model,
    "/models/Qwen3.5-4B-RLVR-v3.2.2-Soup-Q4_K_M.gguf",
  );
  assert.equal(sanitized.err.includes("/home/"), false);
  assert.equal(sanitized.err.includes("/tmp/"), false);
  assert.equal(sanitized.nested[0].includes("/Users/"), false);
});

test("computeVisionFormulaTokens computes documented OpenAI and Anthropic tile counts", () => {
  const tokens = computeVisionFormulaTokens(1280, 720);
  assert.equal(tokens.viewport, "1280x720");
  assert.equal(tokens.openaiTileCount, 6);
  assert.equal(tokens.openaiHighDetailTokens, 1105);
  assert.equal(tokens.anthropicTokens, 1229);
});

test("createStdioMcpClient exchanges initialize, tools/list, and tools/call over stdio JSON-RPC", async () => {
  const serverScript = `
    let buf = "";
    process.stdin.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let nl;
      while ((nl = buf.indexOf("\\n")) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { serverInfo: { name: "mock-mcp", version: "0.1.0" } } }) + "\\n");
        } else if (msg.method === "tools/list") {
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "browser_snapshot" }] } }) + "\\n");
        } else if (msg.method === "tools/call") {
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "ok:" + msg.params.name }] } }) + "\\n");
        }
      }
    });
  `;
  const client = await createStdioMcpClient({
    command: process.execPath,
    args: ["-e", serverScript],
    timeoutMs: 5000,
  });
  try {
    assert.equal(client.serverInfo?.name, "mock-mcp");
    const tools = await client.listTools();
    assert.equal(tools.tools[0].name, "browser_snapshot");
    const res = await client.callTool("browser_snapshot", {});
    assert.equal(res.content[0].text, "ok:browser_snapshot");
  } finally {
    await client.close();
  }
});

test("runMatrixBench executes deterministic local Group A/B/C harness without host path leaks", async () => {
  const beforeTmp = new Set(
    (await readdir(tmpdir())).filter(
      (name) =>
        name.startsWith("cairn-matrix-pb-") ||
        name.startsWith("cairn-mcp-bench-"),
    ),
  );
  const workDir = await mkdtemp(join(tmpdir(), "cairn-matrix-test-"));
  const outPath = join(workDir, "matrix-report.json");

  try {
    const proc = await runBenchSubprocess([
      "--iterations",
      "2",
      "--repeat",
      "4",
      "--no-mcp",
      "--no-playwright",
      "--no-lightpanda",
      "--out",
      outPath,
    ]);
    assert.equal(proc.code, 0, `stderr=${proc.stderr}`);

    const rawJson = await readFile(outPath, "utf8");
    assert.equal(
      rawJson.includes("/home/"),
      false,
      "Must not leak /home/ paths",
    );
    assert.equal(rawJson.includes("/tmp/"), false, "Must not leak /tmp/ paths");

    const report = JSON.parse(rawJson);
    assert.deepEqual(report, JSON.parse(proc.stdout));

    assert.equal(report.environment, "self_contained_local_http");
    assert.equal(report.groupA_runtime.cairnTier0FastHttp.status, "ok");
    assert.equal(report.groupA_runtime.cairnTier1WorkerSpa.status, "ok");
    assert.equal(report.groupA_runtime.cairnHybridRouter.status, "ok");
    assert.equal(report.groupA_runtime.playwrightChromiumRaw.status, "skipped");
    assert.equal(report.groupA_runtime.lightpanda.status, "skipped");
    assert.equal(report.groupA_runtime.lightpanda.reason, "flag_no_lightpanda");
    assert.equal(report.groupB_cognitive.lightpanda.status, "skipped");
    assert.ok(
      report.groupA_runtime.cairnTier0FastHttp.coldNavigation.p50Ms > 0,
    );
    assert.ok(report.groupA_runtime.cairnTier1WorkerSpa.cowFork.p50Ms >= 0);

    const cog = report.groupB_cognitive.cairnV1_3;
    assert.equal(cog.status, "ok");
    assert.ok(cog.snapshotTokens.firstTurnTokens > 0);
    assert.equal(cog.cowRollback.originMutationsLeaked, 0);
    assert.equal(cog.playbookAmortization.repeat, 4);
    assert.equal(cog.playbookAmortization.warmHits, 3);
    assert.equal(cog.playbookAmortization.zeroPlaintextVerified, true);
    assert.equal(cog.playbookAmortization.storePerms0600Verified, true);
    assert.equal(cog.covertInjectionGate.blockRatePct, 100);
    assert.equal(cog.covertInjectionGate.leakedCount, 0);

    assert.equal(report.groupB_cognitive.playwrightMcp.status, "skipped");
    assert.equal(
      report.groupC_vision_transport.visionCuaReference.transportKind,
      "pixel_transport_reference",
    );
    assert.equal(
      report.groupC_vision_transport.visionCuaReference.accuracyClaim,
      null,
    );
    assert.equal(report.closedLoopLlm.status, "skipped");
    assert.equal(report.comparisonSummary.cairnCovertBlockRatePct, 100);
    assert.equal(typeof report.versions.cairn, "string");
    assert.ok(report.versions.cairn.length > 0);
    assert.equal(report.versions.node, process.version);
    assert.ok("cairnCommit" in report.versions);
    assert.ok("chrome" in report.versions);
    assert.ok("playwrightMcpServer" in report.versions);
    assert.ok("pythonPlaywright" in report.versions);
    assert.ok("chromium" in report.versions);
    assert.ok("lightpanda" in report.versions);
    assert.ok("llmModel" in report.versions);
    assert.equal(typeof report.versions.system, "object");
    assert.ok(report.versions.system.osDistro.length > 0);
    assert.ok(report.versions.system.cpuThreads > 0);
    assert.ok(report.versions.system.ramGb > 0);

    const directReport = await runMatrixBench({
      iterations: 2,
      repeat: 3,
      noMcp: true,
      noPlaywright: true,
      noLightpanda: true,
    });
    assert.equal(
      directReport.groupB_cognitive.cairnV1_3.playbookAmortization.warmHits,
      2,
    );

    const afterTmp = (await readdir(tmpdir())).filter(
      (name) =>
        (name.startsWith("cairn-matrix-pb-") ||
          name.startsWith("cairn-mcp-bench-")) &&
        !beforeTmp.has(name),
    );
    assert.deepEqual(afterTmp, []);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});
