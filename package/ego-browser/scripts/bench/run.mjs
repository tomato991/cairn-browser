// Benchmark runner: fixtures, isolated host, metrics, JSON/Markdown report.

import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { cpus, hostname, release, tmpdir, totalmem, type } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { startFixtures } from "./fixtures.mjs";
import { renderMarkdown } from "./report.mjs";
import { summarize, round as roundValue } from "./stats.mjs";
import { countExternalTokens } from "./tokens.mjs";

const benchDir = dirname(fileURLToPath(import.meta.url));
const pkgDir = resolve(benchDir, "../..");
const repoDir = resolve(pkgDir, "../..");
const cliPath = join(pkgDir, "dist/out/index.js");
const workerPath = join(benchDir, "worker.mjs");
const latestPath = join(benchDir, "artifacts/latest.json");
const baselinePath = join(benchDir, "baseline.json");

const scopes = ["full_page", "only_within_viewport"];
const snapshotPrefix = "snapshot.";

function log(message) {
  process.stderr.write(`[bench] ${message}\n`);
}

function fail(message) {
  log(message);
  process.exitCode = 2;
  throw new Error(message);
}

function parseArgs(argv) {
  const options = {
    only: null,
    fixtures: null,
    iterations: null,
    warmup: null,
    coldRuns: null,
    quick: false,
    out: null,
    json: false,
    updateBaseline: false,
  };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    const value = () => {
      if (index + 1 >= argv.length) throw new Error(`${arg} needs a value`);
      return argv[++index];
    };
    if (arg === "--only") options.only = value().split(",");
    else if (arg === "--fixtures") options.fixtures = value().split(",");
    else if (arg === "--iterations") options.iterations = Number(value());
    else if (arg === "--warmup") options.warmup = Number(value());
    else if (arg === "--cold-runs") options.coldRuns = Number(value());
    else if (arg === "--quick") options.quick = true;
    else if (arg === "--out") options.out = value();
    else if (arg === "--json") options.json = true;
    else if (arg === "--update-baseline") options.updateBaseline = true;
    else throw new Error(`unknown argument: ${arg}`);
  }
  if (options.quick) {
    options.iterations ??= 5;
    options.warmup ??= 1;
    options.coldRuns ??= 5;
  }
  options.iterations ??= 20;
  options.warmup ??= 3;
  options.coldRuns ??= 5;
  if (
    !Number.isInteger(options.iterations) ||
    options.iterations < 1 ||
    !Number.isInteger(options.warmup) ||
    options.warmup < 0 ||
    !Number.isInteger(options.coldRuns) ||
    options.coldRuns < 1
  )
    throw new Error("iterations and cold-runs must be positive integers");
  const known = ["startup", "ops", "tokens", "workflows"];
  for (const item of options.only ?? known)
    if (!known.includes(item)) throw new Error(`unknown --only value: ${item}`);
  options.only ??= known;
  return options;
}

function runCli(
  code,
  { env, args = ["nodejs"], timeoutMs = 15 * 60_000 } = {},
) {
  return new Promise((resolvePromise) => {
    const started = Date.now();
    const child = spawn(process.execPath, [cliPath, ...args], {
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", (error) => {
      clearTimeout(timer);
      resolvePromise({
        ok: false,
        code: null,
        stdout,
        stderr: String(error),
        ms: Date.now() - started,
      });
    });
    child.on("close", (status) => {
      clearTimeout(timer);
      resolvePromise({
        ok: status === 0 && !timedOut,
        code: status,
        stdout,
        stderr: timedOut ? `${stderr}\n[bench] CLI timed out` : stderr,
        ms: Date.now() - started,
      });
    });
    child.stdin.end(code);
  });
}

function workerPayload(stdout) {
  const line = stdout
    .split("\n")
    .filter((item) => item.startsWith("__EGO_BENCH__"))
    .at(-1);
  if (!line)
    throw new Error(`worker produced no result: ${stdout.slice(-400)}`);
  return JSON.parse(line.slice("__EGO_BENCH__".length));
}

