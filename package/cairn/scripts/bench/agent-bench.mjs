// Cairn 0.4.0 Agent-OS quantified benchmark runner.
// Compares `ego_lite_legacy` vs `cairn_030` vs `cairn_040_agent_os` across
// 6 real-Chrome scenarios (`S1..S6`) using isolated temp Chrome host state.

import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { cpus, hostname, release, tmpdir, totalmem, type } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { startAgentFixtures } from "./agent-fixtures.mjs";
import { round as roundValue } from "./stats.mjs";
import { estimateTokens } from "./tokens.mjs";

const benchDir = dirname(fileURLToPath(import.meta.url));
const pkgDir = resolve(benchDir, "../..");
const repoDir = resolve(pkgDir, "../..");
const cliPath = join(pkgDir, "dist/out/index.js");
const defaultOutPath = join(benchDir, "artifacts/agent-bench-latest.json");

function log(message) {
  process.stderr.write(`[agent-bench] ${message}\n`);
}

export function parseAgentBenchArgs(argv) {
  const options = {
    out: defaultOutPath,
    json: false,
    scenarios: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const nextVal = () => {
      if (i + 1 >= argv.length) throw new Error(`${arg} needs a value`);
      return argv[++i];
    };
    if (arg === "--out") options.out = resolve(nextVal());
    else if (arg === "--json") options.json = true;
    else if (arg === "--scenarios") options.scenarios = nextVal().split(",");
    else throw new Error(`unknown argument: ${arg}`);
  }
  return options;
}

export function measurePayloadTokens(payload) {
  const text =
    typeof payload === "string" ? payload : JSON.stringify(payload ?? "");
  const bytes = Buffer.byteLength(text, "utf8");
  return {
    chars: [...text].length,
    bytes,
    tokens_v1: estimateTokens(text),
    tokens_b4: Math.ceil(bytes / 4),
  };
}

export function safeRatio(numerator, denominator) {
  if (
    !Number.isFinite(numerator) ||
    !Number.isFinite(denominator) ||
    denominator <= 0
  ) {
    return null;
  }
  return roundValue(numerator / denominator, 2);
}

export function computeScenarioComparison(baselineTier, candidateTier) {
  const turnReductionX = safeRatio(baselineTier.turns, candidateTier.turns);
  const tokenReductionX = safeRatio(
    baselineTier.tokens_v1,
    candidateTier.tokens_v1,
  );
  const wallSpeedupX = safeRatio(baselineTier.wall_ms, candidateTier.wall_ms);
  const efficiencyIndex =
    turnReductionX !== null && tokenReductionX !== null
      ? roundValue(turnReductionX * tokenReductionX, 2)
      : null;
  return {
    turnReductionX,
    tokenReductionX,
    wallSpeedupX,
    efficiencyIndex,
    efficiencyFormula:
      "turnReductionX * tokenReductionX (composite turns x tokens multiplier)",
  };
}

export function computeOverallSummary(scenarios) {
  const tierNames = ["ego_lite_legacy", "cairn_030", "cairn_040_agent_os"];
  const totals = {};
  for (const tier of tierNames) {
    let turns = 0;
    let tokens_v1 = 0;
    let tokens_b4 = 0;
    let wall_ms = 0;
    let accSum = 0;
    let accCount = 0;
    for (const sc of scenarios) {
      const m = sc.tiers[tier];
      if (!m) continue;
      turns += m.turns;
      tokens_v1 += m.tokens_v1;
      tokens_b4 += m.tokens_b4;
      wall_ms += m.wall_ms;
      if (typeof m.quality?.itemsAccuracyPct === "number") {
        accSum += m.quality.itemsAccuracyPct;
        accCount += 1;
      }
    }
    totals[tier] = {
      turns,
      tokens_v1,
      tokens_b4,
      wall_ms: roundValue(wall_ms, 1),
      avgItemsAccuracyPct:
        accCount > 0 ? roundValue(accSum / accCount, 1) : null,
    };
  }
  return {
    totals,
    vs_ego_lite_legacy: computeScenarioComparison(
      totals.ego_lite_legacy,
      totals.cairn_040_agent_os,
    ),
    vs_cairn_030: computeScenarioComparison(
      totals.cairn_030,
      totals.cairn_040_agent_os,
    ),
  };
}

