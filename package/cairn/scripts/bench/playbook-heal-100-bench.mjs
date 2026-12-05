// 100-Run Self-Healing CausalPlaybookStoreV2 Amortized Benchmark (`playbook-heal-100-bench.mjs`).
// Self-contained local HTTP fixture (`127.0.0.1:0`, zero external network):
//   - 5-run WorkerSpaEngine baseline (full browser DOM latency & extraction tokens)
//   - Run 1 (`cold_record`): WorkerSpaEngine + CausalApiTapRecorder -> distill -> CausalPlaybookStoreV2.save()
//   - Runs 2-50 (`warm_replay_pre_heal`): 49 browserless runDistilledOrHeal() cache hits
//   - Run 51 (`auto_heal`): Fault injection (401 or schema_drift) -> reRecord -> re-distill -> atomic v2 overwrite
//   - Runs 52-100 (`warm_replay_post_heal`): 49 browserless cache hits on healed v2 playbook
//   - Secondary verification check proving the alternate trigger (schema_drift / 401) also heals cleanly

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  CAUSAL_PLAYBOOK_SCHEMA_VERSION,
  CausalPlaybookStoreV2,
  WorkerSpaEngine,
  assertZeroPlaintextPlaybook,
  attachCausalApiTap,
  runDistilledOrHeal,
} from "../../dist/src/engine/index.js";
import { percentileNearestRank, round as roundValue } from "./stats.mjs";
import { estimateTokens } from "./tokens.mjs";

const benchDir = dirname(fileURLToPath(import.meta.url));
const pkgDir = resolve(benchDir, "../..");

const SECRET_KEY_V1 = "cairn-bench-key-v1-secret";
const SECRET_KEY_V2 = "cairn-bench-key-v2-secret";
const FORBIDDEN_SECRETS = [SECRET_KEY_V1, SECRET_KEY_V2];

const DEFAULT_SAMPLE_RUNS = new Set([1, 2, 10, 25, 50, 51, 52, 75, 100]);

const CATALOG_DATA = Object.freeze([
  {
    id: "cat-101",
    sku: "CRN-SENS-A1",
    title: "Thermal Telemetry Sensor A1",
    category: "Hardware",
    region: "us-west",
    stock: 42,
    priceUsd: 189.5,
  },
  {
    id: "cat-102",
    sku: "CRN-CTRL-B2",
    title: "Edge Bus Controller B2",
    category: "Controllers",
    region: "eu-central",
    stock: 17,
    priceUsd: 349.0,
  },
  {
    id: "cat-103",
    sku: "CRN-ACTU-C3",
    title: "Precision Stepper Actuator C3",
    category: "Motion",
    region: "us-east",
    stock: 28,
    priceUsd: 265.75,
  },
  {
    id: "cat-104",
    sku: "CRN-GATE-D4",
    title: "Field Gateway Hub D4",
    category: "Networking",
    region: "ap-northeast",
    stock: 9,
    priceUsd: 499.0,
  },
]);

export async function loadCairnVersion() {
  const distVersionPath = join(pkgDir, "dist/src/version.js");
  if (existsSync(distVersionPath)) {
    const mod = await import(pathToFileURL(distVersionPath).href);
    if (typeof mod.CAIRN_VERSION === "string" && mod.CAIRN_VERSION.length > 0) {
      return mod.CAIRN_VERSION;
    }
  }
  const pkgRaw = await readFile(join(pkgDir, "package.json"), "utf8");
  const pkg = JSON.parse(pkgRaw);
  return String(pkg.version ?? "0.0.0");
}