function gitInfo() {
  const run = (...args) =>
    execFileSync("git", args, { cwd: repoDir, encoding: "utf8" }).trim();
  try {
    return {
      sha: run("rev-parse", "HEAD"),
      branch: run("rev-parse", "--abbrev-ref", "HEAD"),
      dirty: run("status", "--porcelain") !== "",
    };
  } catch {
    return { sha: "", branch: "", dirty: false };
  }
}

async function versions(env) {
  let host = "unknown";
  let chrome = "unknown";
  try {
    const pkg = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8"));
    const { HOST_VERSION } = await import(
      pathToFileURL(join(pkgDir, "dist/src/linux/host-version.js")).href
    );
    host = `${pkg.version}+host.${HOST_VERSION}`;
    const { findChrome } = await import(
      pathToFileURL(join(pkgDir, "dist/src/linux/launcher.js")).href
    );
    const executable = findChrome(env);
    if (executable)
      chrome = execFileSync(executable, ["--version"], {
        encoding: "utf8",
        timeout: 10_000,
      }).trim();
  } catch {}
  return {
    host,
    node: process.version,
    chrome,
    os: `${type()} ${release()}`,
    kernel: release(),
    cpu: cpus()[0]?.model?.trim() ?? "unknown",
    cores: cpus().length,
    memGB: Math.round(totalmem() / 1024 ** 3),
  };
}