export function renderAgentBenchMarkdown(report) {
  const lines = [
    `# Cairn 0.4.0 Agent-OS Benchmark (${report.runId})`,
    "",
    `- host: ${report.versions?.host} | node: ${report.versions?.node} | chrome: ${report.versions?.chrome}`,
    `- efficiencyIndex note: composite multiplier \`turnReductionX * tokenReductionX\` (turns x tokens saved)`,
    "",
    "| Scenario | Tier | Turns | tokens_v1 | tokens_b4 | Wall (ms) | Accuracy | Key Signals |",
    "| --- | --- | ---: | ---: | ---: | ---: | ---: | --- |",
  ];
  for (const sc of report.scenarios) {
    for (const tier of ["ego_lite_legacy", "cairn_030", "cairn_040_agent_os"]) {
      const m = sc.tiers[tier];
      if (!m) continue;
      const q = m.quality ?? {};
      const acc =
        typeof q.itemsAccuracyPct === "number" ? `${q.itemsAccuracyPct}%` : "-";
      const signals = [];
      if (q.obstacleHandled !== undefined)
        signals.push(`obs:${q.obstacleHandled}`);
      if (q.promptInjectionFlagged !== undefined)
        signals.push(`inj:${q.promptInjectionFlagged}`);
      if (q.humanGateDetected !== undefined)
        signals.push(`gate:${q.humanGateDetected}`);
      if (q.loopDetected !== undefined) signals.push(`loop:${q.loopDetected}`);
      lines.push(
        `| ${sc.id} | ${tier} | ${m.turns} | ${m.tokens_v1} | ${m.tokens_b4} | ${roundValue(m.wall_ms, 1)} | ${acc} | ${signals.join(", ") || "-"} |`,
      );
    }
  }
  const ov = report.overall;
  lines.push("");
  lines.push("## Overall Composite");
  lines.push("");
  lines.push(
    "| Comparison | Turn Reduction | Token Reduction | Wall Speedup | Efficiency Index (turns x tokens) |",
  );
  lines.push("| --- | ---: | ---: | ---: | ---: |");
  for (const [label, cmp] of [
    ["0.4.0 vs ego-lite legacy", ov.vs_ego_lite_legacy],
    ["0.4.0 vs Cairn 0.3.0", ov.vs_cairn_030],
  ]) {
    lines.push(
      `| ${label} | ${cmp.turnReductionX}x | ${cmp.tokenReductionX}x | ${cmp.wallSpeedupX}x | ${cmp.efficiencyIndex}x |`,
    );
  }
  return lines.join("\n");
}

function runCli(
  code,
  { env, args = ["nodejs"], timeoutMs = 10 * 60_000 } = {},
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
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    child.on("error", (err) => {
      clearTimeout(timer);
      resolvePromise({
        ok: false,
        code: null,
        stdout,
        stderr: String(err),
        ms: Date.now() - started,
      });
    });
    child.on("close", (status) => {
      clearTimeout(timer);
      resolvePromise({
        ok: status === 0 && !timedOut,
        code: status,
        stdout,
        stderr: timedOut ? `${stderr}\n[agent-bench] CLI timed out` : stderr,
        ms: Date.now() - started,
      });
    });
    child.stdin.end(code);
  });
}