export function parsePlaybookHealArgs(argv) {
  const opts = {
    out: null,
    runs: 100,
    trigger: "401",
    json: true,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--out" && argv[i + 1]) {
      opts.out = resolve(argv[++i]);
    } else if (arg.startsWith("--out=")) {
      opts.out = resolve(arg.slice("--out=".length));
    } else if (arg === "--runs" && argv[i + 1]) {
      const parsed = Number(argv[++i]);
      if (!Number.isFinite(parsed) || parsed < 4) {
        throw new Error(`Invalid --runs value (must be >= 4): ${argv[i]}`);
      }
      opts.runs = Math.floor(parsed);
    } else if (arg.startsWith("--runs=")) {
      const val = arg.slice("--runs=".length);
      const parsed = Number(val);
      if (!Number.isFinite(parsed) || parsed < 4) {
        throw new Error(`Invalid --runs value (must be >= 4): ${val}`);
      }
      opts.runs = Math.floor(parsed);
    } else if (arg === "--trigger" && argv[i + 1]) {
      opts.trigger = String(argv[++i]).trim();
    } else if (arg.startsWith("--trigger=")) {
      opts.trigger = arg.slice("--trigger=".length).trim();
    } else if (arg === "--json") {
      opts.json = true;
    } else if (arg === "--help" || arg === "-h") {
      opts.help = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (opts.trigger !== "401" && opts.trigger !== "schema_drift") {
    throw new Error(
      `Unsupported --trigger "${opts.trigger}"; expected "401" or "schema_drift"`,
    );
  }

  return opts;
}

export function printUsage() {
  process.stdout.write(
    [
      "Usage: node scripts/bench/playbook-heal-100-bench.mjs [options]",
      "",
      "Options:",
      "  --out <path>                Write JSON report to <path>",
      "  --runs <n>                  Total runs across cold/warm/heal/warm (default: 100)",
      "  --trigger 401|schema_drift  Primary run-51 heal fault trigger (default: 401)",
      "  --json                      Emit JSON to stdout (default: true)",
      "  -h, --help                  Show this help message",
      "",
    ].join("\n"),
  );
}

function summarizeLatencies(samples) {
  const valid = samples
    .map(Number)
    .filter((v) => Number.isFinite(v) && v >= 0)
    .sort((a, b) => a - b);
  if (valid.length === 0) {
    return {
      runs: 0,
      totalMs: 0,
      meanMs: 0,
      p50Ms: 0,
      p95Ms: 0,
      minMs: 0,
      maxMs: 0,
    };
  }
  const sum = valid.reduce((acc, v) => acc + v, 0);
  return {
    runs: valid.length,
    totalMs: roundValue(sum, 3),
    meanMs: roundValue(sum / valid.length, 3),
    p50Ms: roundValue(percentileNearestRank(valid, 50) ?? 0, 3),
    p95Ms: roundValue(percentileNearestRank(valid, 95) ?? 0, 3),
    minMs: roundValue(valid[0], 3),
    maxMs: roundValue(valid[valid.length - 1], 3),
  };
}

function renderCatalogSpaHtml({ endpointPath, apiKey, modeLabel }) {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Cairn Industrial Parts Portal (${modeLabel})</title>
</head>
<body>
  <header>
    <nav aria-label="Main navigation">
      <a href="/app">Catalog</a>
      <a href="/app?tab=orders">Orders</a>
      <a href="/app?tab=telemetry">Telemetry</a>
      <a href="/app?tab=invoices">Invoices</a>
      <a href="/app?tab=audit">Audit Trail</a>
    </nav>
    <div id="portal-banner">
      <h1>Industrial Equipment &amp; Actuator Catalog</h1>
      <p>Live inventory portal for robotics assemblies, controllers, and field telemetry gateways. Filter parts by SKU, title, or deployment region.</p>
    </div>
  </header>
  <aside aria-label="Workspace summary">
    <h2>Active Procurement Workspace</h2>
    <ul>
      <li>Warehouse North: 98.4% SLA availability across 14 active racks</li>
      <li>Warehouse Europe: Scheduled carrier dispatch window 16:00 UTC</li>
      <li>Compliance Profile: Zero-plaintext API credential vault enabled</li>
      <li>Export Formats: JSON Playbook v2, CSV Manifest, Audit Snapshot</li>
    </ul>
  </aside>
  <main>
    <section aria-label="Catalog search controls">
      <label for="query">Search SKU or Component</label>
      <input id="query" name="query" type="text" placeholder="Enter keyword or SKU..." />
      <button id="search-btn" type="button">Search Catalog</button>
      <button id="reset-btn" type="button">Reset Filters</button>
    </section>
    <section aria-label="Search results">
      <div id="status-line">Ready to search catalog</div>
      <div id="results">
        <p class="placeholder">Submit a query above to fetch live inventory records from the catalog API.</p>
      </div>
    </section>
  </main>
  <footer>
    <p>Cairn Reference SPA Fixture — Procurement Console &amp; Inventory Synchronization Service</p>
  </footer>
  <script>
    (function () {
      var endpoint = ${JSON.stringify(endpointPath)};
      var apiKey = ${JSON.stringify(apiKey)};
      document.getElementById("search-btn").addEventListener("click", function () {
        var q = document.getElementById("query").value || "sensor";
        fetch(endpoint + "?q=" + encodeURIComponent(q), {
          method: "GET",
          headers: {
            "accept": "application/json",
            "x-api-key": apiKey
          }
        })
        .then(function (r) { return r.json(); })
        .then(function (data) {
          var list = data.items || data.records || [];
          var statusEl = document.getElementById("status-line");
          statusEl.textContent = "Loaded " + list.length + " matching catalog entries for query: " + q;
          var html = '<ul id="catalog-list">' + list.map(function (entry) {
            var label = entry.title || entry.label || "Catalog Item";
            var code = entry.sku || entry.itemId || entry.id;
            var price = entry.priceUsd !== undefined ? entry.priceUsd : entry.amountUsd;
            return '<li class="catalog-card" data-sku="' + code + '">' +
              '<h3>' + label + '</h3>' +
              '<p>SKU: ' + code + ' | Category: ' + (entry.category || "Industrial") + ' | Region: ' + (entry.region || "global") + '</p>' +
              '<p>Unit Price: $' + price + ' USD | Availability: In Stock for immediate dispatch</p>' +
              '<button type="button" class="inspect-btn">Inspect ' + code + '</button>' +
              '</li>';
          }).join("") + '</ul>';
          document.getElementById("results").innerHTML = html;
        });
      });
    })();
  </script>
</body>
</html>`;
}

function buildCatalogPayload(query, schemaMode) {
  const qLower = String(query || "").toLowerCase();
  const matched = CATALOG_DATA.filter(
    (item) =>
      !qLower ||
      item.title.toLowerCase().includes(qLower) ||
      item.sku.toLowerCase().includes(qLower) ||
      item.category.toLowerCase().includes(qLower) ||
      qLower === "all",
  );
  const rows = matched.length > 0 ? matched : CATALOG_DATA;

  if (schemaMode === "v2") {
    return {
      records: rows.map((row) => ({
        itemId: row.sku,
        label: row.title,
        amountUsd: row.priceUsd,
        region: row.region,
      })),
      count: rows.length,
      nextCursor: `cur_${rows.length}`,
    };
  }

  return {
    items: rows.map((row) => ({
      id: row.id,
      sku: row.sku,
      title: row.title,
      priceUsd: row.priceUsd,
    })),
    total: rows.length,
    page: 1,
  };
}

function startPlaybookBenchServer() {
  const state = {
    apiVersion: "v1",
    schemaMode: "v1",
    activeKey: SECRET_KEY_V1,
    retireV1Auth: false,
    driftProbeMode: "v1",
    stats: {
      spaRequests: 0,
      apiV1Hits: 0,
      apiV2Hits: 0,
      auth401Responses: 0,
      driftProbeHits: 0,
    },
  };

  const server = createServer((req, res) => {
    const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
    const pathname = reqUrl.pathname;

    if (pathname === "/app") {
      state.stats.spaRequests += 1;
      const isDriftProbe = reqUrl.searchParams.get("probe") === "drift";
      const endpointPath = isDriftProbe
        ? "/api/drift-probe"
        : state.apiVersion === "v2"
          ? "/api/v2/catalog"
          : "/api/v1/catalog";
      const apiKey = isDriftProbe ? SECRET_KEY_V1 : state.activeKey;
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
      });
      res.end(
        renderCatalogSpaHtml({
          endpointPath,
          apiKey,
          modeLabel: isDriftProbe ? "drift-probe" : state.apiVersion,
        }),
      );
      return;
    }

    if (pathname === "/api/v1/catalog") {
      state.stats.apiV1Hits += 1;
      const headerKey = req.headers["x-api-key"];
      if (state.retireV1Auth || headerKey !== SECRET_KEY_V1) {
        state.stats.auth401Responses += 1;
        res.writeHead(401, {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
        });
        res.end(JSON.stringify({ error: "api key expired or retired" }));
        return;
      }

      const q = reqUrl.searchParams.get("q") || "";
      res.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
      });
      res.end(JSON.stringify(buildCatalogPayload(q, state.schemaMode)));
      return;
    }

    if (pathname === "/api/v2/catalog") {
      state.stats.apiV2Hits += 1;
      const headerKey = req.headers["x-api-key"];
      if (headerKey !== SECRET_KEY_V2) {
        state.stats.auth401Responses += 1;
        res.writeHead(401, {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
        });
        res.end(JSON.stringify({ error: "unauthorized v2 key" }));
        return;
      }

      const q = reqUrl.searchParams.get("q") || "";
      res.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
      });
      res.end(JSON.stringify(buildCatalogPayload(q, state.schemaMode)));
      return;
    }

    if (pathname === "/api/drift-probe") {
      state.stats.driftProbeHits += 1;
      const headerKey = req.headers["x-api-key"];
      if (headerKey !== SECRET_KEY_V1) {
        state.stats.auth401Responses += 1;
        res.writeHead(401, {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
        });
        res.end(JSON.stringify({ error: "unauthorized drift-probe key" }));
        return;
      }

      const q = reqUrl.searchParams.get("q") || "";
      res.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
      });
      res.end(JSON.stringify(buildCatalogPayload(q, state.driftProbeMode)));
      return;
    }

    res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ error: "not found" }));
  });

  return new Promise((resolveStart) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolveStart({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        state,
        close: () => {
          server.closeAllConnections?.();
          return new Promise((done) => server.close(() => done()));
        },
      });
    });
  });
}

async function runBrowserFlow({
  workerSpa,
  appUrl,
  query,
  captureTap = false,
  captureSnapshot = false,
  serviceName = "cairn_catalog",
  playbookName = "catalog-search",
}) {
  const ctx = await workerSpa.createContext(`bench-${Date.now()}`);
  try {
    const rawPage = await ctx.newPage();
    const page = captureTap
      ? attachCausalApiTap(rawPage, { serviceName, playbookName })
      : rawPage;

    const flowStart = performance.now();
    await page.navigate(appUrl, { waitUntil: "quiescent" });
    await page.act({ kind: "fill", target: "#query", value: query });
    const clickRes = await page.act({ kind: "click", target: "#search-btn" });
    assert.equal(clickRes.ok, true, "SPA search button click must succeed");

    let snapshotTokens = 0;
    let nodeCount = 0;
    if (captureSnapshot) {
      const snap = await page.snapshot({ mode: "full" });
      nodeCount = snap.nodes.length;
      snapshotTokens = snap.estimatedTokens || estimateTokens(snap.text);
      assert.ok(nodeCount > 0, "Baseline SPA snapshot must contain DOM nodes");
      assert.ok(
        snapshotTokens > 0,
        "Baseline SPA snapshot must report > 0 tokens",
      );
    }

    const browserElapsedMs = Math.max(
      1,
      Math.round((performance.now() - flowStart) * 100) / 100,
    );

    const traces = captureTap ? page.getTraces() : [];
    return {
      traces,
      browserElapsedMs,
      snapshotTokens,
      nodeCount,
    };
  } finally {
    await ctx.close().catch(() => {});
  }
}

async function verifyStorePermissionsAndZeroPlaintext(storeDir, playbookId) {
  const dirMode = (await stat(storeDir)).mode & 0o777;
  assert.equal(
    dirMode,
    0o700,
    `Expected store dir mode 0o700, got 0o${dirMode.toString(8)}`,
  );

  const filePath = join(storeDir, `${playbookId}.json`);
  const fileMode = (await stat(filePath)).mode & 0o777;
  assert.equal(
    fileMode,
    0o600,
    `Expected playbook file mode 0o600, got 0o${fileMode.toString(8)}`,
  );

  const rawJson = await readFile(filePath, "utf8");
  for (const secret of FORBIDDEN_SECRETS) {
    assert.equal(
      rawJson.includes(secret),
      false,
      "Plaintext secret leaked into persisted playbook file",
    );
  }

  const parsed = JSON.parse(rawJson);
  assert.equal(parsed.schemaVersion, CAUSAL_PLAYBOOK_SCHEMA_VERSION);
  assertZeroPlaintextPlaybook(parsed.playbook);

  return {
    storePermsVerified: true,
    zeroPlaintextVerified: true,
    record: parsed,
  };
}

function compactApiTokens(outcome) {
  const stepJson = outcome.replay?.stepResults?.[0]?.json;
  if (stepJson === undefined) return 0;
  return estimateTokens(JSON.stringify(stepJson));
}

function shouldSampleRun(runIdx, healAtRun, totalRuns) {
  return (
    DEFAULT_SAMPLE_RUNS.has(runIdx) ||
    runIdx === healAtRun - 1 ||
    runIdx === healAtRun ||
    runIdx === healAtRun + 1 ||
    runIdx === totalRuns
  );
}

export async function runPlaybookHeal100Bench(options = {}) {
  const totalRuns = Math.max(4, Math.floor(options.runs ?? 100));
  const trigger = options.trigger ?? "401";
  if (trigger !== "401" && trigger !== "schema_drift") {
    throw new Error(`Unsupported trigger "${trigger}"`);
  }
  const healAtRun = Math.floor(totalRuns / 2) + 1;
  const cairnVersion = await loadCairnVersion();

  const tempRoot = await mkdtemp(join(tmpdir(), "cairn-pb-heal-bench-"));
  const storeDir = join(tempRoot, "playbooks-api");
  let srv = null;
  let workerSpa = null;

  try {
    srv = await startPlaybookBenchServer();
    workerSpa = new WorkerSpaEngine({
      allowLoopback: true,
      poolSize: 1,
      maxWorkers: 2,
      quiescenceWindowMs: 45,
    });

    // Warm up the WorkerSpaEngine pool once before timed baseline runs.
    await runBrowserFlow({
      workerSpa,
      appUrl: `${srv.baseUrl}/app`,
      query: "all",
      captureTap: false,
      captureSnapshot: true,
    });

    // 1. 5-run baseline WorkerSpaEngine full browser DOM flow
    const baselineQueries = [
      "Sensor",
      "Controller",
      "Actuator",
      "Gateway",
      "all",
    ];
    const baselineSamples = [];
    const baselineTokenSamples = [];
    for (const q of baselineQueries) {
      const bRun = await runBrowserFlow({
        workerSpa,
        appUrl: `${srv.baseUrl}/app`,
        query: q,
        captureTap: false,
        captureSnapshot: true,
      });
      baselineSamples.push(bRun.browserElapsedMs);
      baselineTokenSamples.push(bRun.snapshotTokens);
    }

    const baselineSummary = summarizeLatencies(baselineSamples);
    const baselineDomTokensPerRun = Math.round(
      baselineTokenSamples.reduce((a, b) => a + b, 0) /
        baselineTokenSamples.length,
    );
    const baseline100RunsEstMs = roundValue(
      baselineSummary.meanMs * totalRuns,
      3,
    );
    const baseline100RunsDomTokens = baselineDomTokensPerRun * totalRuns;

    // 2. 100-run self-healing CausalPlaybookStoreV2 benchmark
    const store = new CausalPlaybookStoreV2({ baseDir: storeDir });
    const playbookId = "catalog-search-v2";
    const credentialVault = {
      cairn_catalog: {
        x_api_key: SECRET_KEY_V1,
      },
    };
    const queries = ["Sensor", "Controller", "Actuator", "Gateway"];

    const allSamples = [];
    const coldSamples = [];
    const preHealSamples = [];
    const autoHealSamples = [];
    const postHealSamples = [];
    const apiTokenSamples = [];
    const sampledCurve = [];

    let warmHits = 0;
    let heals = 0;
    let actualTotalTokens = 0;
    let cumulativeMs = 0;
    let storePermsVerified = false;
    let zeroPlaintextVerified = false;
    let auth401Verified = false;
    let schemaDriftVerified = false;

    for (let runIdx = 1; runIdx <= totalRuns; runIdx += 1) {
      const query = queries[(runIdx - 1) % queries.length];
      let phase;
      let reRecordHandler;

      if (runIdx === 1) {
        phase = "cold_record";
        reRecordHandler = async ({ reason }) => {
          assert.equal(reason, "cache_miss");
          const rec = await runBrowserFlow({
            workerSpa,
            appUrl: `${srv.baseUrl}/app`,
            query: "Sensor",
            captureTap: true,
            captureSnapshot: false,
            serviceName: "cairn_catalog",
            playbookName: "Catalog Search",
          });
          return {
            traces: rec.traces,
            distillOpts: {
              id: playbookId,
              name: "Catalog Search",
              origin: srv.baseUrl,
              serviceName: "cairn_catalog",
              sourceEngine: "worker-spa",
              recordedBrowserElapsedMs: Math.max(
                baselineSummary.meanMs,
                rec.browserElapsedMs,
              ),
            },
          };
        };
      } else if (runIdx === healAtRun) {
        phase = "auto_heal";
        if (trigger === "401") {
          srv.state.retireV1Auth = true;
          srv.state.apiVersion = "v2";
          srv.state.activeKey = SECRET_KEY_V2;
        } else {
          srv.state.schemaMode = "v2";
        }

        reRecordHandler = async ({ reason, previousRecord }) => {
          assert.equal(previousRecord?.version, 1);
          if (trigger === "401") {
            assert.equal(reason, "http_auth_401");
            credentialVault.cairn_catalog.x_api_key = srv.state.activeKey;
          } else {
            assert.equal(reason, "schema_drift");
          }
          const rec = await runBrowserFlow({
            workerSpa,
            appUrl: `${srv.baseUrl}/app`,
            query: "Sensor",
            captureTap: true,
            captureSnapshot: false,
            serviceName: "cairn_catalog",
            playbookName: "Catalog Search",
          });
          return {
            traces: rec.traces,
            distillOpts: {
              id: playbookId,
              name: "Catalog Search",
              origin: srv.baseUrl,
              serviceName: "cairn_catalog",
              sourceEngine: "worker-spa",
              recordedBrowserElapsedMs: Math.max(
                baselineSummary.meanMs,
                rec.browserElapsedMs,
              ),
            },
          };
        };
      } else {
        phase =
          runIdx < healAtRun ? "warm_replay_pre_heal" : "warm_replay_post_heal";
        reRecordHandler = async () => {
          throw new Error(
            `Unexpected reRecord during ${phase} at run ${runIdx}`,
          );
        };
      }

      const runStart = performance.now();
      const outcome = await runDistilledOrHeal({
        store,
        playbookId,
        inputs: { query },
        replayOpts: {
          allowLoopback: true,
          credentials: credentialVault,
        },
        reRecord: reRecordHandler,
      });
      const runElapsedMs = Math.max(
        0.01,
        roundValue(performance.now() - runStart, 3),
      );

      assert.equal(
        outcome.ok,
        true,
        `Run ${runIdx} (${phase}) failed: ${outcome.error}`,
      );

      const apiTokens = compactApiTokens(outcome);
      assert.ok(apiTokens > 0, `Run ${runIdx} API response must yield tokens`);

      let runTokens;
      if (runIdx === 1) {
        assert.equal(outcome.mode, "recorded_fresh");
        assert.equal(outcome.playbookVersion, 1);
        coldSamples.push(runElapsedMs);
        runTokens = baselineDomTokensPerRun;
        const secCheck = await verifyStorePermissionsAndZeroPlaintext(
          storeDir,
          playbookId,
        );
        storePermsVerified = secCheck.storePermsVerified;
        zeroPlaintextVerified = secCheck.zeroPlaintextVerified;
      } else if (runIdx === healAtRun) {
        assert.equal(outcome.mode, "healed_replay");
        assert.equal(outcome.healed, true);
        assert.equal(outcome.playbookVersion, 2);
        heals += 1;
        autoHealSamples.push(runElapsedMs);
        runTokens = baselineDomTokensPerRun;
        if (trigger === "401") {
          assert.equal(outcome.healReason, "http_auth_401");
          auth401Verified = true;
        } else {
          assert.equal(outcome.healReason, "schema_drift");
          assert.ok((outcome.schemaDrift?.length ?? 0) > 0);
          schemaDriftVerified = true;
        }
        const postHealSec = await verifyStorePermissionsAndZeroPlaintext(
          storeDir,
          playbookId,
        );
        storePermsVerified =
          storePermsVerified && postHealSec.storePermsVerified;
        zeroPlaintextVerified =
          zeroPlaintextVerified && postHealSec.zeroPlaintextVerified;
      } else {
        assert.equal(outcome.mode, "fast_replay");
        assert.equal(outcome.healed, false);
        assert.equal(outcome.playbookVersion, runIdx < healAtRun ? 1 : 2);
        warmHits += 1;
        apiTokenSamples.push(apiTokens);
        runTokens = apiTokens;
        if (runIdx < healAtRun) {
          preHealSamples.push(runElapsedMs);
        } else {
          postHealSamples.push(runElapsedMs);
        }
      }

      allSamples.push(runElapsedMs);
      cumulativeMs = roundValue(cumulativeMs + runElapsedMs, 3);
      actualTotalTokens += runTokens;

      if (shouldSampleRun(runIdx, healAtRun, totalRuns)) {
        sampledCurve.push({
          run: runIdx,
          phase,
          mode: outcome.mode,
          playbookVersion: outcome.playbookVersion,
          healed: outcome.healed,
          elapsedMs: runElapsedMs,
          cumulativeMs,
          baselineCumulativeMs: roundValue(baselineSummary.meanMs * runIdx, 3),
          tokens: runTokens,
          baselineTokensCumulative: baselineDomTokensPerRun * runIdx,
        });
      }
    }

    // 3. Compact secondary verification for the alternate heal trigger
    const secondaryId = "catalog-secondary-verify";
    const secondaryCreds = { cairn_catalog: { x_api_key: SECRET_KEY_V1 } };
    const secondaryProbeUrl =
      trigger === "401"
        ? `${srv.baseUrl}/app?probe=drift`
        : `${srv.baseUrl}/app`;
    const secondarySeed = await runDistilledOrHeal({
      store,
      playbookId: secondaryId,
      inputs: { query: "Sensor" },
      replayOpts: { allowLoopback: true, credentials: secondaryCreds },
      reRecord: async () => {
        const rec = await runBrowserFlow({
          workerSpa,
          appUrl: secondaryProbeUrl,
          query: "Sensor",
          captureTap: true,
          captureSnapshot: false,
          serviceName: "cairn_catalog",
          playbookName: "Secondary Verify",
        });
        return {
          traces: rec.traces,
          distillOpts: {
            id: secondaryId,
            name: "Secondary Verify",
            origin: srv.baseUrl,
            serviceName: "cairn_catalog",
            sourceEngine: "worker-spa",
            recordedBrowserElapsedMs: Math.max(
              baselineSummary.meanMs,
              rec.browserElapsedMs,
            ),
          },
        };
      },
    });
    assert.equal(secondarySeed.ok, true);
    assert.equal(secondarySeed.playbookVersion, 1);

    let secondaryHealOutcome;
    if (trigger === "401") {
      srv.state.driftProbeMode = "v2";
      secondaryHealOutcome = await runDistilledOrHeal({
        store,
        playbookId: secondaryId,
        inputs: { query: "Sensor" },
        replayOpts: { allowLoopback: true, credentials: secondaryCreds },
        reRecord: async ({ reason }) => {
          assert.equal(reason, "schema_drift");
          const rec = await runBrowserFlow({
            workerSpa,
            appUrl: secondaryProbeUrl,
            query: "Sensor",
            captureTap: true,
            captureSnapshot: false,
            serviceName: "cairn_catalog",
            playbookName: "Secondary Verify",
          });
          return {
            traces: rec.traces,
            distillOpts: {
              id: secondaryId,
              name: "Secondary Verify",
              origin: srv.baseUrl,
              serviceName: "cairn_catalog",
              sourceEngine: "worker-spa",
              recordedBrowserElapsedMs: Math.max(
                baselineSummary.meanMs,
                rec.browserElapsedMs,
              ),
            },
          };
        },
      });
      assert.equal(secondaryHealOutcome.ok, true);
      assert.equal(secondaryHealOutcome.mode, "healed_replay");
      assert.equal(secondaryHealOutcome.healReason, "schema_drift");
      assert.ok((secondaryHealOutcome.schemaDrift?.length ?? 0) > 0);
      schemaDriftVerified = true;
    } else {
      srv.state.retireV1Auth = true;
      srv.state.apiVersion = "v2";
      srv.state.activeKey = SECRET_KEY_V2;
      secondaryHealOutcome = await runDistilledOrHeal({
        store,
        playbookId: secondaryId,
        inputs: { query: "Sensor" },
        replayOpts: { allowLoopback: true, credentials: secondaryCreds },
        reRecord: async ({ reason }) => {
          assert.equal(reason, "http_auth_401");
          secondaryCreds.cairn_catalog.x_api_key = SECRET_KEY_V2;
          const rec = await runBrowserFlow({
            workerSpa,
            appUrl: secondaryProbeUrl,
            query: "Sensor",
            captureTap: true,
            captureSnapshot: false,
            serviceName: "cairn_catalog",
            playbookName: "Secondary Verify",
          });
          return {
            traces: rec.traces,
            distillOpts: {
              id: secondaryId,
              name: "Secondary Verify",
              origin: srv.baseUrl,
              serviceName: "cairn_catalog",
              sourceEngine: "worker-spa",
              recordedBrowserElapsedMs: Math.max(
                baselineSummary.meanMs,
                rec.browserElapsedMs,
              ),
            },
          };
        },
      });
      assert.equal(secondaryHealOutcome.ok, true);
      assert.equal(secondaryHealOutcome.mode, "healed_replay");
      assert.equal(secondaryHealOutcome.healReason, "http_auth_401");
      auth401Verified = true;
    }

    const secondaryFollowUp = await runDistilledOrHeal({
      store,
      playbookId: secondaryId,
      inputs: { query: "Gateway" },
      replayOpts: { allowLoopback: true, credentials: secondaryCreds },
    });
    assert.equal(secondaryFollowUp.ok, true);
    assert.equal(secondaryFollowUp.mode, "fast_replay");
    assert.equal(secondaryFollowUp.playbookVersion, 2);

    const secondarySecCheck = await verifyStorePermissionsAndZeroPlaintext(
      storeDir,
      secondaryId,
    );
    storePermsVerified =
      storePermsVerified && secondarySecCheck.storePermsVerified;
    zeroPlaintextVerified =
      zeroPlaintextVerified && secondarySecCheck.zeroPlaintextVerified;

    const finalRecord = await store.get(playbookId);
    assert.ok(finalRecord, "Final v2 playbook record must exist");

    const overallSummary = summarizeLatencies(allSamples);
    const warmSamples = [...preHealSamples, ...postHealSamples];
    const warmSummary = summarizeLatencies(warmSamples);

    const totalLatencyMs = roundValue(cumulativeMs, 3);
    const healRecoveryMs = roundValue(autoHealSamples[0] ?? 0, 3);
    const amortizedSpeedup = roundValue(
      baseline100RunsEstMs / Math.max(0.01, totalLatencyMs),
      2,
    );
    const warmSpeedup = roundValue(
      baselineSummary.meanMs / Math.max(0.01, warmSummary.meanMs),
      2,
    );

    const avgApiTokensPerRun = roundValue(
      apiTokenSamples.reduce((a, b) => a + b, 0) /
        Math.max(1, apiTokenSamples.length),
      2,
    );
    const tokensSavedTotal = Math.max(
      0,
      baseline100RunsDomTokens - actualTotalTokens,
    );
    const tokensSavedPct =
      baseline100RunsDomTokens > 0
        ? roundValue((tokensSavedTotal / baseline100RunsDomTokens) * 100, 2)
        : 0;

    return {
      schemaVersion: "1.0",
      cairnVersion,
      timestamp: new Date().toISOString(),
      trigger,
      totalRuns,
      warmHits,
      heals,
      healRecoveryMs,
      totalLatencyMs,
      meanMs: overallSummary.meanMs,
      p50Ms: overallSummary.p50Ms,
      p95Ms: overallSummary.p95Ms,
      minMs: overallSummary.minMs,
      maxMs: overallSummary.maxMs,
      amortizedSpeedup,
      warmSpeedup,
      tokensSavedTotal,
      tokensSavedPct,
      zeroPlaintextVerified,
      storePermsVerified,
      auth401Verified,
      schemaDriftVerified,
      baseline: {
        engine: "worker-spa",
        runs: baselineSamples.length,
        meanMs: baselineSummary.meanMs,
        p50Ms: baselineSummary.p50Ms,
        p95Ms: baselineSummary.p95Ms,
        minMs: baselineSummary.minMs,
        maxMs: baselineSummary.maxMs,
        estimated100RunsMs: baseline100RunsEstMs,
        domTokensPerRun: baselineDomTokensPerRun,
        estimated100RunsDomTokens: baseline100RunsDomTokens,
      },
      tokens: {
        domTokensPerRun: baselineDomTokensPerRun,
        apiTokensPerRun: avgApiTokensPerRun,
        baseline100RunsTokens: baseline100RunsDomTokens,
        actual100RunsTokens: actualTotalTokens,
        tokensSavedTotal,
        tokensSavedPct,
      },
      phases: {
        coldRecord: summarizeLatencies(coldSamples),
        warmPreHeal: summarizeLatencies(preHealSamples),
        autoHeal: summarizeLatencies(autoHealSamples),
        warmPostHeal: summarizeLatencies(postHealSamples),
      },
      sampledCurve,
      storeStats: {
        schemaVersion: finalRecord.schemaVersion,
        id: finalRecord.id,
        version: finalRecord.version,
        healCount: finalRecord.healCount,
        lastStatus: finalRecord.lastStatus,
        stats: finalRecord.stats,
      },
      secondaryVerification: {
        trigger: trigger === "401" ? "schema_drift" : "401",
        healReason: secondaryHealOutcome.healReason,
        healed: secondaryHealOutcome.healed,
        playbookVersionBefore: 1,
        playbookVersionAfter: secondaryHealOutcome.playbookVersion,
        schemaDriftViolations: secondaryHealOutcome.schemaDrift?.length ?? 0,
        elapsedMs: roundValue(secondaryHealOutcome.elapsedMs, 3),
        verified: true,
      },
      fixtureStats: { ...srv.state.stats },
    };
  } finally {
    await workerSpa?.dispose().catch(() => {});
    await srv?.close().catch(() => {});
    await rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  }
}

const isDirectCli =
  process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;

if (isDirectCli) {
  const args = parsePlaybookHealArgs(process.argv.slice(2));
  if (args.help) {
    printUsage();
    process.exit(0);
  }

  const report = await runPlaybookHeal100Bench({
    runs: args.runs,
    trigger: args.trigger,
  });
  const serialized = `${JSON.stringify(report, null, 2)}\n`;
  if (args.out) {
    await mkdir(dirname(args.out), { recursive: true });
    await writeFile(args.out, serialized, "utf8");
  }
  process.stdout.write(serialized);
}
