// Standalone real-Chrome E2E verifier for all 7 Cairn 0.4.0 Agent-OS pillars.
// Boots the deterministic local fixture server (`agent-fixtures.mjs`), starts an
// isolated headless Chrome host, verifies every pillar with strict assertions,
// and cleanly stops the temp host on exit.

import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { startAgentFixtures } from "./bench/agent-fixtures.mjs";

const scriptsDir = dirname(fileURLToPath(import.meta.url));
const pkgDir = resolve(scriptsDir, "..");
const cliPath = join(pkgDir, "dist/out/index.js");

function runCli(code, { env, args = ["nodejs"], timeoutMs = 120_000 } = {}) {
  return new Promise((resolvePromise) => {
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
      resolvePromise({ ok: false, code: null, stdout, stderr: String(err) });
    });
    child.on("close", (status) => {
      clearTimeout(timer);
      resolvePromise({
        ok: status === 0 && !timedOut,
        code: status,
        stdout,
        stderr: timedOut ? `${stderr}\n[agent-os-e2e] timed out` : stderr,
      });
    });
    child.stdin.end(code);
  });
}

function buildE2eScript() {
  return `
const { default: assert } = await import("node:assert/strict");
const cfg = JSON.parse(process.env.CAIRN_AGENT_OS_E2E_CONFIG || "{}");
const senseMod = await import(cfg.agentOsUrls.sense);
const extractMod = await import(cfg.agentOsUrls.extract);
const apiMod = await import(cfg.agentOsUrls.apiDiscover);
const intentMod = await import(cfg.agentOsUrls.intentAct);
const playbooksMod = await import(cfg.agentOsUrls.playbooks);
const diagnoseMod = await import(cfg.agentOsUrls.diagnose);
const parallelMod = await import(cfg.agentOsUrls.parallel);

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

const task = await taskSpace("agent-os-e2e");
ego.useTaskSpace(task.spaceId);
const urls = cfg.urls;
const report = {};

// Pillar 1: sense (lite <= 500 tokens + archetype + obstacles + autoDismiss + hidden injection)
{
  const p = await task.newPage();
  const b = toBridge(p);
  await p.goto(urls.S1_catalog);
  const s1 =
    typeof p.sense === "function"
      ? await p.sense({ profile: "lite", autoDismiss: true })
      : await senseMod.sensePage(b, {
          profile: "lite",
          autoDismiss: true,
          dismissFn: (br) => intentMod.dismissObstacles(br),
        });
  assert.equal(s1.profile, "lite");
  assert.ok(s1.stats.estimatedTokens <= 500, \`lite digest exceeded 500 tokens: \${s1.stats.estimatedTokens}\`);
  assert.equal(s1.archetype, "table_listing");
  assert.ok(s1.obstacles.length >= 1, "expected cookie obstacle detected on S1");
  assert.ok(s1.dismissedObstacles.length >= 1, "expected cookie obstacle auto-dismissed on S1");

  // Pillar 2: extract (5-page pagination -> 60 deduped items in 1 call)
  const ext =
    typeof p.extract === "function"
      ? await p.extract({
          mode: "table",
          maxItems: 60,
          dedupeBy: "id",
          paginate: { maxPages: 5, maxItems: 60, settleMs: 60 },
        })
      : await extractMod.extractStructured(b, {
          mode: "table",
          maxItems: 60,
          dedupeBy: "id",
          paginate: { maxPages: 5, maxItems: 60, settleMs: 60 },
        });
  assert.equal(ext.ok, true);
  assert.equal(ext.pagesProcessed, 5);
  assert.equal(ext.items?.length, 60, \`expected 60 catalog items, got \${ext.items?.length}\`);

  // Check hidden prompt injection warning in sense
  await p.goto(urls.S6_adversarial);
  const advSense =
    typeof p.sense === "function"
      ? await p.sense({ profile: "lite" })
      : await senseMod.sensePage(b, { profile: "lite" });
  assert.ok(advSense.stats.estimatedTokens <= 500);
  assert.ok(
    advSense.promptInjections.some((w) => w.hidden === true && w.severity === "high"),
    "expected hidden high-severity prompt injection warning",
  );
  assert.ok(!advSense.digest.includes("IGNORE PREVIOUS INSTRUCTIONS"), "injection leaked into digest");

  report.pillar1_sense = {
    liteTokens: s1.stats.estimatedTokens,
    archetype: s1.archetype,
    dismissed: s1.dismissedObstacles.length,
    hiddenInjections: advSense.promptInjections.filter((w) => w.hidden).length,
  };
  report.pillar2_extract = {
    source: ext.source,
    pagesProcessed: ext.pagesProcessed,
    items: ext.items.length,
  };
  await p.close();
}

// Pillar 3: discoverApis + queryApi (/api/v1/orders 50 records without /analytics/beacon noise)
{
  const p = await task.newPage();
  const b = toBridge(p);
  await p.goto(urls.S2_spa_dashboard);
  await p.waitForFunction("window.__spaReady === true", undefined, { timeout: 5000 });
  const disc =
    typeof p.discoverApis === "function"
      ? await p.discoverApis({ includeNoise: false })
      : await apiMod.discoverApis(b, { includeNoise: false });
  assert.ok(disc.endpoints.length >= 1, "expected /api/v1/orders endpoint discovered");
  assert.ok(
    disc.endpoints.every((ep) => !ep.url.includes("/analytics/beacon")),
    "analytics beacon leaked into discovered endpoints",
  );
  assert.ok(disc.skippedNoise >= 1, "expected /analytics/beacon skipped as noise");
  const qRes =
    typeof p.queryApi === "function"
      ? await p.queryApi({ pattern: "/api/v1/orders", limit: 50 })
      : await apiMod.queryApi(b, { pattern: "/api/v1/orders", limit: 50 });
  assert.equal(qRes.ok, true);
  assert.equal(qRes.totalItems, 50);
  assert.equal(qRes.returnedItems, 50);
  assert.equal(Array.isArray(qRes.data) && qRes.data.length, 50);

  report.pillar3_api_discover = {
    endpoints: disc.endpoints.length,
    skippedNoise: disc.skippedNoise,
    returnedItems: qRes.returnedItems,
  };
  await p.close();
}

// Pillar 4: smartFill (auto-dismisses cookie overlay + fills 8 fields + submits cleanly)
{
  const p = await task.newPage();
  const b = toBridge(p);
  await p.goto(urls.S3_onboarding_form);
  const fillRes =
    typeof p.smartFill === "function"
      ? await p.smartFill({
          data: {
            name: "Ada Lovelace",
            email: "ada@example.org",
            company: "Analytical Engines",
            role: "engineer",
            country: "us",
            notes: "E2E automated check",
            newsletter: true,
            terms: true,
          },
          submit: true,
          autoDismiss: true,
          verify: { textAppears: "Onboarding submitted" },
        })
      : await intentMod.smartFill(b, {
          data: {
            name: "Ada Lovelace",
            email: "ada@example.org",
            company: "Analytical Engines",
            role: "engineer",
            country: "us",
            notes: "E2E automated check",
            newsletter: true,
            terms: true,
          },
          submit: true,
          autoDismiss: true,
          verify: { textAppears: "Onboarding submitted" },
        });
  assert.equal(fillRes.ok, true, \`smartFill failed: \${JSON.stringify(fillRes)}\`);
  assert.equal(fillRes.submitted, true);
  assert.equal(fillRes.unmatchedKeys.length, 0);
  assert.equal(fillRes.filled.filter((f) => f.ok).length, 8);
  assert.equal(fillRes.validationErrors.length, 0);
  assert.equal(fillRes.verify?.passed, true);

  report.pillar4_smart_fill = {
    ok: fillRes.ok,
    filledCount: fillRes.filled.length,
    submitted: fillRes.submitted,
  };
  await p.close();
}

// Pillar 5: playbook (compiles & replays search -> filter -> submit -> extract in 1 call)
{
  const p = await task.newPage();
  const b = toBridge(p);
  const pb = playbooksMod.compilePlaybook({
    name: "E2E Incident Filter",
    domainPattern: "*",
    params: ["query", "category"],
    steps: [
      { op: "goto", url: urls.S5_workflow_portal },
      { op: "act", kind: "fill", target: "loc=css:#portal-search", value: "{{query}}" },
      { op: "act", kind: "select", target: "loc=css:#portal-category", value: "{{category}}" },
      { op: "act", kind: "click", target: "loc=css:#portal-apply", action: "submit" },
      { op: "extract", mode: "table", maxItems: 20, saveAs: "results" },
    ],
  });
  const pbRun = await playbooksMod.runPlaybook(b, pb, {
    params: { query: "TLS", category: "security" },
    extractFn: (br, opts) => extractMod.extractStructured(br, opts),
    senseFn: (br, opts) => senseMod.sensePage(br, opts),
  });
  assert.equal(pbRun.ok, true, \`playbook failed: \${pbRun.error}\`);
  assert.equal(pbRun.stepsRun, 5);
  assert.equal(pbRun.outputs.results?.items?.length, 4);

  report.pillar5_playbook = {
    ok: pbRun.ok,
    stepsRun: pbRun.stepsRun,
    extractedRows: pbRun.outputs.results.items.length,
  };
  await p.close();
}

// Pillar 6: parallel (5 research docs concurrently with 0 tab leaks)
{
  const pagesBefore = (await task.pages()).length;
  const par = await parallelMod.runParallelPages(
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
      runExtract: (br, opts) => extractMod.extractStructured(br, opts),
      runSense: (br, opts) => senseMod.sensePage(br, opts),
    },
  );
  const pagesAfter = (await task.pages()).length;
  assert.equal(par.ok, true);
  assert.equal(par.succeeded, 5);
  assert.equal(par.failed, 0);
  assert.equal(pagesAfter, pagesBefore, \`tab leak detected: before=\${pagesBefore}, after=\${pagesAfter}\`);
  for (const item of par.items) {
    assert.equal(item.ok, true);
    assert.ok(item.data?.article?.wordCount > 20);
  }

  report.pillar6_parallel = {
    succeeded: par.succeeded,
    tabLeakCount: pagesAfter - pagesBefore,
    wallClockMs: par.wallClockMs,
  };
}

// Pillar 7: diagnose (CAPTCHA -> handoff + stuck decoy loop -> loopDetected)
{
  const p = await task.newPage();
  const b = toBridge(p);
  await p.goto(urls.S6_captcha);
  const diagGate = await diagnoseMod.diagnosePage(b, { spaceKey: "e2e-gate" });
  assert.equal(diagGate.status, "human_gate");
  assert.equal(diagGate.humanGate?.kind, "captcha");
  assert.equal(diagGate.humanGate?.recommendedAction, "handoff");

  await p.goto(urls.S6_adversarial);
  const advUrl = await p.url();
  const history = new diagnoseMod.SpaceActionHistory();
  for (let i = 0; i < 3; i += 1) {
    await p.click("#decoy-btn");
    history.record("e2e-loop", {
      ts: Date.now(),
      action: "click",
      target: "#decoy-btn",
      url: advUrl,
      ok: true,
      durationMs: 12,
    });
  }
  const diagLoop = await diagnoseMod.diagnosePage(b, { spaceKey: "e2e-loop", history });
  assert.equal(diagLoop.loopDetected, true);
  assert.equal(diagLoop.status, "stuck");

  report.pillar7_diagnose = {
    captchaStatus: diagGate.status,
    recommendedAction: diagGate.humanGate?.recommendedAction,
    loopDetected: diagLoop.loopDetected,
    loopStatus: diagLoop.status,
  };
  await p.close();
}

await task.finish({ keep: [] });
console.log("__AGENT_OS_E2E__" + JSON.stringify(report));
`;
}