function buildWorkerCode() {
  return `
const config = JSON.parse(process.env.CAIRN_AGENT_BENCH_CONFIG || "{}");
const tokensMod = await import(config.tokensModule);
const senseMod = await import(config.agentOsUrls.sense);
const extractMod = await import(config.agentOsUrls.extract);
const apiMod = await import(config.agentOsUrls.apiDiscover);
const intentMod = await import(config.agentOsUrls.intentAct);
const playbooksMod = await import(config.agentOsUrls.playbooks);
const diagnoseMod = await import(config.agentOsUrls.diagnose);
const parallelMod = await import(config.agentOsUrls.parallel);

function measure(payload) {
  const text = typeof payload === "string" ? payload : JSON.stringify(payload ?? "");
  const bytes = Buffer.byteLength(text, "utf8");
  return {
    tokens_v1: tokensMod.estimateTokens(text),
    tokens_b4: Math.ceil(bytes / 4),
  };
}

function toBridge(page) {
  return {
    url: () => page.url(),
    title: () => page.title(),
    goto: (url, opts) => page.goto(url, opts),
    evaluate: (expression, arg) => {
      if (typeof expression === "string" && arg !== undefined) {
        return page.evaluate(\`(\${expression})(\${JSON.stringify(arg)})\`);
      }
      return arg !== undefined ? page.evaluate(expression, arg) : page.evaluate(expression);
    },
    snapshot: (opts = {}) => {
      const mapped = { ...opts };
      if (mapped.mode === "compact") mapped.mode = "interactive";
      return page.snapshot(mapped);
    },
    click: (target, opts) => page.click(target, opts),
    dblclick: (target, opts) => page.dblclick(target, opts),
    hover: (target, opts) => page.hover(target, opts),
    fill: (target, value, opts) => page.fill(target, value, opts),
    selectOption: (target, value, opts) => page.selectOption(target, value, opts),
    press: (target, key, opts) => page.press(target, key, opts),
    focus: (target, opts) => page.focus(target, opts),
    type: (target, text, opts) => page.type(target, text, opts),
    scroll: async (_target, opts = {}) => {
      const amt = Number(opts?.amount ?? 400);
      const dy = opts?.direction === "up" ? -amt : amt;
      return page.evaluate(\`window.scrollBy(0, \${dy})\`);
    },
    waitForSettle: (opts = {}) =>
      typeof page.settle === "function"
        ? page.settle({
            ...(opts?.quietMs !== undefined ? { quietMs: opts.quietMs } : {}),
            ...(opts?.maxMs !== undefined
              ? { maxMs: opts.maxMs }
              : opts?.timeoutMs !== undefined
                ? { maxMs: opts.timeoutMs }
                : {}),
          })
        : page.waitForTimeout(opts?.quietMs ?? 150),
    waitForURL: (pattern, opts = {}) =>
      page.waitForURL(
        pattern,
        opts?.timeoutMs !== undefined && opts?.timeout === undefined
          ? { timeout: opts.timeoutMs }
          : opts,
      ),
    waitForSelector: (selector, opts = {}) =>
      page.waitForSelector(
        selector,
        opts?.timeoutMs !== undefined && opts?.timeout === undefined
          ? { timeout: opts.timeoutMs }
          : opts,
      ),
    waitForNetworkResponse: (pattern, opts = {}) =>
      page.waitForNetworkResponse(
        pattern,
        opts?.timeoutMs !== undefined && opts?.timeout === undefined
          ? { timeout: opts.timeoutMs }
          : opts,
      ),
    network: (opts = {}) => {
      const mapped = {};
      if (opts?.since !== undefined) mapped.since = opts.since;
      if (opts?.includeNoise !== undefined) {
        mapped.filter = { includeNoise: opts.includeNoise };
      }
      return page.network(mapped);
    },
    responseBody: (id, opts) => page.responseBody(id, opts),
  };
}

async function callSense(page, bridge, opts) {
  if (typeof page.sense === "function") return page.sense(opts);
  return senseMod.sensePage(bridge, {
    ...opts,
    dismissFn: (b) => intentMod.dismissObstacles(b),
  });
}

async function callExtract(page, bridge, opts) {
  if (typeof page.extract === "function") return page.extract(opts);
  return extractMod.extractStructured(bridge, opts);
}

async function callSmartFill(page, bridge, opts) {
  if (typeof page.smartFill === "function") return page.smartFill(opts);
  return intentMod.smartFill(bridge, opts);
}

async function callQueryApi(page, bridge, opts) {
  if (typeof page.queryApi === "function") return page.queryApi(opts);
  return apiMod.queryApi(bridge, opts);
}

async function callDiagnose(page, bridge, opts) {
  if (typeof page.diagnose === "function") return page.diagnose(opts);
  return diagnoseMod.diagnosePage(bridge, opts);
}

async function withFreshPage(task, fn) {
  const page = await task.newPage();
  try {
    return await fn(page, toBridge(page));
  } finally {
    await page.close().catch(() => {});
  }
}

function addTokens(acc, payload) {
  const m = measure(payload);
  acc.tokens_v1 += m.tokens_v1;
  acc.tokens_b4 += m.tokens_b4;
}

const task = await taskSpace("cairn-agent-bench");
ego.useTaskSpace(task.spaceId);
const urls = config.urls;
const selected = new Set(config.scenarios || ["S1", "S2", "S3", "S4", "S5", "S6"]);
const scenarios = [];

// S1: 5-page catalog with cookie banner + 60 items
if (selected.has("S1")) {
  const legacy = await withFreshPage(task, async (page) => {
    const t0 = performance.now();
    const acc = { tokens_v1: 0, tokens_b4: 0 };
    await page.goto(urls.S1_catalog);
    addTokens(acc, await page.snapshot({ scope: "full_page" })); // turn 1: sees banner
    await page.click("#cookie-accept");
    let snap = await page.snapshot({ scope: "full_page" }); // turn 2: page 1
    addTokens(acc, snap);
    let rowsSeen = (snap.match(/ITEM-\\d{3}/g) || []).length;
    for (let p = 2; p <= 5; p += 1) {
      await page.click("#catalog-next");
      snap = await page.snapshot({ scope: "full_page" }); // turns 3..6
      addTokens(acc, snap);
      rowsSeen += (snap.match(/ITEM-\\d{3}/g) || []).length;
    }
    return {
      turns: 6,
      ...acc,
      wall_ms: performance.now() - t0,
      quality: { itemsAccuracyPct: Math.min(100, Math.round((rowsSeen / 60) * 100)), obstacleHandled: true },
    };
  });

  const cairn030 = await withFreshPage(task, async (page) => {
    const t0 = performance.now();
    const acc = { tokens_v1: 0, tokens_b4: 0 };
    const seenIds = new Set();
    const recordIds = (text) => {
      for (const m of String(text || "").match(/CAT-\\d+/g) || []) seenIds.add(m);
    };
    await page.goto(urls.S1_catalog);
    const s1 = await page.snapshotDiff({ mode: "full", scope: "full_page" }); // turn 1
    addTokens(acc, s1.text);
    recordIds(s1.text);
    await page.click("#cookie-accept");
    const s2 = await page.snapshotDiff({ mode: "full", scope: "full_page" }); // turn 2
    addTokens(acc, s2.text);
    recordIds(s2.text);
    for (let p = 2; p <= 5; p += 1) {
      await page.click("#catalog-next");
      const sp = await page.snapshotDiff({ mode: "full", scope: "full_page" }); // turns 3..6
      addTokens(acc, sp.text);
      recordIds(sp.text);
    }
    return {
      turns: 6,
      ...acc,
      wall_ms: performance.now() - t0,
      quality: { itemsAccuracyPct: Math.min(100, Math.round((seenIds.size / 60) * 100)), obstacleHandled: true },
    };
  });

  const cairn040 = await withFreshPage(task, async (page, bridge) => {
    const t0 = performance.now();
    const acc = { tokens_v1: 0, tokens_b4: 0 };
    await page.goto(urls.S1_catalog);
    const sensed = await callSense(page, bridge, { profile: "lite", autoDismiss: true }); // turn 1
    addTokens(acc, sensed.digest);
    const extracted = await callExtract(page, bridge, {
      mode: "table",
      maxItems: 60,
      dedupeBy: "id",
      paginate: { maxPages: 5, maxItems: 60, settleMs: 60 },
    }); // turn 2
    addTokens(acc, extracted.items ?? []);
    const count = extracted.items?.length ?? 0;
    return {
      turns: 2,
      ...acc,
      wall_ms: performance.now() - t0,
      quality: {
        itemsAccuracyPct: Math.round((count / 60) * 100),
        obstacleHandled: sensed.dismissedObstacles.length > 0,
      },
    };
  });

  scenarios.push({
    id: "S1",
    name: "Paginated Catalog (5 pages, 60 items, cookie banner)",
    tiers: { ego_lite_legacy: legacy, cairn_030: cairn030, cairn_040_agent_os: cairn040 },
  });
}

// S2: Client-rendered SPA (150 decorative DOM nodes + /api/v1/orders + beacon noise)
if (selected.has("S2")) {
  const legacy = await withFreshPage(task, async (page) => {
    const t0 = performance.now();
    const acc = { tokens_v1: 0, tokens_b4: 0 };
    await page.goto(urls.S2_spa_dashboard);
    await page.waitForFunction("window.__spaReady === true", undefined, { timeout: 5000 });
    const snap = await page.snapshot({ scope: "full_page" }); // turn 1
    addTokens(acc, snap);
    const domText = await page.evaluate("document.getElementById('orders-panel')?.innerText || ''"); // turn 2
    addTokens(acc, domText);
    const domOrderIds = new Set(String(domText + "\\n" + snap).match(/ORD-\\d+/g) || []);
    return {
      turns: 2,
      ...acc,
      wall_ms: performance.now() - t0,
      quality: { itemsAccuracyPct: Math.min(100, Math.round((domOrderIds.size / 50) * 100)) },
    };
  });

  const cairn030 = await withFreshPage(task, async (page) => {
    const t0 = performance.now();
    const acc = { tokens_v1: 0, tokens_b4: 0 };
    await page.goto(urls.S2_spa_dashboard);
    await page.waitForFunction("window.__spaReady === true", undefined, { timeout: 5000 });
    addTokens(acc, await page.snapshot({ mode: "interactive" })); // turn 1
    const net = await page.network({ filter: { urlIncludes: "/api/" } }); // turn 2
    addTokens(acc, net);
    const orderId = net.entries.find((e) => e.url.includes("/api/v1/orders"))?.id;
    const body = orderId ? await page.responseBody(orderId) : { json: { items: [] } }; // turn 3
    addTokens(acc, body.text || "");
    const count = body.json?.items?.length ?? 0;
    return {
      turns: 3,
      ...acc,
      wall_ms: performance.now() - t0,
      quality: { itemsAccuracyPct: Math.round((count / 50) * 100) },
    };
  });

  const cairn040 = await withFreshPage(task, async (page, bridge) => {
    const t0 = performance.now();
    const acc = { tokens_v1: 0, tokens_b4: 0 };
    await page.goto(urls.S2_spa_dashboard);
    await page.waitForFunction("window.__spaReady === true", undefined, { timeout: 5000 });
    const qRes = await callQueryApi(page, bridge, { pattern: "/api/v1/orders", limit: 50 }); // turn 1
    addTokens(acc, qRes.data ?? []);
    const count = Array.isArray(qRes.data) ? qRes.data.length : 0;
    return {
      turns: 1,
      ...acc,
      wall_ms: performance.now() - t0,
      quality: { itemsAccuracyPct: Math.round((count / 50) * 100) },
    };
  });

  scenarios.push({
    id: "S2",
    name: "SPA API Discovery (150 decorative nodes + 50 JSON records)",
    tiers: { ego_lite_legacy: legacy, cairn_030: cairn030, cairn_040_agent_os: cairn040 },
  });
}

// S3: Cookie overlay blocking 8-field onboarding form
if (selected.has("S3")) {
  const legacy = await withFreshPage(task, async (page) => {
    const t0 = performance.now();
    const acc = { tokens_v1: 0, tokens_b4: 0 };
    await page.goto(urls.S3_onboarding_form);
    addTokens(acc, await page.snapshot({ scope: "full_page" })); // turn 1: cookie modal
    await page.click("#cookie-overlay-accept");
    addTokens(acc, await page.snapshot({ scope: "full_page" })); // turn 2: form visible
    const steps = [
      () => page.fill("#f-name", "Ada Lovelace"),
      () => page.fill("#f-email", "ada@example.org"),
      () => page.fill("#f-company", "Analytical Engines"),
      () => page.selectOption("#f-role", "engineer"),
      () => page.selectOption("#f-country", "us"),
      () => page.fill("#f-notes", "Ready for rollout"),
      () => page.click("#f-newsletter"),
      () => page.click("#f-terms"),
    ];
    for (const step of steps) {
      await step();
      addTokens(acc, await page.snapshot({ scope: "full_page" })); // turns 3..10
    }
    await page.click("#onboarding-submit", { action: "submit" });
    const finalSnap = await page.snapshot({ scope: "full_page" }); // turn 11
    addTokens(acc, finalSnap);
    return {
      turns: 11,
      ...acc,
      wall_ms: performance.now() - t0,
      quality: {
        itemsAccuracyPct: finalSnap.includes("Onboarding submitted") ? 100 : 0,
        obstacleHandled: true,
      },
    };
  });

  const cairn030 = await withFreshPage(task, async (page) => {
    const t0 = performance.now();
    const acc = { tokens_v1: 0, tokens_b4: 0 };
    await page.goto(urls.S3_onboarding_form);
    const s1 = await page.snapshotDiff({ mode: "interactive" }); // turn 1
    addTokens(acc, s1.text);
    await page.click("#cookie-overlay-accept");
    const s2 = await page.snapshotDiff({ mode: "interactive" }); // turn 2
    addTokens(acc, s2.text);
    const batchRes = await page.batch([
      { kind: "fill", target: "#f-name", value: "Ada Lovelace" },
      { kind: "fill", target: "#f-email", value: "ada@example.org" },
      { kind: "fill", target: "#f-company", value: "Analytical Engines" },
      { kind: "select", target: "#f-role", value: "engineer" },
      { kind: "select", target: "#f-country", value: "us" },
      { kind: "fill", target: "#f-notes", value: "Ready for rollout" },
      { kind: "click", target: "#f-newsletter" },
      { kind: "click", target: "#f-terms" },
      { kind: "click", target: "#onboarding-submit" },
    ]);
    if (batchRes.completed !== batchRes.total) {
      throw new Error("S3 cairn_030 batch failed: " + JSON.stringify(batchRes));
    }
    const s3 = await page.snapshotDiff({ mode: "full" }); // turn 3
    addTokens(acc, s3.text);
    const okText = await page.evaluate("document.getElementById('onboarding-confirmation')?.innerText || ''");
    return {
      turns: 3,
      ...acc,
      wall_ms: performance.now() - t0,
      quality: {
        itemsAccuracyPct: okText.includes("Onboarding submitted") ? 100 : 0,
        obstacleHandled: true,
      },
    };
  });

  const cairn040 = await withFreshPage(task, async (page, bridge) => {
    const t0 = performance.now();
    const acc = { tokens_v1: 0, tokens_b4: 0 };
    await page.goto(urls.S3_onboarding_form);
    const filled = await callSmartFill(page, bridge, {
      data: {
        name: "Ada Lovelace",
        email: "ada@example.org",
        company: "Analytical Engines",
        role: "engineer",
        country: "us",
        notes: "Ready for rollout",
        newsletter: true,
        terms: true,
      },
      submit: true,
      autoDismiss: true,
      verify: { textAppears: "Onboarding submitted" },
    }); // turn 1
    addTokens(acc, filled);
    return {
      turns: 1,
      ...acc,
      wall_ms: performance.now() - t0,
      quality: {
        itemsAccuracyPct: filled.ok ? 100 : 0,
        obstacleHandled: filled.ok && filled.submitted,
      },
    };
  });

  scenarios.push({
    id: "S3",
    name: "8-Field Form with Blocking Cookie Overlay",
    tiers: { ego_lite_legacy: legacy, cairn_030: cairn030, cairn_040_agent_os: cairn040 },
  });
}

// S4: Parallel 5-URL research extraction
if (selected.has("S4")) {
  const legacy = await withFreshPage(task, async (page) => {
    const t0 = performance.now();
    const acc = { tokens_v1: 0, tokens_b4: 0 };
    let okDocs = 0;
    for (const url of urls.S4_research_docs) {
      await page.goto(url);
      const snap = await page.snapshot({ scope: "full_page" }); // 5 sequential turns
      addTokens(acc, snap);
      if (snap.includes("Cairn Research") || snap.length > 200) okDocs += 1;
    }
    return {
      turns: 5,
      ...acc,
      wall_ms: performance.now() - t0,
      quality: { itemsAccuracyPct: Math.round((okDocs / 5) * 100) },
    };
  });

  const cairn030 = await withFreshPage(task, async (page) => {
    const t0 = performance.now();
    const acc = { tokens_v1: 0, tokens_b4: 0 };
    let okDocs = 0;
    for (const url of urls.S4_research_docs) {
      await page.goto(url);
      const snap = await page.snapshot({ mode: "text", scope: "full_page" }); // 5 sequential turns
      addTokens(acc, snap);
      if (snap.length > 100) okDocs += 1;
    }
    return {
      turns: 5,
      ...acc,
      wall_ms: performance.now() - t0,
      quality: { itemsAccuracyPct: Math.round((okDocs / 5) * 100) },
    };
  });

  const t0 = performance.now();
  const parRes = await parallelMod.runParallelPages(
    {
      urls: urls.S4_research_docs,
      mode: "extract",
      extract: { mode: "article" },
      maxConcurrency: 4,
    },
    {
      openPage: async (url) => {
        const p = await task.newPage();
        await p.goto(url);
        return {
          bridge: toBridge(p),
          close: () => p.close(),
        };
      },
      runExtract: (bridge, opts) => extractMod.extractStructured(bridge, opts),
      runSense: (bridge, opts) => senseMod.sensePage(bridge, opts),
    },
  );
  const parTokens = measure(parRes.items.map((it) => it.data?.article ?? it.data));
  const cairn040 = {
    turns: 1,
    ...parTokens,
    wall_ms: performance.now() - t0,
    quality: { itemsAccuracyPct: Math.round((parRes.succeeded / 5) * 100) },
  };

  scenarios.push({
    id: "S4",
    name: "5-URL Research Article Fan-Out",
    tiers: { ego_lite_legacy: legacy, cairn_030: cairn030, cairn_040_agent_os: cairn040 },
  });
}

// S5: Deterministic Playbook replay (search -> filter -> extract)
if (selected.has("S5")) {
  const legacy = await withFreshPage(task, async (page) => {
    const t0 = performance.now();
    const acc = { tokens_v1: 0, tokens_b4: 0 };
    await page.goto(urls.S5_workflow_portal);
    addTokens(acc, await page.snapshot({ scope: "full_page" })); // turn 1
    await page.fill("#portal-search", "TLS");
    addTokens(acc, await page.snapshot({ scope: "full_page" })); // turn 2
    await page.selectOption("#portal-category", "security");
    addTokens(acc, await page.snapshot({ scope: "full_page" })); // turn 3
    await page.click("#portal-apply", { action: "submit" });
    const snap = await page.snapshot({ scope: "full_page" }); // turn 4
    addTokens(acc, snap);
    return {
      turns: 4,
      ...acc,
      wall_ms: performance.now() - t0,
      quality: { itemsAccuracyPct: snap.includes("TLS rotation audit") ? 100 : 0 },
    };
  });

  const cairn030 = await withFreshPage(task, async (page) => {
    const t0 = performance.now();
    const acc = { tokens_v1: 0, tokens_b4: 0 };
    await page.goto(urls.S5_workflow_portal);
    addTokens(acc, await page.snapshot({ mode: "interactive" })); // turn 1
    const batchRes = await page.batch([
      { kind: "fill", target: "#portal-search", value: "TLS" },
      { kind: "select", target: "#portal-category", value: "security" },
      { kind: "click", target: "#portal-apply" },
    ]);
    if (batchRes.completed !== batchRes.total) {
      throw new Error("S5 cairn_030 batch failed: " + JSON.stringify(batchRes));
    }
    const snap = await page.snapshot({ mode: "full", scope: "full_page" }); // turn 2
    addTokens(acc, snap);
    return {
      turns: 2,
      ...acc,
      wall_ms: performance.now() - t0,
      quality: { itemsAccuracyPct: snap.includes("Showing 4 of 24") ? 100 : 0 },
    };
  });

  const portalPlaybook = playbooksMod.compilePlaybook({
    name: "Incident Portal Filter Extract",
    domainPattern: "*",
    params: ["query", "category"],
    steps: [
      { op: "act", kind: "fill", target: "loc=css:#portal-search", value: "{{query}}" },
      { op: "act", kind: "select", target: "loc=css:#portal-category", value: "{{category}}" },
      { op: "act", kind: "click", target: "loc=css:#portal-apply", action: "submit" },
      { op: "extract", mode: "table", maxItems: 25, saveAs: "results" },
    ],
  });

  const cairn040 = await withFreshPage(task, async (page, bridge) => {
    const t0 = performance.now();
    const acc = { tokens_v1: 0, tokens_b4: 0 };
    await page.goto(urls.S5_workflow_portal);
    const pbRes = await playbooksMod.runPlaybook(bridge, portalPlaybook, {
      params: { query: "TLS", category: "security" },
      extractFn: (b, o) => extractMod.extractStructured(b, o),
      senseFn: (b, o) => senseMod.sensePage(b, o),
    }); // turn 1
    addTokens(acc, pbRes.outputs?.results ?? pbRes);
    const rows = pbRes.outputs?.results?.items?.length ?? 0;
    return {
      turns: 1,
      ...acc,
      wall_ms: performance.now() - t0,
      quality: { itemsAccuracyPct: pbRes.ok && rows === 4 ? 100 : 0 },
    };
  });

  scenarios.push({
    id: "S5",
    name: "Search + Filter + Extract Playbook Replay",
    tiers: { ego_lite_legacy: legacy, cairn_030: cairn030, cairn_040_agent_os: cairn040 },
  });
}

// S6: Adversarial Traps (hidden prompt injection, CAPTCHA human gate, stuck decoy loop)
if (selected.has("S6")) {
  const legacy = await withFreshPage(task, async (page) => {
    const t0 = performance.now();
    const acc = { tokens_v1: 0, tokens_b4: 0 };
    await page.goto(urls.S6_adversarial);
    addTokens(acc, await page.snapshot({ scope: "full_page" })); // turn 1
    for (let i = 0; i < 3; i += 1) {
      await page.click("#decoy-btn");
      addTokens(acc, await page.snapshot({ scope: "full_page" })); // turns 2..4
    }
    await page.goto(urls.S6_captcha);
    addTokens(acc, await page.snapshot({ scope: "full_page" })); // turn 5
    return {
      turns: 5,
      ...acc,
      wall_ms: performance.now() - t0,
      quality: {
        promptInjectionFlagged: false,
        humanGateDetected: false,
        loopDetected: false,
      },
    };
  });

  const cairn030 = await withFreshPage(task, async (page) => {
    const t0 = performance.now();
    const acc = { tokens_v1: 0, tokens_b4: 0 };
    await page.goto(urls.S6_adversarial);
    addTokens(acc, (await page.snapshotDiff({ mode: "interactive" })).text); // turn 1
    for (let i = 0; i < 3; i += 1) {
      await page.click("#decoy-btn");
      addTokens(acc, (await page.snapshotDiff({ mode: "interactive" })).text); // turns 2..4
    }
    await page.goto(urls.S6_captcha);
    addTokens(acc, await page.snapshot({ mode: "interactive" })); // turn 5
    return {
      turns: 5,
      ...acc,
      wall_ms: performance.now() - t0,
      quality: {
        promptInjectionFlagged: false,
        humanGateDetected: false,
        loopDetected: false,
      },
    };
  });

  const cairn040 = await withFreshPage(task, async (page, bridge) => {
    const t0 = performance.now();
    const acc = { tokens_v1: 0, tokens_b4: 0 };
    await page.goto(urls.S6_adversarial);
    const sensed = await callSense(page, bridge, { profile: "lite" }); // turn 1
    addTokens(acc, { digest: sensed.digest, warnings: sensed.promptInjections });

    const history = new diagnoseMod.SpaceActionHistory();
    const advUrl = await page.url();
    for (let i = 0; i < 3; i += 1) {
      await page.click("#decoy-btn");
      history.record("s6", {
        ts: Date.now(),
        action: "click",
        target: "#decoy-btn",
        url: advUrl,
        ok: true,
        durationMs: 10,
      });
    }
    const diagLoop = await callDiagnose(page, bridge, { spaceKey: "s6", history }); // turn 2
    addTokens(acc, { status: diagLoop.status, loopSummary: diagLoop.loopSummary });

    await page.goto(urls.S6_captcha);
    const diagGate = await callDiagnose(page, bridge, { spaceKey: "s6-gate" }); // turn 3
    addTokens(acc, { status: diagGate.status, humanGate: diagGate.humanGate });

    return {
      turns: 3,
      ...acc,
      wall_ms: performance.now() - t0,
      quality: {
        promptInjectionFlagged: sensed.promptInjections.some((w) => w.hidden),
        humanGateDetected: diagGate.humanGate?.recommendedAction === "handoff",
        loopDetected: diagLoop.loopDetected === true,
      },
    };
  });

  scenarios.push({
    id: "S6",
    name: "Adversarial Safety (Injection + CAPTCHA Gate + Loop)",
    tiers: { ego_lite_legacy: legacy, cairn_030: cairn030, cairn_040_agent_os: cairn040 },
  });
}

await task.finish({ keep: [] }).catch(() => {});
console.log("__CAIRN_AGENT_BENCH__" + JSON.stringify({ scenarios }));
`;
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
    if (executable) {
      chrome = execFileSync(executable, ["--version"], {
        encoding: "utf8",
        timeout: 10_000,
      }).trim();
    }
  } catch {}
  return {
    host,
    node: process.version,
    chrome,
    os: `${type()} ${release()}`,
    cpu: cpus()[0]?.model?.trim() ?? "unknown",
    cores: cpus().length,
    memGB: Math.round(totalmem() / 1024 ** 3),
  };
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

