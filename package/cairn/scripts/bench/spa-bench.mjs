// Deterministic Phase 6B Tri-Tier Engine & Worker-SPA Benchmark Harness.
// Zero external network: uses a local `node:http` fixture server and measures:
//   1. Tier-0 SSR (`fast-http`) latency
//   2. Tier-1 40ms delayed fetch SPA (`worker-spa` Quiescence) latency & RSS
//   3. Vue reactive list + `getBoundingClientRect()` virtual scroll layout
//   4. 500-node `computeLayout2d` p50/p95
//   5. `external-proc` (`stdio` and `unix` socket) latency via `mock-external-engine.mjs`

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  ExternalProcEngine,
  computeLayout2d,
  createTriTierEngineRouter,
} from "../../dist/src/engine/index.js";
import { round as roundValue } from "./stats.mjs";

const benchDir = dirname(fileURLToPath(import.meta.url));
const pkgDir = resolve(benchDir, "../..");
const mockExtScript = join(pkgDir, "scripts/mock-external-engine.mjs");

function parseArgs(argv) {
  const opts = {
    iterations: 15,
    out: null,
    json: true,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--iterations" && argv[i + 1]) {
      opts.iterations = Math.max(1, Number(argv[++i]) || 15);
    } else if (arg === "--out" && argv[i + 1]) {
      opts.out = resolve(argv[++i]);
    } else if (arg === "--json") {
      opts.json = true;
    }
  }
  return opts;
}

function percentile(sorted, pct) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((pct / 100) * sorted.length) - 1),
  );
  return roundValue(sorted[idx], 3);
}

function summarizeLatencies(samples, totalElapsedMs) {
  const sorted = [...samples].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  return {
    samples: sorted.length,
    meanMs: sorted.length > 0 ? roundValue(sum / sorted.length, 3) : 0,
    p50Ms: percentile(sorted, 50),
    p95Ms: percentile(sorted, 95),
    minMs: sorted.length > 0 ? roundValue(sorted[0], 3) : 0,
    maxMs: sorted.length > 0 ? roundValue(sorted[sorted.length - 1], 3) : 0,
    ...(totalElapsedMs !== undefined
      ? {
          pagesPerSec: roundValue(
            (sorted.length * 1000) / Math.max(1, totalElapsedMs),
            1,
          ),
        }
      : {}),
  };
}