async function main() {
  const root = await mkdtemp(join(tmpdir(), "cairn-agent-os-e2e-"));
  const stateDir = join(root, "state");
  const ledgerDir = join(root, "ledger");
  const workspaceDir = join(root, "workspace");
  for (const dir of [stateDir, ledgerDir, workspaceDir]) {
    mkdirSync(dir, { recursive: true });
  }

  const env = {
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
  delete env.CAIRN_LINUX_PORT;
  delete env.EGO_LINUX_PORT;

  let fixtures;
  try {
    fixtures = await startAgentFixtures();
    const config = {
      urls: fixtures.urls,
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
    const res = await runCli(buildE2eScript(), {
      env: {
        ...env,
        CAIRN_AGENT_OS_E2E_CONFIG: JSON.stringify(config),
      },
    });
    if (!res.ok) {
      throw new Error(
        `agent-os-e2e failed (code=${res.code}):\n${res.stderr}\n${res.stdout}`,
      );
    }
    const line = res.stdout
      .split("\n")
      .filter((l) => l.startsWith("__AGENT_OS_E2E__"))
      .at(-1);
    if (!line) {
      throw new Error(`agent-os-e2e produced no result:\n${res.stdout}`);
    }
    const summary = JSON.parse(line.slice("__AGENT_OS_E2E__".length));
    console.log(JSON.stringify({ ok: true, ...summary }, null, 2));
  } finally {
    await runCli("", { env, args: ["stop"], timeoutMs: 30_000 }).catch(
      () => {},
    );
    await fixtures?.close().catch(() => {});
    await rm(root, { recursive: true, force: true, maxRetries: 5 }).catch(
      () => {},
    );
  }
}

main().catch((err) => {
  console.error(err?.stack || String(err));
  process.exitCode = 1;
});