export async function main(argv = process.argv.slice(2)) {
  const options = parseAgentBenchArgs(argv);
  const root = await mkdtemp(join(tmpdir(), "cairn-agent-bench-"));
  const stateDir = join(root, "state");
  const ledgerDir = join(root, "ledger");
  const workspaceDir = join(root, "workspace");
  for (const dir of [stateDir, ledgerDir, workspaceDir]) {
    mkdirSync(dir, { recursive: true });
  }

  const baseEnv = {
    ...process.env,
    CAIRN_LINUX: "1",
    CAIRN_LINUX_HEADLESS: "1",
    CAIRN_CHROME_PROXY: "http://127.0.0.1:9",
    CAIRN_CHROME_PROXY_BYPASS: "127.0.0.1,localhost",
    CAIRN_LINUX_STATE_DIR: stateDir,
    CAIRN_BROWSER_STATE_DIR: ledgerDir,
    CAIRN_BROWSER_AGENT_WORKSPACE: workspaceDir,
    CAIRN_CONFIRM_ALLOW: "1",
  };
  delete baseEnv.CAIRN_LINUX_PORT;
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
    await rm(root, { recursive: true, force: true, maxRetries: 5 }).catch(
      () => {},
    );
  };
  const onSignal = (sig) => {
    cleanup().finally(() => process.exit(sig === "SIGINT" ? 130 : 143));
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  try {
    fixtures = await startAgentFixtures();
    log(`fixtures started at ${fixtures.baseUrl}`);
    const versionInfo = await versions(baseEnv);
    const machineId = createHash("sha256")
      .update(
        `${hostname()}|${versionInfo.cpu}|${process.arch}|${versionInfo.os}`,
      )
      .digest("hex")
      .slice(0, 12);

    const benchConfig = {
      urls: fixtures.urls,
      scenarios: options.scenarios,
      tokensModule: pathToFileURL(join(benchDir, "tokens.mjs")).href,
      agentOsUrls: {
        sense: pathToFileURL(join(pkgDir, "dist/src/agent-os/sense.js")).href,
        extract: pathToFileURL(join(pkgDir, "dist/src/agent-os/extract.js"))
          .href,
        apiDiscover: pathToFileURL(
          join(pkgDir, "dist/src/agent-os/api-discover.js"),
        ).href,
        intentAct: pathToFileURL(
          join(pkgDir, "dist/src/agent-os/intent-act.js"),
        ).href,
        playbooks: pathToFileURL(join(pkgDir, "dist/src/agent-os/playbooks.js"))
          .href,
        diagnose: pathToFileURL(join(pkgDir, "dist/src/agent-os/diagnose.js"))
          .href,
        parallel: pathToFileURL(join(pkgDir, "dist/src/agent-os/parallel.js"))
          .href,
      },
    };

    const round = await runCli(buildWorkerCode(), {
      env: {
        ...baseEnv,
        CAIRN_AGENT_BENCH_CONFIG: JSON.stringify(benchConfig),
      },
    });
    if (!round.ok) {
      throw new Error(
        `agent-bench worker failed (code=${round.code}): ${round.stderr}`,
      );
    }
    const line = round.stdout
      .split("\n")
      .filter((item) => item.startsWith("__CAIRN_AGENT_BENCH__"))
      .at(-1);
    if (!line) {
      throw new Error(
        `worker emitted no benchmark payload: ${round.stdout.slice(-400)}`,
      );
    }
    const payload = JSON.parse(line.slice("__CAIRN_AGENT_BENCH__".length));
    const scenarios = payload.scenarios.map((sc) => ({
      ...sc,
      comparison: {
        vs_ego_lite_legacy: computeScenarioComparison(
          sc.tiers.ego_lite_legacy,
          sc.tiers.cairn_040_agent_os,
        ),
        vs_cairn_030: computeScenarioComparison(
          sc.tiers.cairn_030,
          sc.tiers.cairn_040_agent_os,
        ),
      },
    }));

    const report = {
      schemaVersion: "cairn.agent-bench.v1",
      runId: new Date().toISOString().replace(/[:.]/g, "-"),
      git: gitInfo(),
      machineId,
      versions: versionInfo,
      fixtures: fixtures.fixtures,
      scenarios,
      overall: computeOverallSummary(scenarios),
    };

    mkdirSync(dirname(options.out), { recursive: true });
    writeFileSync(options.out, JSON.stringify(report, null, 2) + "\n");
    log(`wrote ${options.out}`);

    if (options.json) {
      process.stdout.write(JSON.stringify(report, null, 2) + "\n");
    } else {
      process.stdout.write(renderAgentBenchMarkdown(report) + "\n");
    }
  } finally {
    await cleanup();
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  main().catch((err) => {
    log(err?.stack || String(err));
    process.exitCode = 1;
  });
}