function startSpaBenchServer() {
  const server = createServer((req, res) => {
    const urlPath = (req.url || "/").split("?")[0];

    if (urlPath === "/ssr") {
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end(`<!doctype html><html><head><title>Cairn Tier-0 SSR</title></head><body>
        <main>
          <h1>Cairn Tier-0 SSR Benchmark</h1>
          <p>Static server-rendered documentation page with zero JS hydration required.</p>
          <nav><a href="/ssr">Home</a><a href="/spa-delayed">SPA</a></nav>
        </main>
      </body></html>`);
      return;
    }

    if (urlPath === "/api/catalog") {
      setTimeout(() => {
        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
        });
        res.end(
          JSON.stringify({
            items: [
              { id: "n1", name: "Edge Sensor A1", status: "online" },
              { id: "n2", name: "Gateway Hub B2", status: "online" },
              { id: "n3", name: "Actuator Node C3", status: "standby" },
            ],
          }),
        );
      }, 40);
      return;
    }

    if (urlPath === "/spa-delayed") {
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end(`<!doctype html><html><head><title>Cairn Delayed Fetch SPA</title></head><body>
        <div id="root"></div>
        <script>
          (async function () {
            const resp = await fetch("/api/catalog");
            const data = await resp.json();
            const root = document.getElementById("root");
            const listHtml = data.items
              .map((item) => '<li data-id="' + item.id + '">' + item.name + ' (' + item.status + ')</li>')
              .join("");
            root.innerHTML =
              '<h1>Catalog Loaded</h1><ul id="catalog-list">' +
              listHtml +
              '</ul><button id="refresh-btn">Refresh</button>';
          })();
        </script>
      </body></html>`);
      return;
    }

    if (urlPath === "/vue-vscroll") {
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end(`<!doctype html><html><head><title>Vue Virtual Scroll</title></head><body>
        <div id="app"></div>
        <script>
          (function () {
            const app = document.getElementById("app");
            const container = document.createElement("div");
            container.id = "vscroll-viewport";
            container.style.width = "640px";
            container.style.height = "280px";
            container.style.overflow = "auto";
            app.appendChild(container);

            const items = Array.from({ length: 80 }, (_, idx) => ({
              id: idx + 1,
              label: "Reactive Row #" + (idx + 1),
            }));

            function renderVisibleSlice(scrollTop) {
              const rowHeight = 36;
              const start = Math.max(0, Math.floor(scrollTop / rowHeight));
              const visibleCount = 8;
              const slice = items.slice(start, start + visibleCount);
              container.innerHTML = slice
                .map(
                  (row) =>
                    '<div class="vrow" style="display:block;height:36px;width:600px"><button class="row-btn">' +
                    row.label +
                    "</button></div>",
                )
                .join("");
            }

            renderVisibleSlice(0);
            if (typeof ResizeObserver === "function") {
              const ro = new ResizeObserver(() => {
                renderVisibleSlice(container.scrollTop || 0);
              });
              ro.observe(container);
            }
            const rect = container.getBoundingClientRect();
            window.__VSCROLL_RECT__ = {
              width: rect.width,
              height: rect.height,
              rowCount: container.querySelectorAll(".vrow").length,
            };
          })();
        </script>
      </body></html>`);
      return;
    }

    if (urlPath === "/ext-fixture") {
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end(`<!doctype html><html><head><title>External Proc Fixture</title></head><body>
        <main><h1>External Kernel Page</h1><button id="ext-action">Execute</button></main>
      </body></html>`);
      return;
    }

    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("not found");
  });

  return new Promise((resolveStart) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolveStart({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

function buildLayoutBenchmarkTree(targetNodes = 500) {
  let count = 0;
  const nextUid = (prefix) => {
    count += 1;
    return `${prefix}-${count}`;
  };

  const navItems = Array.from({ length: 5 }, (_, idx) => ({
    uid: nextUid("nav"),
    tag: "a",
    role: "link",
    text: `Menu ${idx + 1}`,
    style: {
      display: "inline-block",
      padding: "6px 12px",
      fontSize: "14px",
    },
    children: [],
  }));

  const header = {
    uid: nextUid("header"),
    tag: "header",
    role: "banner",
    style: {
      display: "flex",
      flexDirection: "row",
      justifyContent: "space-between",
      width: "1280px",
      height: "56px",
      padding: "8px 16px",
    },
    children: navItems,
  };

  const cards = [];
  // Build 4-node cards until reaching targetNodes - 2 (reserve 2 for modal & hidden taint)
  while (count + 4 < targetNodes - 3) {
    const idx = cards.length + 1;
    cards.push({
      uid: nextUid("card"),
      tag: "article",
      style: {
        display: "flex",
        flexDirection: "column",
        padding: "12px",
        gap: "6px",
        border: "1px solid #ccc",
      },
      children: [
        {
          uid: nextUid("title"),
          tag: "h3",
          role: "heading",
          text: `节点 Sensor #${idx}`,
          style: { fontSize: "16px", display: "block" },
          children: [],
        },
        {
          uid: nextUid("price"),
          tag: "span",
          text: `$${(19.99 + (idx % 50)).toFixed(2)}`,
          style: { fontSize: "14px", display: "block" },
          children: [],
        },
        {
          uid: nextUid("btn"),
          tag: "button",
          role: "button",
          text: "Inspect",
          style: { display: "inline-block", width: "96px", height: "32px" },
          children: [],
        },
      ],
    });
  }

  const grid = {
    uid: nextUid("grid"),
    tag: "main",
    role: "main",
    style: {
      display: "grid",
      gridTemplateColumns: "repeat(4, 1fr)",
      gap: "12px",
      padding: "16px",
      width: "1280px",
    },
    children: cards,
  };

  const modal = {
    uid: nextUid("modal"),
    tag: "div",
    role: "dialog",
    attrs: { "aria-modal": "true" },
    style: {
      position: "fixed",
      top: "0px",
      left: "0px",
      width: "320px",
      height: "180px",
      zIndex: "100",
      backgroundColor: "rgba(0, 0, 0, 0.5)",
    },
    children: [],
  };

  const hiddenNode = {
    uid: nextUid("taint"),
    tag: "div",
    text: "Hidden benchmark taint",
    style: { opacity: "0.01", fontSize: "12px", display: "block" },
    children: [],
  };

  // Pad remaining nodes if needed to hit exact targetNodes
  const rootChildren = [header, grid, modal, hiddenNode];
  while (count + 1 < targetNodes) {
    rootChildren.push({
      uid: nextUid("pad"),
      tag: "span",
      text: "p",
      style: { display: "inline-block", width: "10px", height: "10px" },
      children: [],
    });
  }

  const root = {
    uid: nextUid("body"),
    tag: "body",
    style: { display: "block", width: "1280px" },
    children: rootChildren,
  };

  return { root, nodeCount: count };
}

async function waitForUnixSocket(socketPath, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ok = await new Promise((resolveConn) => {
      const sock = connect(socketPath, () => {
        sock.end();
        resolveConn(true);
      });
      sock.once("error", () => {
        resolveConn(false);
      });
    });
    if (ok) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for unix socket ${socketPath}`);
}

export async function runSpaBench(options = {}) {
  const iterations = options.iterations ?? 15;
  const server = await startSpaBenchServer();
  const tmpSockDir = await mkdtemp(join(tmpdir(), "cairn-spa-bench-"));
  const unixSocketPath = join(tmpSockDir, "ext-engine.sock");
  let unixServerProc = null;

  const router = createTriTierEngineRouter({
    fastHttp: { allowLoopback: true },
    workerSpa: { poolSize: 2, allowLoopback: true },
    chromeCdp: false,
  });

  const extStdio = new ExternalProcEngine({
    transport: {
      mode: "stdio",
      command: process.execPath,
      args: [mockExtScript, "--stdio"],
    },
  });

  let extUnix = null;

  try {
    const ctx = await router.createContext("spa-bench-space", {
      isolation: "shared",
    });

    // 1. Tier-0 SSR benchmark
    const tier0Samples = [];
    const tier0Page = await ctx.newPage();
    const tier0Start = performance.now();
    for (let i = 0; i < iterations; i += 1) {
      const t0 = performance.now();
      const nav = await tier0Page.navigate(`${server.baseUrl}/ssr`);
      assert.equal(nav.engine, "fast-http");
      await tier0Page.snapshot({ mode: "interactive" });
      tier0Samples.push(performance.now() - t0);
    }
    const tier0Elapsed = performance.now() - tier0Start;
    await tier0Page.close();

    // 2. Tier-1 40ms delayed fetch SPA (escalation + warm-pool Quiescence)
    const escSamples = [];
    const spaSamples = [];
    const quiescenceWaits = [];
    let settledCount = 0;

    // Measure fast-http -> worker-spa cold escalation on first 3 iterations
    for (let i = 0; i < Math.min(3, iterations); i += 1) {
      const p = await ctx.newPage();
      const t0 = performance.now();
      const nav = await p.navigate(`${server.baseUrl}/spa-delayed`, {
        waitUntil: "quiescent",
      });
      assert.equal(p.engineKind, "worker-spa");
      assert.equal(nav.engine, "worker-spa");
      assert.equal(nav.quiescence?.reason, "settled");
      const snap = await p.snapshot({ mode: "full" });
      assert.match(snap.text, /Edge Sensor A1/);
      escSamples.push(performance.now() - t0);
      await p.close();
    }

    // Measure warm-pool Tier-1 worker-spa navigations (40ms delayed fetch)
    const spaPage = await ctx.newPage(`${server.baseUrl}/spa-delayed`);
    assert.equal(spaPage.engineKind, "worker-spa");
    const spaStart = performance.now();
    for (let i = 0; i < iterations; i += 1) {
      const t0 = performance.now();
      const nav = await spaPage.navigate(`${server.baseUrl}/spa-delayed`, {
        waitUntil: "quiescent",
      });
      const snap = await spaPage.snapshot({ mode: "full" });
      assert.equal(nav.engine, "worker-spa");
      assert.match(snap.text, /Edge Sensor A1/);
      if (nav.quiescence) {
        quiescenceWaits.push(nav.quiescence.waitedMs);
        if (nav.quiescence.reason === "settled") settledCount += 1;
      }
      spaSamples.push(performance.now() - t0);
    }
    const spaElapsed = performance.now() - spaStart;
    await spaPage.close();

    // 3. Vue virtual scrolling + getBoundingClientRect + includeLayout
    const vueSamples = [];
    let lastVscrollRect = null;
    const vuePage = await ctx.newPage();
    for (let i = 0; i < Math.min(10, iterations); i += 1) {
      const t0 = performance.now();
      await vuePage.navigate(`${server.baseUrl}/vue-vscroll`, {
        waitUntil: "quiescent",
      });
      const snap = await vuePage.snapshot({
        mode: "interactive",
        includeLayout: true,
      });
      assert.equal(vuePage.engineKind, "worker-spa");
      assert.ok(
        snap.nodes.some(
          (n) =>
            n.boundingBox &&
            n.boundingBox.width > 0 &&
            n.boundingBox.height > 0,
        ),
        "Vue virtual scroll snapshot must carry non-zero layout boundingBox",
      );
      lastVscrollRect = await vuePage.evaluate(() => window.__VSCROLL_RECT__);
      assert.ok(lastVscrollRect && lastVscrollRect.height > 0);
      assert.ok(lastVscrollRect.rowCount >= 8);
      vueSamples.push(performance.now() - t0);
    }
    await vuePage.close();

    // 4. 500-node computeLayout2d p50/p95 benchmark
    const { root: layoutTree, nodeCount } = buildLayoutBenchmarkTree(500);
    const viewport = { width: 1280, height: 720 };
    for (let w = 0; w < 5; w += 1) {
      computeLayout2d(layoutTree, viewport);
    }
    const layoutSamples = [];
    let lastLayout = null;
    for (let i = 0; i < 30; i += 1) {
      const t0 = performance.now();
      lastLayout = computeLayout2d(layoutTree, viewport);
      layoutSamples.push(performance.now() - t0);
    }
    const layoutSummary = summarizeLatencies(layoutSamples);
    assert.ok(
      layoutSummary.p95Ms <= 10,
      `500-node computeLayout2d p95 (${layoutSummary.p95Ms}ms) exceeded 10ms budget`,
    );

    // 5. external-proc stdio + unix socket benchmarks
    const extStdioCtx = await extStdio.createContext("ext-stdio-bench");
    const extStdioPage = await extStdioCtx.newPage();
    const extStdioSamples = [];
    for (let i = 0; i < Math.min(10, iterations); i += 1) {
      const t0 = performance.now();
      await extStdioPage.navigate(`${server.baseUrl}/ext-fixture`);
      const snap = await extStdioPage.snapshot({ mode: "interactive" });
      assert.equal(snap.engine, "external-proc");
      extStdioSamples.push(performance.now() - t0);
    }
    await extStdioCtx.close();

    unixServerProc = spawn(
      process.execPath,
      [mockExtScript, "--unix", unixSocketPath],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    await waitForUnixSocket(unixSocketPath);
    extUnix = new ExternalProcEngine({
      transport: {
        mode: "unix",
        socketPath: unixSocketPath,
      },
    });
    const extUnixCtx = await extUnix.createContext("ext-unix-bench");
    const extUnixPage = await extUnixCtx.newPage();
    const extUnixSamples = [];
    for (let i = 0; i < Math.min(10, iterations); i += 1) {
      const t0 = performance.now();
      await extUnixPage.navigate(`${server.baseUrl}/ext-fixture`);
      const snap = await extUnixPage.snapshot({ mode: "interactive" });
      assert.equal(snap.engine, "external-proc");
      extUnixSamples.push(performance.now() - t0);
    }
    await extUnixCtx.close();

    const health = await router.healthCheck();
    const workerRssMb = health["worker-spa"]?.estimatedMemoryMb ?? null;
    const telemetry = router.getTelemetry();
    const sortedQuiescence = [...quiescenceWaits].sort((a, b) => a - b);

    await ctx.close();

    return {
      schemaVersion: "1.0",
      timestamp: new Date().toISOString(),
      iterations,
      tier0Ssr: summarizeLatencies(tier0Samples, tier0Elapsed),
      tier0ToTier1Escalation: summarizeLatencies(escSamples),
      tier1DelayedSpa: {
        ...summarizeLatencies(spaSamples, spaElapsed),
        fetchDelayMs: 40,
        quiescenceSettledCount: settledCount,
        quiescenceP50Ms: percentile(sortedQuiescence, 50),
        quiescenceP95Ms: percentile(sortedQuiescence, 95),
        workerEstimatedMemoryMb: workerRssMb,
      },
      vueVirtualScroll: {
        ...summarizeLatencies(vueSamples),
        rect: lastVscrollRect,
      },
      layout2d500Nodes: {
        nodeCount,
        ...layoutSummary,
        occludedCount: lastLayout?.occludedIds?.length ?? 0,
        hiddenTaintCount: lastLayout?.hiddenTaints?.length ?? 0,
      },
      externalProc: {
        stdio: summarizeLatencies(extStdioSamples),
        unix: summarizeLatencies(extUnixSamples),
      },
      routerTelemetry: telemetry,
    };
  } finally {
    await router.dispose().catch(() => {});
    await extStdio.dispose().catch(() => {});
    if (extUnix) await extUnix.dispose().catch(() => {});
    if (unixServerProc && !unixServerProc.killed) {
      unixServerProc.kill("SIGTERM");
      await new Promise((done) => {
        unixServerProc.once("close", done);
        setTimeout(done, 1000);
      });
    }
    await server.close();
    await rm(tmpSockDir, { recursive: true, force: true }).catch(() => {});
  }
}

const isDirectCli =
  process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;

if (isDirectCli) {
  const args = parseArgs(process.argv.slice(2));
  const report = await runSpaBench({ iterations: args.iterations });
  const serialized = `${JSON.stringify(report, null, 2)}\n`;
  if (args.out) {
    await mkdir(dirname(args.out), { recursive: true });
    await writeFile(args.out, serialized, "utf8");
  }
  process.stdout.write(serialized);
}
