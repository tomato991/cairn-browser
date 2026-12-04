// Deterministic Phase 1 Hybrid Engine Benchmark Harness.
// Spins up a local `node:http` server serving SSR docs, JSON-LD product list,
// Next.js `__NEXT_DATA__`, and SPA challenge fallback, then measures Tier-0
// latency/RSS/throughput vs stateful escalation latency.

import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  ChromeCdpEngine,
  createHybridEngineRouter,
} from "../../dist/src/engine/index.js";
import { round as roundValue } from "./stats.mjs";

const benchDir = dirname(fileURLToPath(import.meta.url));
const pkgDir = resolve(benchDir, "../..");

function parseArgs(argv) {
  const opts = {
    iterations: 20,
    out: null,
    json: true,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--iterations" && argv[i + 1]) {
      opts.iterations = Math.max(1, Number(argv[++i]) || 20);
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

function startEngineBenchServer() {
  const products = Array.from({ length: 12 }, (_, idx) => ({
    "@type": "Product",
    sku: `SKU-${100 + idx}`,
    name: `Cairn Sensor Node v${idx + 1}`,
    offers: { price: (29.99 + idx * 5).toFixed(2), priceCurrency: "USD" },
  }));

  const fixtures = {
    "/ssr-docs": `<!doctype html><html><head><title>Cairn Engine SPI Docs</title></head><body><header><nav><a href="/ssr-docs">Docs</a><a href="/jsonld-products">Catalog</a></nav></header><main><h1>Cairn Dual-Kernel SPI</h1><p>Zero-Chrome Tier-0 HTTP/DOM engine for high-throughput SSR extraction.</p><ul><li>Pre-flight classifier</li><li>Stateful escalation</li><li>PortableSessionBundle</li></ul></main></body></html>`,
    "/jsonld-products": `<!doctype html><html><head><title>Catalog - JSON-LD</title><script type="application/ld+json">${JSON.stringify({ "@context": "https://schema.org", "@type": "ItemList", itemListElement: products })}</script></head><body><main><h1>Hardware Catalog</h1>${products.map((p) => `<article data-sku="${p.sku}"><h2>${p.name}</h2><span>$${p.offers.price}</span><button>Add to cart</button></article>`).join("")}</main></body></html>`,
    "/nextjs-data": `<!doctype html><html><head><title>Next.js SSR Dashboard</title></head><body><div id="__next"><h1>Workspace Telemetry</h1><form><input id="filter" name="filter" value="active" /><button type="submit">Apply</button></form></div><script id="__NEXT_DATA__" type="application/json">${JSON.stringify({ props: { pageProps: { spaceCount: 8, tier0Ratio: 0.82 } }, page: "/dashboard" })}</script></body></html>`,
    "/spa-challenge": `<!doctype html><html><head><title>Just a moment...</title></head><body><div id="root"></div><div id="cf-challenge-running">Checking your browser before accessing app...</div><script>window.__NEEDS_BROWSER__ = true;</script></body></html>`,
  };

  const server = createServer((req, res) => {
    const path = (req.url || "/").split("?")[0];
    const html = fixtures[path] ?? fixtures["/ssr-docs"];
    res.writeHead(path === "/spa-challenge" ? 403 : 200, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Set-Cookie": "bench_sid=bench_token_val; Path=/; HttpOnly",
    });
    res.end(html);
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

function createTier0FallbackEngine() {
  let pageSeq = 0;
  const capabilities = {
    javascript: false,
    screenshots: false,
    webgl: false,
    authInteractive: false,
    softNavigation: true,
    cowFork: true,
    nativeTaint: true,
    zeroCopyDelta: true,
  };
  return {
    kind: "fast-http",
    displayName: "FastHttp Benchmark Shim",
    capabilities,
    async healthCheck() {
      return { ok: true, estimatedMemoryMb: 4 };
    },
    async createContext(name, ctxOpts) {
      const pages = [];
      return {
        id: `shim-ctx-${name}`,
        name,
        engineKind: "fast-http",
        async newPage() {
          pageSeq += 1;
          let currentUrl = "about:blank";
          let currentTitle = "";
          let currentHtml = "";
          let epoch = 0;
          let needsEscalation = null;
          const page = {
            id: `shim-page-${pageSeq}`,
            engineKind: "fast-http",
            capabilities,
            async url() {
              return currentUrl;
            },
            async title() {
              return currentTitle;
            },
            async navigate(url) {
              const t0 = performance.now();
              const res = await fetch(url);
              currentHtml = await res.text();
              currentUrl = res.url || url;
              epoch += 1;
              const titleMatch = /<title>([^<]*)<\/title>/i.exec(currentHtml);
              currentTitle = titleMatch ? titleMatch[1] : "";
              needsEscalation =
                res.status === 403 || currentHtml.includes("cf-challenge")
                  ? {
                      shouldEscalate: true,
                      reason: "waf_challenge",
                      confidence: 0.95,
                      detail: "Challenge shell detected",
                      signals: ["cf-challenge"],
                      recommendedTarget: "chrome-cdp",
                    }
                  : undefined;
              return {
                engine: "fast-http",
                url: currentUrl,
                status: res.status,
                title: currentTitle,
                epoch,
                elapsedMs: Math.max(0, Math.round(performance.now() - t0)),
                ...(needsEscalation ? { escalation: needsEscalation } : {}),
              };
            },
            async snapshot() {
              const t0 = performance.now();
              const text = currentHtml
                .replace(/<script[\s\S]*?<\/script>/gi, " ")
                .replace(/<[^>]+>/g, " ")
                .replace(/\s+/g, " ")
                .trim();
              return {
                engine: "fast-http",
                epoch,
                url: currentUrl,
                title: currentTitle,
                text,
                nodes: [],
                taintFlags: [],
                elapsedMs: Math.max(0, Math.round(performance.now() - t0)),
                estimatedTokens: Math.ceil(Buffer.byteLength(text, "utf8") / 4),
              };
            },
            async act() {
              return {
                ok: true,
                engine: "fast-http",
                url: currentUrl,
                epoch,
                elapsedMs: 0,
              };
            },
            async dehydrate() {
              return {
                schemaVersion: "1.0",
                sourceEngine: "fast-http",
                timestampMs: Date.now(),
                currentUrl,
                proxyBindingId: ctxOpts?.proxyBindingId,
                historyStack: [{ url: currentUrl, title: currentTitle }],
                viewport: {
                  width: 1280,
                  height: 720,
                  deviceScaleFactor: 1,
                  userAgent: "CairnBench/0.6",
                },
                cookies: [
                  {
                    name: "bench_sid",
                    value: "bench_token_val",
                    domain: new URL(currentUrl).hostname,
                    path: "/",
                  },
                ],
                storage: {
                  version: 1,
                  origins: [
                    {
                      origin: new URL(currentUrl).origin,
                      localStorage: [{ name: "benchMode", value: "tier0" }],
                    },
                  ],
                },
                ephemeralDomDraft: {
                  scrollPosition: { x: 0, y: 100 },
                  dirtyInputs: [
                    {
                      stableAnchor: { id: "filter", cssPath: "#filter" },
                      inputType: "text",
                      value: "active",
                    },
                  ],
                },
                taintManifest: [],
              };
            },
            async hydrate() {},
            async close() {},
          };
          pages.push(page);
          return page;
        },
        async listPages() {
          return pages;
        },
        async exportBundle() {
          return pages[0].dehydrate();
        },
        async importBundle(bundle) {
          const p = await this.newPage();
          await p.hydrate(bundle);
          return p;
        },
        async close() {},
      };
    },
  };
}

function createBenchChromeEngine() {
  let docSeq = 0;
  return new ChromeCdpEngine({
    cdpClient: {
      async call(method) {
        if (method === "Page.addScriptToEvaluateOnNewDocument") {
          docSeq += 1;
          return { identifier: `bench-script-${docSeq}` };
        }
        return {};
      },
    },
    egoRuntime: { listTaskSpaces: async () => [] },
    spaceFactory: async (name) => ({
      id: 1,
      name,
      async newPage() {
        let currentUrl = "about:blank";
        let currentTitle = "Chrome Page";
        return {
          async url() {
            return currentUrl;
          },
          async title() {
            return currentTitle;
          },
          async goto(url) {
            currentUrl = url;
            currentTitle = "Hydrated Chrome Page";
            return {};
          },
          async snapshot() {
            return `root\n  heading "Hydrated Chrome Page" [ref=@1]`;
          },
          async click() {
            return {};
          },
          async fill() {
            return {};
          },
          async evaluate() {
            return { replayed: 1 };
          },
          async close() {},
        };
      },
      async finish() {},
    }),
  });
}

async function resolveFastHttpEngine() {
  const candidate = join(pkgDir, "dist/src/engine/fast-http-engine.js");
  if (existsSync(candidate)) {
    const mod = await import(pathToFileURL(candidate).href);
    if (typeof mod.FastHttpDomEngine === "function") {
      return {
        engine: new mod.FastHttpDomEngine({ allowLoopback: true }),
        source: "FastHttpDomEngine",
      };
    }
  }
  return {
    engine: createTier0FallbackEngine(),
    source: "tier0-benchmark-shim",
  };
}

export async function runEngineBench(options = {}) {
  const iterations = options.iterations ?? 20;
  const server = await startEngineBenchServer();
  const { engine: fastHttp, source: fastHttpSource } =
    await resolveFastHttpEngine();
  const chromeCdp = createBenchChromeEngine();

  try {
    const router = createHybridEngineRouter({ fastHttp, chromeCdp });
    const ctx = await router.createContext("bench-space", {
      proxyBindingId: "bench-proxy",
    });

    const tier0Routes = ["/ssr-docs", "/jsonld-products", "/nextjs-data"];
    const tier0Metrics = {};
    const rssBefore = process.memoryUsage().rss;
    const benchStart = performance.now();

    for (const route of tier0Routes) {
      const latencies = [];
      let totalTokens = 0;
      const page = await ctx.newPage();
      const routeStart = performance.now();
      for (let i = 0; i < iterations; i += 1) {
        const t0 = performance.now();
        await page.navigate(`${server.baseUrl}${route}`);
        const snap = await page.snapshot({ mode: "interactive" });
        latencies.push(performance.now() - t0);
        totalTokens += snap.estimatedTokens;
      }
      const routeElapsedMs = performance.now() - routeStart;
      await page.close();
      latencies.sort((a, b) => a - b);
      const sum = latencies.reduce((acc, v) => acc + v, 0);
      tier0Metrics[route] = {
        iterations,
        meanMs: roundValue(sum / latencies.length, 3),
        p50Ms: percentile(latencies, 50),
        p95Ms: percentile(latencies, 95),
        pagesPerSec: roundValue(
          (iterations * 1000) / Math.max(1, routeElapsedMs),
          1,
        ),
        avgEstimatedTokens: Math.round(totalTokens / iterations),
      };
    }

    // Measure escalation latency on SPA challenge
    const escLatencies = [];
    for (let i = 0; i < Math.min(5, iterations); i += 1) {
      const escPage = await ctx.newPage();
      const t0 = performance.now();
      await escPage.navigate(`${server.baseUrl}/spa-challenge`);
      escLatencies.push(performance.now() - t0);
      await escPage.close();
    }
    escLatencies.sort((a, b) => a - b);

    const rssAfter = process.memoryUsage().rss;
    const telemetry = router.getTelemetry();
    const totalElapsedMs = roundValue(performance.now() - benchStart, 2);

    await ctx.close();
    await router.dispose();

    return {
      schemaVersion: "1.0",
      timestamp: new Date().toISOString(),
      fastHttpSource,
      iterations,
      totalElapsedMs,
      rssMb: {
        before: roundValue(rssBefore / (1024 * 1024), 2),
        after: roundValue(rssAfter / (1024 * 1024), 2),
        delta: roundValue((rssAfter - rssBefore) / (1024 * 1024), 2),
      },
      tier0Fixtures: tier0Metrics,
      escalation: {
        samples: escLatencies.length,
        p50Ms: percentile(escLatencies, 50),
        p95Ms: percentile(escLatencies, 95),
      },
      routerTelemetry: telemetry,
    };
  } finally {
    await server.close();
  }
}

const isDirectCli =
  process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;

if (isDirectCli) {
  const args = parseArgs(process.argv.slice(2));
  const report = await runEngineBench({ iterations: args.iterations });
  const serialized = `${JSON.stringify(report, null, 2)}\n`;
  if (args.out) {
    await mkdir(dirname(args.out), { recursive: true });
    await writeFile(args.out, serialized, "utf8");
  }
  process.stdout.write(serialized);
}