function machineId(versionInfo) {
  return createHash("sha256")
    .update(
      `${hostname()}|${versionInfo.cpu}|${process.arch}|${versionInfo.os}`,
    )
    .digest("hex")
    .slice(0, 12);
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const errors = [];
  const startedAt = new Date().toISOString();
  const startedMs = Date.now();
  const root = await mkdtemp(join(tmpdir(), "ego-bench-"));
  const stateDir = join(root, "state");
  const ledgerDir = join(root, "ledger");
  const workspaceDir = join(root, "workspace");
  const shotDir = join(root, "shots");
  for (const dir of [stateDir, ledgerDir, workspaceDir, shotDir])
    mkdirSync(dir, { recursive: true });

  const baseEnv = {
    ...process.env,
    EGO_LINUX: "1",
    EGO_LINUX_HEADLESS: "1",
    EGO_CHROME_PROXY: "http://127.0.0.1:9",
    EGO_CHROME_PROXY_BYPASS: "127.0.0.1,localhost",
    EGO_LINUX_STATE_DIR: stateDir,
    EGO_BROWSER_STATE_DIR: ledgerDir,
    EGO_BROWSER_AGENT_WORKSPACE: workspaceDir,
    EGO_CONFIRM_ALLOW: "1",
  };
  delete baseEnv.EGO_LINUX_PORT;

  let fixtures;
  let cleaned = false;
  const cleanup = async () => {
    if (cleaned) return;
    cleaned = true;
    await runCli("", { env: baseEnv, args: ["stop"], timeoutMs: 30_000 }).catch(
      () => {},
    );
    await fixtures?.close().catch(() => {});
    if (!process.env.EGO_BENCH_KEEP)
      await rm(root, { recursive: true, force: true, maxRetries: 5 }).catch(
        () => {},
      );
    else log(`kept ${root}`);
  };
  const onSignal = () => {
    log("interrupted");
    cleanup().finally(() => process.exit(130));
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  try {
    fixtures = await startFixtures();
    const names = Object.keys(fixtures.fixtures);
    const selectedFixtures = options.fixtures
      ? names.filter((name) => options.fixtures.includes(name))
      : names;
    if (!selectedFixtures.length) fail("no fixtures selected");
    const fixtureConfig = selectedFixtures.map((name) => ({
      name,
      url: fixtures.urls[name],
      ...fixtures.meta[name],
    }));

    log(`fixtures: ${selectedFixtures.join(", ")}`);
    log("checking egress isolation ...");
    const canary = await runCli(
      `const task = await taskSpace('bench-canary');
       const page = task.page('p1');
       const result = await page.evaluate(async () => {
         const controller = new AbortController();
         const timer = setTimeout(() => controller.abort(), 2000);
         try {
           await fetch('http://bench-canary.invalid/', { signal: controller.signal, mode: 'no-cors' });
           return 'reachable';
         } catch (error) {
           return 'blocked:' + String(error && error.message || error);
         } finally {
           clearTimeout(timer);
         }
       });
       console.log(result);`,
      { env: baseEnv, timeoutMs: 60_000 },
    );
    const canaryText = canary.stdout.trim().split("\n").at(-1) ?? "";
    if (!canary.ok || canaryText === "reachable") {
      fail(
        `egress not blocked (cli=${canary.code}, result=${canaryText.slice(0, 80)}): ${canary.stderr.slice(-200)}`,
      );
    }
    log(`egress blocked: ${canaryText.slice(0, 60)}`);

    const metrics = {};
    const tokens = {};
    const workflows = {};
    let reportDiffs = {};
    let reportQuality = {};
    let hostStarted = false;
    const ensureHost = async () => {
      if (hostStarted) return;
      const round = await runCli(
        "console.log((await ego.listTaskSpaces()).taskSpaces.length)",
        { env: baseEnv, timeoutMs: 120_000 },
      );
      if (!round.ok)
        throw new Error(`could not start bench host: ${round.stderr}`);
      hostStarted = true;
    };

    if (options.only.includes("startup")) {
      log(`cold start x${options.coldRuns} ...`);
      const cold = [];
      for (let index = 0; index < options.coldRuns; index++) {
        const dir = join(root, `cold-${index}`);
        const env = {
          ...baseEnv,
          EGO_LINUX_STATE_DIR: join(dir, "state"),
          EGO_BROWSER_STATE_DIR: join(dir, "ledger"),
          EGO_BROWSER_AGENT_WORKSPACE: join(dir, "workspace"),
        };
        const round = await runCli(
          "const task = await taskSpace('bench-cold'); console.log(task.spaceId || task.id);",
          { env, timeoutMs: 120_000 },
        );
        if (!round.ok) {
          errors.push({
            stage: "cold_start",
            message: round.stderr.slice(-500),
          });
          continue;
        }
        cold.push(round.ms);
        await runCli("", { env, args: ["stop"], timeoutMs: 30_000 }).catch(
          () => {},
        );
      }
      metrics.cold_start = summarize(cold);
      log("warm CLI start x20 ...");
      await ensureHost();
      const warm = [];
      for (let index = 0; index < 20; index++) {
        const round = await runCli("console.log(1)", {
          env: baseEnv,
          timeoutMs: 60_000,
        });
        if (round.ok) warm.push(round.ms);
        else
          errors.push({
            stage: "warm_cli_start",
            message: round.stderr.slice(-300),
          });
      }
      metrics.warm_cli_start = summarize(warm);
    }

    const workerConfig = (mode, extra = {}) => ({
      mode,
      warmup: options.warmup,
      samples: options.iterations,
      shotDir,
      tokensModule: pathToFileURL(join(benchDir, "tokens.mjs")).href,
      fixtures: fixtureConfig,
      ...extra,
    });

    if (options.only.includes("ops")) {
      log(
        `ops sample: warmup=${options.warmup} iterations=${options.iterations}`,
      );
      await ensureHost();
      const round = await runCli(readFileSync(workerPath, "utf8"), {
        env: {
          ...baseEnv,
          EGO_BENCH_CONFIG: JSON.stringify(workerConfig("ops")),
        },
      });
      if (!round.ok) {
        errors.push({ stage: "ops", message: round.stderr.slice(-800) });
      } else {
        const payload = workerPayload(round.stdout);
        if (payload.error)
          errors.push({ stage: "ops", message: payload.error });
        if (payload.diffs) reportDiffs = payload.diffs;
        for (const [key, samples] of Object.entries(payload.samples ?? {})) {
          if (Array.isArray(samples)) metrics[key] = summarize(samples);
          else metrics[key] = samples;
        }
      }
    }

    if (options.only.includes("tokens")) {
      log("token measurement ...");
      await ensureHost();
      const round = await runCli(readFileSync(workerPath, "utf8"), {
        env: {
          ...baseEnv,
          EGO_BENCH_CONFIG: JSON.stringify(
            workerConfig("tokens", {
              modes: ["legacy", "full", "interactive", "text"],
            }),
          ),
        },
      });
      if (!round.ok) {
        errors.push({ stage: "tokens", message: round.stderr.slice(-800) });
      } else {
        const payload = workerPayload(round.stdout);
        if (payload.error)
          errors.push({ stage: "tokens", message: payload.error });
        for (const error of payload.errors ?? [])
          errors.push({
            stage: `tokens.${error.fixture}`,
            message: error.message,
          });
        const tokenizer = process.env.EGO_BENCH_TOKENIZER;
        for (const result of payload.results ?? []) {
          const stats = { ...result.stats };
          if (tokenizer) {
            try {
              stats.tokens_external = await countExternalTokens(
                result.text,
                tokenizer,
              );
            } catch (error) {
              errors.push({
                stage: `tokenizer.${result.fixture}.${result.scope}`,
                message: String(error?.message ?? error).slice(0, 300),
              });
            }
          }
          const scopes = (tokens[result.fixture] ??= {});
          (scopes[result.scope] ??= {})[result.mode ?? "legacy"] = stats;
        }
      }
    }

    if (options.only.includes("ops") && options.only.length === 4) {
      log("quality scenarios ...");
      const round = await runCli(readFileSync(workerPath, "utf8"), {
        env: {
          ...baseEnv,
          EGO_BENCH_CONFIG: JSON.stringify(
            workerConfig("quality", { qualityRounds: 3 }),
          ),
        },
      });
      if (!round.ok) {
        errors.push({ stage: "quality", message: round.stderr.slice(-800) });
      } else {
        const payload = workerPayload(round.stdout);
        if (payload.error)
          errors.push({ stage: "quality", message: payload.error });
        const quality = payload.quality ?? {};
        reportQuality = { ...quality, settleWaits: undefined };
        if (Array.isArray(quality.settleWaits) && quality.settleWaits.length)
          metrics["settle.waitedMs"] = summarize(quality.settleWaits);
        metrics["settle.count"] = quality.settleCount ?? 0;
        metrics["settle.timeoutRate"] = quality.settleCount
          ? quality.settleTimeout / quality.settleCount
          : 0;
        metrics["action.blocked"] = quality.blocked ?? 0;
        metrics["heal.attempt"] = quality.healAttempt ?? 0;
        metrics["heal.success"] = quality.healSuccess ?? 0;
        metrics["heal.ambiguous"] = quality.healAmbiguous ?? 0;
        metrics["heal.miss"] = quality.healMiss ?? 0;
        metrics["heal.wrongClick"] = quality.healWrongClick ?? 0;
        metrics["policy.blockedCdp"] = quality.policyCdpDenied ?? 0;
        metrics["download.total"] = quality.downloadTotal ?? 0;
        metrics["download.denied"] = quality.downloadDenied ?? 0;
        metrics["download.blockRate"] = quality.downloadTotal
          ? (quality.downloadDenied ?? 0) / quality.downloadTotal
          : 0;
        metrics["network.entries"] = quality.networkEntries ?? 0;
        metrics["network.listTokens"] = quality.networkListTokens ?? 0;
        metrics["network.bodyMs"] = quality.networkBodyMs ?? 0;
        metrics["network.bodyBytes"] = quality.networkBodyBytes ?? 0;
        metrics["network.bodyJson"] = quality.networkBodyJson ?? 0;
        if (quality.networkError) metrics["network.error"] = 1;
        if (Array.isArray(quality.policyEvalMs) && quality.policyEvalMs.length)
          metrics["policy.evalMs"] = summarize(quality.policyEvalMs);
      }
    }

    if (options.only.includes("workflows")) {
      log("workflow measurement ...");
      await ensureHost();
      const round = await runCli(readFileSync(workerPath, "utf8"), {
        env: {
          ...baseEnv,
          EGO_BENCH_CONFIG: JSON.stringify(workerConfig("workflows")),
        },
      });
      if (!round.ok) {
        errors.push({ stage: "workflows", message: round.stderr.slice(-800) });
      } else {
        const payload = workerPayload(round.stdout);
        if (payload.error)
          errors.push({ stage: "workflows", message: payload.error });
        for (const [name, workflow] of Object.entries(
          payload.workflows ?? {},
        )) {
          const missing = (workflow.details ?? []).filter((step) => step.error);
          for (const step of missing)
            errors.push({
              stage: `workflow.${name}.${step.step}`,
              message: step.error,
            });
          workflows[name] = {
            ...workflow,
            diff_potential: roundValue(workflow.diff_potential, 4),
          };
        }
      }
    }

    const versionInfo = await versions(baseEnv);
    const report = {
      schema: "ego-bench/1",
      runId: `${startedAt.replace(/[:.]/g, "-")}-${gitInfo().sha.slice(0, 7)}`,
      startedAt,
      durationMs: Date.now() - startedMs,
      status: errors.length ? "partial" : "ok",
      git: gitInfo(),
      versions: versionInfo,
      machineId: machineId(versionInfo),
      env: {
        headless: true,
        proxy: "http://127.0.0.1:9",
        egressBlocked: true,
        tokenizer: process.env.EGO_BENCH_TOKENIZER ?? null,
      },
      config: {
        iterations: options.iterations,
        warmup: options.warmup,
        coldRuns: options.coldRuns,
        quick: options.quick,
        only: options.only,
        fixtures: selectedFixtures,
        scopes,
      },
      fixtures: fixtures.fixtures,
      metrics,
      tokens,
      workflows,
      diffs: reportDiffs,
      quality: reportQuality,
      errors,
    };

    mkdirSync(dirname(latestPath), { recursive: true });
    const serialized = JSON.stringify(report, null, 2) + "\n";
    writeFileSync(latestPath, serialized);
    if (options.out && resolve(options.out) !== resolve(latestPath))
      writeFileSync(options.out, serialized);
    log(`wrote ${latestPath}`);

    if (options.updateBaseline) {
      const latency = {};
      for (const [key, value] of Object.entries(metrics))
        if (value && !value.skipped && value.median !== undefined)
          latency[key] = { median: value.median, p95: value.p95 };
      const baseline = {
        schema: "ego-bench-baseline/1",
        updatedAt: new Date().toISOString(),
        machineId: report.machineId,
        versions: report.versions,
        config: {
          iterations: options.iterations,
          warmup: options.warmup,
          coldRuns: options.coldRuns,
          fixtures: selectedFixtures,
        },
        fixtures: report.fixtures,
        tokens: report.tokens,
        latency: { [report.machineId]: latency },
      };
      writeFileSync(baselinePath, JSON.stringify(baseline, null, 2) + "\n");
      log(`wrote ${baselinePath}`);
    }

    if (options.json) process.stdout.write(serialized);
    else process.stdout.write(renderMarkdown(report) + "\n");
    if (errors.length) {
      log(`${errors.length} error(s); see errors[]`);
      process.exitCode = 1;
    }
  } catch (error) {
    if (process.exitCode !== 2) {
      log(`failed: ${error?.stack ?? error}`);
      process.exitCode = 1;
    }
  } finally {
    await cleanup();
  }
}

await main();
