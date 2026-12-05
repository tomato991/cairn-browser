// Cairn Live Public Web Adaptive Routing Benchmark (`npm run bench:live`):
// Direct public network by default (bypasses broken local 403 proxies).
// Exercises Tier-0 FastHttpDomEngine -> Tier-1 WorkerSpaEngine -> optional Tier-2
// headless Chrome via RemoteCdpEngine (`--remote-debugging-port=0`, strict cleanup).
// Honest classification: never bypasses WAF/403/CAPTCHA (`waf_or_challenge`),
// never fabricates live success when network is unavailable (`networkUnavailable: true`).

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  EscalationUnavailableError,
  FastHttpDomEngine,
  HybridEngineRouter,
  RemoteCdpEngine,
  WorkerSpaEngine,
  assertValidHttpUrl,
} from "../../dist/src/engine/index.js";
import { findChrome } from "../../dist/src/linux/launcher.js";
import { percentileNearestRank, round as roundValue } from "./stats.mjs";

const benchDir = dirname(fileURLToPath(import.meta.url));
const pkgDir = resolve(benchDir, "../..");

export const DEFAULT_PREFLIGHT_URLS = Object.freeze([
  "https://example.com/",
  "https://www.iana.org/domains/reserved",
]);

export const DEFAULT_LIVE_URLS = Object.freeze([
  // static-ssr (5)
  { id: "example", category: "static-ssr", url: "https://example.com/" },
  {
    id: "wikipedia-web-browser",
    category: "static-ssr",
    url: "https://en.wikipedia.org/wiki/Web_browser",
  },
  {
    id: "hacker-news",
    category: "static-ssr",
    url: "https://news.ycombinator.com/",
  },
  { id: "lobsters", category: "static-ssr", url: "https://lobste.rs/" },
  {
    id: "rfc-editor-9110",
    category: "static-ssr",
    url: "https://www.rfc-editor.org/rfc/rfc9110.html",
  },

  // docs (7)
  {
    id: "iana-reserved",
    category: "docs",
    url: "https://www.iana.org/domains/reserved",
  },
  {
    id: "mdn-html",
    category: "docs",
    url: "https://developer.mozilla.org/en-US/docs/Web/HTML",
  },
  { id: "nodejs", category: "docs", url: "https://nodejs.org/en" },
  {
    id: "github-docs",
    category: "docs",
    url: "https://docs.github.com/en",
  },
  {
    id: "python-docs",
    category: "docs",
    url: "https://docs.python.org/3/",
  },
  { id: "rust-lang", category: "docs", url: "https://www.rust-lang.org/" },
  { id: "go-dev-doc", category: "docs", url: "https://go.dev/doc/" },

  // dev-platform (5)
  {
    id: "github-explore",
    category: "dev-platform",
    url: "https://github.com/explore",
  },
  {
    id: "github-trending",
    category: "dev-platform",
    url: "https://github.com/trending",
  },
  {
    id: "gitlab-explore",
    category: "dev-platform",
    url: "https://gitlab.com/explore",
  },
  {
    id: "codeberg-explore",
    category: "dev-platform",
    url: "https://codeberg.org/explore/repos",
  },
  {
    id: "kernel-git",
    category: "dev-platform",
    url: "https://git.kernel.org/",
  },

  // registry (5)
  {
    id: "pypi-requests",
    category: "registry",
    url: "https://pypi.org/project/requests/",
  },
  {
    id: "npm-acorn",
    category: "registry",
    url: "https://www.npmjs.com/package/acorn",
  },
  {
    id: "crates-serde",
    category: "registry",
    url: "https://crates.io/crates/serde",
  },
  {
    id: "pkg-go-dev",
    category: "registry",
    url: "https://pkg.go.dev/net/http",
  },
  {
    id: "rubygems-rails",
    category: "registry",
    url: "https://rubygems.org/gems/rails",
  },

  // spa (6)
  { id: "react-dev", category: "spa", url: "https://react.dev/" },
  { id: "vuejs-org", category: "spa", url: "https://vuejs.org/" },
  { id: "svelte-dev", category: "spa", url: "https://svelte.dev/" },
  { id: "vite-dev", category: "spa", url: "https://vite.dev/" },
  { id: "angular-dev", category: "spa", url: "https://angular.dev/" },
  { id: "nuxt-com", category: "spa", url: "https://nuxt.com/" },

  // status-page (4)
  {
    id: "github-status",
    category: "status-page",
    url: "https://www.githubstatus.com/",
  },
  {
    id: "cloudflare-status",
    category: "status-page",
    url: "https://www.cloudflarestatus.com/",
  },
  {
    id: "npm-status",
    category: "status-page",
    url: "https://status.npmjs.org/",
  },
  {
    id: "python-status",
    category: "status-page",
    url: "https://status.python.org/",
  },
]);

const TIER2_ENGINES = new Set([
  "remote-cdp",
  "chrome-cdp",
  "firefox-bidi",
  "external-proc",
]);

const CHALLENGE_TEXT_PATTERNS = [
  /just a moment\.{0,3}$/i,
  /attention required!\s*\|\s*cloudflare/i,
  /checking your browser before accessing/i,
  /cf-turnstile|cf-challenge-running|challenges\.cloudflare\.com/i,
  /verify you are human|are you a robot|please complete the security check/i,
  /px-captcha|datadome|captcha-delivery\.com|g-recaptcha|h-captcha/i,
];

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

export function parseCategoryFilter(raw) {
  if (!raw) return null;
  const list = Array.isArray(raw) ? raw : String(raw).split(",");
  const normalized = list
    .map((s) => String(s).trim().toLowerCase())
    .filter(Boolean);
  return normalized.length > 0 ? Array.from(new Set(normalized)) : null;
}

function makeTargetId(rawUrl, index) {
  try {
    const u = new URL(rawUrl);
    const slug = `${u.hostname}${u.pathname}`
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40);
    return slug ? `${slug}-${index + 1}` : `custom-${index + 1}`;
  } catch {
    return `custom-${index + 1}`;
  }
}

export async function loadUrlFileTargets(
  filePath,
  { allowLoopback = false, allowPrivateNetwork = false } = {},
) {
  const resolvedPath = resolve(String(filePath));
  const raw = await readFile(resolvedPath, "utf8");
  const trimmed = raw.trim();
  const isJson =
    resolvedPath.toLowerCase().endsWith(".json") ||
    trimmed.startsWith("[") ||
    trimmed.startsWith("{");

  const entries = [];
  if (isJson) {
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      throw new Error(
        `Invalid JSON in --url-file (${resolvedPath}): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const items = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed?.targets)
        ? parsed.targets
        : Array.isArray(parsed?.urls)
          ? parsed.urls
          : null;
    if (!items) {
      throw new Error(
        `Invalid JSON --url-file (${resolvedPath}): expected array or { targets | urls }`,
      );
    }
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      if (typeof item === "string") {
        const url = item.trim();
        if (!url) continue;
        entries.push({
          id: makeTargetId(url, entries.length),
          category: "custom",
          url,
        });
      } else if (item && typeof item === "object") {
        const url = String(item.url ?? "").trim();
        const category =
          String(item.category ?? "custom")
            .trim()
            .toLowerCase() || "custom";
        const id =
          String(item.id ?? "").trim() || makeTargetId(url, entries.length);
        entries.push({ id, category, url });
      } else {
        throw new Error(
          `Invalid target entry at index ${i} in --url-file (${resolvedPath})`,
        );
      }
    }
  } else {
    const lines = raw.split(/\r?\n/);
    for (const rawLine of lines) {
      const cleaned = rawLine.replace(/(?:^|\s)#.*$/, "").trim();
      if (!cleaned) continue;
      const parts = cleaned.split(/\s+/);
      let id;
      let category = "custom";
      let url;
      if (parts.length === 1) {
        url = parts[0];
        id = makeTargetId(url, entries.length);
      } else if (parts.length === 2) {
        category = parts[0].toLowerCase() || "custom";
        url = parts[1];
        id = makeTargetId(url, entries.length);
      } else {
        id = parts[0];
        category = parts[1].toLowerCase() || "custom";
        url = parts[2];
      }
      entries.push({ id, category, url });
    }
  }

  // Validate every URL against SSRF policy before any network probe occurs.
  for (const entry of entries) {
    assertValidHttpUrl(entry.url, {
      allowLoopback,
      allowPrivateNetwork,
    });
  }

  return entries;
}

export function parseLiveBenchArgs(argv) {
  const opts = {
    out: null,
    timeoutMs: 5000,
    maxUrls: DEFAULT_LIVE_URLS.length,
    maxUrlsExplicit: false,
    urlFile: null,
    category: null,
    compareEngines: false,
    noChrome: false,
    offlineFallback: false,
    requireNetwork: false,
    simulateOffline: process.env.CAIRN_LIVE_BENCH_OFFLINE === "1",
    proxy: null,
    json: true,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--out" && argv[i + 1]) {
      opts.out = resolve(argv[++i]);
    } else if (arg === "--timeout-ms" && argv[i + 1]) {
      const parsed = Number(argv[++i]);
      if (Number.isFinite(parsed) && parsed > 0) {
        opts.timeoutMs = Math.max(500, Math.round(parsed));
      }
    } else if (arg === "--max-urls" && argv[i + 1]) {
      const parsed = Number(argv[++i]);
      if (Number.isFinite(parsed) && parsed >= 1) {
        opts.maxUrls = Math.max(1, Math.floor(parsed));
        opts.maxUrlsExplicit = true;
      }
    } else if (arg === "--url-file" && argv[i + 1]) {
      opts.urlFile = resolve(argv[++i]);
    } else if (arg === "--category" && argv[i + 1]) {
      const extra = parseCategoryFilter(argv[++i]);
      if (extra) {
        opts.category = Array.from(
          new Set([...(opts.category ?? []), ...extra]),
        );
      }
    } else if (arg === "--compare-engines") {
      opts.compareEngines = true;
    } else if (arg === "--no-chrome") {
      opts.noChrome = true;
    } else if (arg === "--offline-fallback") {
      opts.offlineFallback = true;
    } else if (arg === "--require-network") {
      opts.requireNetwork = true;
    } else if (arg === "--simulate-offline") {
      opts.simulateOffline = true;
    } else if (arg === "--proxy" && argv[i + 1]) {
      opts.proxy = String(argv[++i]).trim() || null;
    } else if (arg === "--json") {
      opts.json = true;
    } else if (arg === "--help" || arg === "-h") {
      opts.help = true;
    }
  }

  return opts;
}

export function printUsage() {
  process.stdout.write(
    [
      "Usage: node scripts/bench/live-web-bench.mjs [options]",
      "",
      "Options:",
      "  --out <path>          Write JSON report to <path>",
      "  --timeout-ms <ms>     Per-URL timeout in ms (default: 5000)",
      `  --max-urls <n>        Limit number of URLs evaluated (default: all ${DEFAULT_LIVE_URLS.length})`,
      "  --url-file <path>     Load custom URLs from .json or .txt (SSRF-validated)",
      "  --category <csv>      Filter targets by category (e.g. static-ssr,docs,spa)",
      "  --compare-engines     Compare fast-http vs worker-spa vs adaptive router",
      "  --no-chrome           Disable Tier-2 headless Chrome (Tier-0 + Tier-1 only)",
      "  --offline-fallback    Use built-in local multi-archetype server when offline",
      "  --require-network     Exit with code 2 if public network is unreachable",
      "  --simulate-offline    Simulate unreachable public network (no outbound probes)",
      "  --proxy <url>         Optional proxy URL for Tier-2 Chrome (default: direct)",
      "  -h, --help            Show this help message",
      "",
    ].join("\n"),
  );
}

export function summarizeLatencies(samples) {
  const valid = samples
    .map(Number)
    .filter((v) => Number.isFinite(v) && v >= 0)
    .sort((a, b) => a - b);
  if (valid.length === 0) {
    return {
      samples: 0,
      meanMs: 0,
      p50Ms: 0,
      p95Ms: 0,
      minMs: 0,
      maxMs: 0,
    };
  }
  const sum = valid.reduce((acc, v) => acc + v, 0);
  return {
    samples: valid.length,
    meanMs: roundValue(sum / valid.length, 3),
    p50Ms: roundValue(percentileNearestRank(valid, 50) ?? 0, 3),
    p95Ms: roundValue(percentileNearestRank(valid, 95) ?? 0, 3),
    minMs: roundValue(valid[0], 3),
    maxMs: roundValue(valid[valid.length - 1], 3),
  };
}

export async function detectPublicNetwork({
  urls = DEFAULT_PREFLIGHT_URLS,
  timeoutMs = 4000,
  fetchImpl = globalThis.fetch,
  simulateOffline = false,
} = {}) {
  const probeUrls = urls.slice(0, 2);
  if (simulateOffline) {
    return {
      checked: true,
      reachable: false,
      simulated: true,
      probes: probeUrls.map((url) => ({
        url,
        ok: false,
        status: null,
        elapsedMs: 0,
        error: "Simulated offline network",
      })),
    };
  }

  const probeTimeout = Math.min(Math.max(500, timeoutMs), 4000);
  const probes = await Promise.all(
    probeUrls.map(async (url) => {
      const started = performance.now();
      try {
        const res = await fetchImpl(url, {
          method: "GET",
          redirect: "follow",
          signal: AbortSignal.timeout(probeTimeout),
        });
        await res.body?.cancel().catch(() => {});
        return {
          url,
          ok: res.status > 0 && res.status < 500,
          status: res.status,
          elapsedMs: roundValue(performance.now() - started, 2),
          error: null,
        };
      } catch (err) {
        return {
          url,
          ok: false,
          status: null,
          elapsedMs: roundValue(performance.now() - started, 2),
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }),
  );

  return {
    checked: true,
    reachable: probes.some((p) => p.ok),
    simulated: false,
    probes,
  };
}

export function isWafOrChallengeResponse({
  status,
  title = "",
  text = "",
  escalation = null,
}) {
  if (status === 401 || status === 403 || status === 429 || status === 451) {
    return { matched: true, reason: `http_status_${status}` };
  }
  if (
    escalation?.shouldEscalate &&
    (escalation.reason === "waf_challenge" ||
      escalation.reason === "human_gate")
  ) {
    return { matched: true, reason: escalation.reason };
  }
  const combined = `${title}\n${text.slice(0, 2000)}`;
  for (const pattern of CHALLENGE_TEXT_PATTERNS) {
    if (pattern.test(title) || pattern.test(combined)) {
      return { matched: true, reason: "challenge_content_marker" };
    }
  }
  return { matched: false, reason: null };
}

export function classifyErrorOutcome(err) {
  const name = err instanceof Error ? err.name : "";
  const message = err instanceof Error ? err.message : String(err);
  const code =
    err && typeof err === "object" && "code" in err ? String(err.code) : "";
  const reason =
    err && typeof err === "object" && "reason" in err
      ? String(err.reason)
      : null;

  if (
    err instanceof EscalationUnavailableError ||
    code === "CAIRN_ESCALATION_TARGET_UNAVAILABLE"
  ) {
    if (reason === "waf_challenge" || reason === "human_gate") {
      return {
        outcome: "waf_or_challenge",
        reason,
        isEscalationUnavailable: true,
        message,
      };
    }
    return {
      outcome: "network_error",
      reason: reason ?? "escalation_unavailable",
      isEscalationUnavailable: true,
      message,
    };
  }

  if (
    name === "TimeoutError" ||
    name === "AbortError" ||
    /timed?\s*out|timeout|ETIMEDOUT/i.test(message)
  ) {
    return {
      outcome: "timeout",
      reason: "timeout",
      isEscalationUnavailable: false,
      message,
    };
  }

  return {
    outcome: "network_error",
    reason: "network_error",
    isEscalationUnavailable: false,
    message,
  };
}

async function withTimeout(promise, timeoutMs, label) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          const err = new Error(`${label} timed out after ${timeoutMs}ms`);
          err.name = "TimeoutError";
          reject(err);
        }, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function terminateChildProcess(child) {
  if (!child || (child.exitCode !== null && child.signalCode !== null)) {
    return;
  }
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  await new Promise((done) => {
    const killTimer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore already exited
      }
    }, 3000);
    killTimer.unref?.();
    child.once("exit", () => {
      clearTimeout(killTimer);
      done();
    });
    try {
      child.kill("SIGTERM");
    } catch {
      clearTimeout(killTimer);
      done();
    }
  });
}

async function launchHeadlessChrome(profileDir, { proxy = null } = {}) {
  const chromeBin = findChrome();
  if (!chromeBin) {
    return { available: false, reason: "Chrome binary not found" };
  }

  const args = [
    "--headless=new",
    "--remote-debugging-port=0",
    `--user-data-dir=${profileDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    "--disable-component-update",
    "--disable-gpu",
    "--disable-dev-shm-usage",
    ...(proxy ? [`--proxy-server=${proxy}`] : ["--no-proxy-server"]),
    "about:blank",
  ];

  const child = spawn(chromeBin, args, {
    stdio: ["ignore", "ignore", "pipe"],
  });

  let stderrBuf = "";
  let wsUrl;
  try {
    wsUrl = await new Promise((resolveWs, rejectWs) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        child.off("error", onError);
        child.off("exit", onExit);
        child.stderr.off("data", onData);
      };
      const onError = (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        rejectWs(err);
      };
      const onExit = (code) => {
        if (settled) return;
        settled = true;
        cleanup();
        rejectWs(
          new Error(
            `Chrome exited early (${code}): ${stderrBuf.slice(0, 400)}`,
          ),
        );
      };
      const onData = (chunk) => {
        if (settled) return;
        stderrBuf += String(chunk);
        const match = /DevTools listening on (ws:\/\/[^\s]+)/.exec(stderrBuf);
        if (match) {
          settled = true;
          cleanup();
          resolveWs(match[1]);
        }
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        rejectWs(
          new Error(
            `Timed out waiting for Chrome DevTools WS URL: ${stderrBuf.slice(0, 400)}`,
          ),
        );
      }, 10_000);
      timer.unref?.();

      child.on("error", onError);
      child.on("exit", onExit);
      child.stderr.on("data", onData);
    });
  } catch (err) {
    await terminateChildProcess(child);
    return {
      available: false,
      reason: err instanceof Error ? err.message : String(err),
    };
  }

  const parsedWs = new URL(wsUrl);
  return {
    available: true,
    binary: chromeBin,
    wsUrl,
    httpEndpoint: `http://${parsedWs.host}`,
    pid: child.pid ?? null,
    close: () => terminateChildProcess(child),
  };
}

export function startOfflineFallbackServer() {
  const server = createServer((req, res) => {
    const rawUrl = req.url || "/";
    const parsedUrl = new URL(rawUrl, "http://127.0.0.1");
    const path = parsedUrl.pathname;

    if (path === "/offline/ssr-docs") {
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end(`<!doctype html><html><head><title>Offline SSR Docs</title></head><body>
        <main>
          <h1>Cairn Offline SSR Reference</h1>
          <p>Deterministic static HTML article for Tier-0 FastHttpDomEngine.</p>
          <a href="/offline/jsonld-data">Next Fixture</a>
        </main>
      </body></html>`);
      return;
    }

    if (path === "/offline/jsonld-data") {
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end(`<!doctype html><html><head>
        <title>Offline JSON-LD Package</title>
        <script type="application/ld+json">{"@type":"SoftwareSourceCode","name":"cairn-offline-pkg"}</script>
      </head><body>
        <main><h1>Package Registry Fixture</h1><p>Deterministic metadata page.</p><button>Install</button></main>
      </body></html>`);
      return;
    }

    if (path === "/offline/nextjs-ssr") {
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end(`<!doctype html><html><head><title>Offline Next SSR</title></head><body>
        <main><h1>Framework Docs Fixture</h1><p>Server-rendered documentation page.</p><a href="/offline/ssr-docs">Docs Home</a></main>
        <script id="__NEXT_DATA__" type="application/json">{"props":{"pageProps":{"mode":"offline-fallback"}}}</script>
      </body></html>`);
      return;
    }

    if (path === "/api/offline/item") {
      setTimeout(() => {
        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
        });
        res.end(JSON.stringify({ label: "Hydrated Offline SPA Content" }));
      }, 15);
      return;
    }

    if (path === "/offline/spa-delayed") {
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end(`<!doctype html><html><head><title>Offline Delayed SPA</title></head><body>
        <div id="root"></div>
        <script>(async () => {
          const r = await fetch("/api/offline/item");
          const d = await r.json();
          document.getElementById("root").innerHTML = '<h1>' + d.label + '</h1><button id="spa-btn">Action</button>';
        })();</script>
      </body></html>`);
      return;
    }

    if (path === "/offline/spa-app") {
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end(`<!doctype html><html><head><title>Offline Client SPA</title></head><body>
        <div id="app"></div>
        <script>(() => {
          document.getElementById("app").innerHTML =
            '<h1>Client Rendered App</h1><nav><a href="/offline/ssr-docs">Docs</a></nav><button>Launch</button>';
        })();</script>
      </body></html>`);
      return;
    }

    if (path === "/offline/webgl-scene") {
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end(`<!doctype html><html><head><title>Offline WebGL Scene</title></head><body>
        <main><h1>WebGL Canvas Fixture</h1><canvas id="scene" width="320" height="240"></canvas></main>
        <script>try { document.getElementById("scene").getContext("webgl2"); } catch {}</script>
      </body></html>`);
      return;
    }

    if (path === "/offline/waf-challenge") {
      res.writeHead(403, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "cf-mitigated": "challenge",
      });
      res.end(`<!doctype html><html><head><title>Just a moment...</title></head><body>
        <div id="cf-challenge-running">Checking your browser before accessing... cf-turnstile</div>
      </body></html>`);
      return;
    }

    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("not found");
  });

  return new Promise((resolveStart) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const baseUrl = `http://127.0.0.1:${addr.port}`;
      resolveStart({
        baseUrl,
        targets: [
          {
            id: "offline-ssr-docs",
            category: "static-ssr",
            url: `${baseUrl}/offline/ssr-docs`,
          },
          {
            id: "offline-jsonld-data",
            category: "registry",
            url: `${baseUrl}/offline/jsonld-data`,
          },
          {
            id: "offline-nextjs-ssr",
            category: "docs",
            url: `${baseUrl}/offline/nextjs-ssr`,
          },
          {
            id: "offline-spa-delayed",
            category: "spa",
            url: `${baseUrl}/offline/spa-delayed`,
          },
          {
            id: "offline-spa-app",
            category: "spa",
            url: `${baseUrl}/offline/spa-app`,
          },
          {
            id: "offline-webgl-scene",
            category: "heavy-webgl",
            url: `${baseUrl}/offline/webgl-scene`,
          },
          {
            id: "offline-waf-challenge",
            category: "waf-challenge",
            url: `${baseUrl}/offline/waf-challenge`,
          },
        ],
        close: () => {
          server.closeAllConnections?.();
          return new Promise((done) => server.close(() => done()));
        },
      });
    });
  });
}

function emptyReport({
  cairnVersion,
  mode,
  status,
  networkUnavailable,
  liveNetworkVerified,
  tier2Available,
  tier2Engine,
  config,
  preflight,
  routerTelemetry = null,
  engineComparison = undefined,
}) {
  return {
    schemaVersion: "1.0",
    cairnVersion,
    timestamp: new Date().toISOString(),
    mode,
    status,
    liveNetworkVerified,
    networkUnavailable,
    tier2Available,
    tier2Engine,
    config,
    preflight,
    counts: {
      total: 0,
      succeeded: 0,
      ok: 0,
      escalated_ok: 0,
      empty_dom: 0,
      waf_or_challenge: 0,
      network_error: 0,
      timeout: 0,
    },
    routing: {
      tier0Final: 0,
      tier1Final: 0,
      tier2Final: 0,
      byFinalEngine: {},
      escalatedCount: 0,
      escalationRate: 0,
    },
    latencyMs: {
      overall: summarizeLatencies([]),
      succeededOnly: summarizeLatencies([]),
      byFinalEngine: {},
    },
    byCategory: {},
    routerTelemetry,
    ...(engineComparison !== undefined ? { engineComparison } : {}),
    results: [],
  };
}

function buildMetricsSummary(results) {
  const counts = {
    total: results.length,
    succeeded: 0,
    ok: 0,
    escalated_ok: 0,
    empty_dom: 0,
    waf_or_challenge: 0,
    network_error: 0,
    timeout: 0,
  };

  let tier0Final = 0;
  let tier1Final = 0;
  let tier2Final = 0;
  let escalatedCount = 0;
  const byFinalEngine = {};
  const samplesByEngine = {};
  const allSamples = [];
  const succeededSamples = [];
  const resultsByCategory = new Map();

  for (const item of results) {
    counts[item.outcome] = (counts[item.outcome] ?? 0) + 1;
    if (item.outcome === "ok" || item.outcome === "escalated_ok") {
      counts.succeeded += 1;
      succeededSamples.push(item.elapsedMs);
    }
    allSamples.push(item.elapsedMs);

    if (item.escalated) {
      escalatedCount += 1;
    }

    const eng = item.finalEngine;
    byFinalEngine[eng] = (byFinalEngine[eng] ?? 0) + 1;
    if (!samplesByEngine[eng]) {
      samplesByEngine[eng] = [];
    }
    samplesByEngine[eng].push(item.elapsedMs);

    if (eng === "fast-http") {
      tier0Final += 1;
    } else if (eng === "worker-spa") {
      tier1Final += 1;
    } else if (TIER2_ENGINES.has(eng)) {
      tier2Final += 1;
    }

    const cat = String(item.category || "uncategorized");
    if (!resultsByCategory.has(cat)) {
      resultsByCategory.set(cat, []);
    }
    resultsByCategory.get(cat).push(item);
  }

  const latencyByFinalEngine = {};
  for (const [eng, samples] of Object.entries(samplesByEngine)) {
    latencyByFinalEngine[eng] = summarizeLatencies(samples);
  }

  const byCategory = {};
  for (const [cat, catItems] of resultsByCategory.entries()) {
    const catCounts = {
      total: catItems.length,
      succeeded: 0,
      ok: 0,
      escalated_ok: 0,
      empty_dom: 0,
      waf_or_challenge: 0,
      network_error: 0,
      timeout: 0,
    };
    let catTier0 = 0;
    let catTier1 = 0;
    let catTier2 = 0;
    let catEscalated = 0;
    const catByFinalEngine = {};
    const catAllSamples = [];
    const catSucceededSamples = [];

    for (const item of catItems) {
      catCounts[item.outcome] = (catCounts[item.outcome] ?? 0) + 1;
      if (item.outcome === "ok" || item.outcome === "escalated_ok") {
        catCounts.succeeded += 1;
        catSucceededSamples.push(item.elapsedMs);
      }
      catAllSamples.push(item.elapsedMs);
      if (item.escalated) catEscalated += 1;
      const eng = item.finalEngine;
      catByFinalEngine[eng] = (catByFinalEngine[eng] ?? 0) + 1;
      if (eng === "fast-http") catTier0 += 1;
      else if (eng === "worker-spa") catTier1 += 1;
      else if (TIER2_ENGINES.has(eng)) catTier2 += 1;
    }

    byCategory[cat] = {
      ...catCounts,
      successRate:
        catItems.length > 0
          ? roundValue(catCounts.succeeded / catItems.length, 4)
          : 0,
      routing: {
        tier0Final: catTier0,
        tier1Final: catTier1,
        tier2Final: catTier2,
        byFinalEngine: catByFinalEngine,
        escalatedCount: catEscalated,
        escalationRate:
          catItems.length > 0
            ? roundValue(catEscalated / catItems.length, 4)
            : 0,
      },
      latencyMs: {
        overall: summarizeLatencies(catAllSamples),
        succeededOnly: summarizeLatencies(catSucceededSamples),
      },
    };
  }

  return {
    counts,
    routing: {
      tier0Final,
      tier1Final,
      tier2Final,
      byFinalEngine,
      escalatedCount,
      escalationRate:
        results.length > 0 ? roundValue(escalatedCount / results.length, 4) : 0,
    },
    latencyMs: {
      overall: summarizeLatencies(allSamples),
      succeededOnly: summarizeLatencies(succeededSamples),
      byFinalEngine: latencyByFinalEngine,
    },
    byCategory,
  };
}

async function evaluateSingleTarget({
  target,
  router,
  ctx,
  timeoutMs,
  allowLoopback,
}) {
  const started = performance.now();
  const routeDecision = router.decideRoute(target.url);
  const initialEngine = router.hasEngine(routeDecision.selected)
    ? routeDecision.selected
    : "fast-http";

  let page = null;
  try {
    assertValidHttpUrl(target.url, {
      allowLoopback,
      allowPrivateNetwork: false,
    });

    page = await ctx.newPage();
    const overallBudgetMs = Math.max(timeoutMs * 2 + 1000, 6000);
    const nav = await withTimeout(
      page.navigate(target.url, {
        timeoutMs,
        waitUntil: "quiescent",
      }),
      overallBudgetMs,
      `navigate(${target.url})`,
    );

    const finalEngine = page.engineKind;
    const escalated =
      page.escalationHistory.length > 0 || finalEngine !== initialEngine;
    const escalationPath = [
      initialEngine,
      ...page.escalationHistory.map((e) => e.toEngine),
    ];
    const escalationReason = page.escalationHistory.at(-1)?.reason ?? null;

    // Inspect status/escalation before snapshot; never attempt to solve/bypass WAF or CAPTCHA.
    const escalationWafEntry = page.escalationHistory.find(
      (e) => e.reason === "waf_challenge" || e.reason === "human_gate",
    );
    const preCheck = isWafOrChallengeResponse({
      status: nav.status,
      title: nav.title ?? "",
      text: "",
      escalation:
        nav.escalation ??
        (escalationWafEntry
          ? { shouldEscalate: true, reason: escalationWafEntry.reason }
          : null),
    });
    if (preCheck.matched) {
      return {
        id: target.id,
        category: target.category,
        url: target.url,
        finalUrl: nav.url || target.url,
        initialEngine,
        finalEngine,
        escalated,
        escalationPath,
        escalationReason: escalationReason ?? preCheck.reason,
        outcome: "waf_or_challenge",
        httpStatus: nav.status ?? null,
        title: nav.title ?? "",
        elapsedMs: roundValue(performance.now() - started, 2),
        nodeCount: 0,
        estimatedTokens: 0,
        error: `Challenge/block detected (${preCheck.reason}); skipped without bypass`,
      };
    }

    const snap = await withTimeout(
      page.snapshot({ mode: "full" }),
      timeoutMs,
      `snapshot(${target.url})`,
    );

    let postEscalation = null;
    if (typeof page.inspectEscalation === "function") {
      postEscalation = await withTimeout(
        page.inspectEscalation(),
        Math.min(timeoutMs, 3000),
        `inspectEscalation(${target.url})`,
      ).catch(() => null);
    }

    const postCheck = isWafOrChallengeResponse({
      status: nav.status,
      title: snap.title || nav.title || "",
      text: snap.text || "",
      escalation: postEscalation,
    });
    if (postCheck.matched) {
      return {
        id: target.id,
        category: target.category,
        url: target.url,
        finalUrl: snap.url || nav.url || target.url,
        initialEngine,
        finalEngine,
        escalated,
        escalationPath,
        escalationReason: escalationReason ?? postCheck.reason,
        outcome: "waf_or_challenge",
        httpStatus: nav.status ?? null,
        title: snap.title || nav.title || "",
        elapsedMs: roundValue(performance.now() - started, 2),
        nodeCount: 0,
        estimatedTokens: 0,
        error: `Challenge/block detected (${postCheck.reason}); skipped without bypass`,
      };
    }

    if (typeof nav.status === "number" && nav.status >= 400) {
      return {
        id: target.id,
        category: target.category,
        url: target.url,
        finalUrl: snap.url || nav.url || target.url,
        initialEngine,
        finalEngine,
        escalated,
        escalationPath,
        escalationReason,
        outcome: "network_error",
        httpStatus: nav.status,
        title: snap.title || nav.title || "",
        elapsedMs: roundValue(performance.now() - started, 2),
        nodeCount: snap.nodes.length,
        estimatedTokens: snap.estimatedTokens,
        error: `HTTP status ${nav.status}`,
      };
    }

    const isEmptyDom =
      snap.nodes.length === 0 && (snap.estimatedTokens ?? 0) === 0;
    return {
      id: target.id,
      category: target.category,
      url: target.url,
      finalUrl: snap.url || nav.url || target.url,
      initialEngine,
      finalEngine,
      escalated,
      escalationPath,
      escalationReason,
      outcome: isEmptyDom ? "empty_dom" : escalated ? "escalated_ok" : "ok",
      httpStatus: nav.status ?? 200,
      title: snap.title || nav.title || "",
      elapsedMs: roundValue(performance.now() - started, 2),
      nodeCount: snap.nodes.length,
      estimatedTokens: snap.estimatedTokens,
      error: isEmptyDom
        ? "Empty DOM extraction (nodeCount=0, estimatedTokens=0)"
        : null,
    };
  } catch (err) {
    const classified = classifyErrorOutcome(err);
    const currentEngine = page ? page.engineKind : initialEngine;
    const escalationHistory = page ? page.escalationHistory : [];
    const escalated =
      escalationHistory.length > 0 || currentEngine !== initialEngine;
    const escalationPath = [
      initialEngine,
      ...escalationHistory.map((e) => e.toEngine),
    ];

    // If Tier-2 is disabled (--no-chrome) and a non-WAF page already produced a valid
    // Tier-0/Tier-1 snapshot (e.g. page includes a <canvas> or editor widget alongside content),
    // report the pre-escalation state honestly instead of misclassifying as network_error.
    if (
      classified.isEscalationUnavailable &&
      classified.outcome !== "waf_or_challenge" &&
      page
    ) {
      const snap = await page.snapshot({ mode: "full" }).catch(() => null);
      if (
        snap &&
        (snap.nodes.length > 0 || (snap.estimatedTokens ?? 0) > 0) &&
        snap.text.trim().length > 0
      ) {
        const challengeCheck = isWafOrChallengeResponse({
          status: 200,
          title: snap.title || "",
          text: snap.text || "",
          escalation: null,
        });
        if (!challengeCheck.matched) {
          return {
            id: target.id,
            category: target.category,
            url: target.url,
            finalUrl: snap.url || target.url,
            initialEngine,
            finalEngine: currentEngine,
            escalated,
            escalationPath,
            escalationReason: classified.reason,
            outcome: escalated ? "escalated_ok" : "ok",
            httpStatus: 200,
            title: snap.title || "",
            elapsedMs: roundValue(performance.now() - started, 2),
            nodeCount: snap.nodes.length,
            estimatedTokens: snap.estimatedTokens,
            error: `Tier-2 escalation skipped (${classified.reason}); retained ${currentEngine} snapshot`,
          };
        }
      }
    }

    const finalEscalationReason = classified.isEscalationUnavailable
      ? (classified.reason ?? escalationHistory.at(-1)?.reason ?? null)
      : (escalationHistory.at(-1)?.reason ?? classified.reason ?? null);
    const isEmptyDomEscalation =
      classified.isEscalationUnavailable &&
      classified.reason === "empty_interactive_tree";
    const outcome = isEmptyDomEscalation ? "empty_dom" : classified.outcome;
    const isWafOutcome = outcome === "waf_or_challenge";
    return {
      id: target.id,
      category: target.category,
      url: target.url,
      finalUrl: target.url,
      initialEngine,
      finalEngine: currentEngine,
      escalated,
      escalationPath,
      escalationReason: finalEscalationReason,
      outcome,
      httpStatus: null,
      title: "",
      elapsedMs: roundValue(performance.now() - started, 2),
      nodeCount: 0,
      estimatedTokens: 0,
      error: isWafOutcome
        ? `Challenge/block detected (${finalEscalationReason ?? "waf_challenge"}); skipped without bypass`
        : isEmptyDomEscalation
          ? "Empty DOM extraction (nodeCount=0, estimatedTokens=0)"
          : classified.message,
    };
  } finally {
    if (page) {
      await page.close().catch(() => {});
    }
  }
}

async function evaluateSingleEngineTarget({
  engineKind,
  ctx,
  target,
  timeoutMs,
  allowLoopback,
}) {
  const started = performance.now();
  let page = null;
  try {
    assertValidHttpUrl(target.url, {
      allowLoopback,
      allowPrivateNetwork: false,
    });

    page = await ctx.newPage();
    const overallBudgetMs = Math.max(timeoutMs * 2 + 1000, 6000);
    const nav = await withTimeout(
      page.navigate(target.url, {
        timeoutMs,
        waitUntil: "quiescent",
      }),
      overallBudgetMs,
      `${engineKind}:navigate(${target.url})`,
    );

    const preCheck = isWafOrChallengeResponse({
      status: nav.status,
      title: nav.title ?? "",
      text: "",
      escalation: nav.escalation ?? null,
    });
    if (preCheck.matched) {
      return {
        id: target.id,
        category: target.category,
        url: target.url,
        engine: engineKind,
        outcome: "waf_or_challenge",
        escalationRequested: nav.escalation?.reason ?? preCheck.reason,
        httpStatus: nav.status ?? null,
        elapsedMs: roundValue(performance.now() - started, 2),
        nodeCount: 0,
        estimatedTokens: 0,
        error: `Challenge/block detected (${preCheck.reason}); skipped without bypass`,
      };
    }

    if (nav.escalation?.shouldEscalate) {
      return {
        id: target.id,
        category: target.category,
        url: target.url,
        engine: engineKind,
        outcome: "escalation_required",
        escalationRequested: nav.escalation.reason ?? "escalation_required",
        httpStatus: nav.status ?? null,
        elapsedMs: roundValue(performance.now() - started, 2),
        nodeCount: 0,
        estimatedTokens: 0,
        error: `Standalone ${engineKind} requires escalation (${nav.escalation.reason ?? "unknown"})`,
      };
    }

    const snap = await withTimeout(
      page.snapshot({ mode: "full" }),
      timeoutMs,
      `${engineKind}:snapshot(${target.url})`,
    );

    let postEscalation = null;
    if (typeof page.inspectEscalation === "function") {
      postEscalation = await withTimeout(
        page.inspectEscalation(),
        Math.min(timeoutMs, 3000),
        `${engineKind}:inspectEscalation(${target.url})`,
      ).catch(() => null);
    }

    const postCheck = isWafOrChallengeResponse({
      status: nav.status,
      title: snap.title || nav.title || "",
      text: snap.text || "",
      escalation: postEscalation,
    });
    if (postCheck.matched) {
      return {
        id: target.id,
        category: target.category,
        url: target.url,
        engine: engineKind,
        outcome: "waf_or_challenge",
        escalationRequested: postEscalation?.reason ?? postCheck.reason,
        httpStatus: nav.status ?? null,
        elapsedMs: roundValue(performance.now() - started, 2),
        nodeCount: 0,
        estimatedTokens: 0,
        error: `Challenge/block detected (${postCheck.reason}); skipped without bypass`,
      };
    }

    if (postEscalation?.shouldEscalate) {
      return {
        id: target.id,
        category: target.category,
        url: target.url,
        engine: engineKind,
        outcome: "escalation_required",
        escalationRequested: postEscalation.reason ?? "escalation_required",
        httpStatus: nav.status ?? null,
        elapsedMs: roundValue(performance.now() - started, 2),
        nodeCount: snap.nodes.length,
        estimatedTokens: snap.estimatedTokens,
        error: `Standalone ${engineKind} requires escalation (${postEscalation.reason ?? "unknown"})`,
      };
    }

    if (typeof nav.status === "number" && nav.status >= 400) {
      return {
        id: target.id,
        category: target.category,
        url: target.url,
        engine: engineKind,
        outcome: "network_error",
        escalationRequested: null,
        httpStatus: nav.status,
        elapsedMs: roundValue(performance.now() - started, 2),
        nodeCount: snap.nodes.length,
        estimatedTokens: snap.estimatedTokens,
        error: `HTTP status ${nav.status}`,
      };
    }

    const isEmptyDom =
      snap.nodes.length === 0 && (snap.estimatedTokens ?? 0) === 0;
    return {
      id: target.id,
      category: target.category,
      url: target.url,
      engine: engineKind,
      outcome: isEmptyDom ? "empty_dom" : "ok",
      escalationRequested: null,
      httpStatus: nav.status ?? 200,
      elapsedMs: roundValue(performance.now() - started, 2),
      nodeCount: snap.nodes.length,
      estimatedTokens: snap.estimatedTokens,
      error: isEmptyDom
        ? "Empty DOM extraction (nodeCount=0, estimatedTokens=0)"
        : null,
    };
  } catch (err) {
    const classified = classifyErrorOutcome(err);
    return {
      id: target.id,
      category: target.category,
      url: target.url,
      engine: engineKind,
      outcome: classified.outcome,
      escalationRequested: classified.reason ?? null,
      httpStatus: null,
      elapsedMs: roundValue(performance.now() - started, 2),
      nodeCount: 0,
      estimatedTokens: 0,
      error: classified.message,
    };
  } finally {
    if (page) {
      await page.close().catch(() => {});
    }
  }
}

function summarizeStandaloneEngineResults(items) {
  const summary = {
    total: items.length,
    succeeded: 0,
    ok: 0,
    empty_dom: 0,
    escalation_required: 0,
    waf_or_challenge: 0,
    network_error: 0,
    timeout: 0,
    successRate: 0,
    avgTokens: 0,
    latencyMs: {
      overall: summarizeLatencies([]),
      succeededOnly: summarizeLatencies([]),
    },
  };
  const allSamples = [];
  const okSamples = [];
  let tokenSum = 0;
  let tokenCount = 0;

  for (const item of items) {
    summary[item.outcome] = (summary[item.outcome] ?? 0) + 1;
    allSamples.push(item.elapsedMs);
    if (item.outcome === "ok") {
      summary.succeeded += 1;
      okSamples.push(item.elapsedMs);
      tokenSum += item.estimatedTokens ?? 0;
      tokenCount += 1;
    }
  }
  summary.successRate =
    items.length > 0 ? roundValue(summary.succeeded / items.length, 4) : 0;
  summary.avgTokens = tokenCount > 0 ? roundValue(tokenSum / tokenCount, 2) : 0;
  summary.latencyMs = {
    overall: summarizeLatencies(allSamples),
    succeededOnly: summarizeLatencies(okSamples),
  };
  return summary;
}

function buildEngineComparisonReport({
  targets,
  fastHttpResults,
  workerSpaResults,
  adaptiveResults,
  adaptiveSummary,
  tier2Available,
  tier2Engine,
}) {
  let adaptiveTokenSum = 0;
  let adaptiveTokenCount = 0;
  for (const item of adaptiveResults) {
    if (item.outcome === "ok" || item.outcome === "escalated_ok") {
      adaptiveTokenSum += item.estimatedTokens ?? 0;
      adaptiveTokenCount += 1;
    }
  }

  const fastByIdx = fastHttpResults;
  const workerByIdx = workerSpaResults;
  const adaptiveByIdx = adaptiveResults;

  const perTarget = targets.map((t, i) => {
    const f = fastByIdx[i];
    const w = workerByIdx[i];
    const a = adaptiveByIdx[i];
    return {
      id: t.id,
      category: t.category,
      url: t.url,
      "fast-http": f
        ? {
            outcome: f.outcome,
            elapsedMs: f.elapsedMs,
            nodeCount: f.nodeCount,
            estimatedTokens: f.estimatedTokens,
            escalationRequested: f.escalationRequested,
          }
        : null,
      "worker-spa": w
        ? {
            outcome: w.outcome,
            elapsedMs: w.elapsedMs,
            nodeCount: w.nodeCount,
            estimatedTokens: w.estimatedTokens,
            escalationRequested: w.escalationRequested,
          }
        : null,
      adaptive: a
        ? {
            outcome: a.outcome,
            finalEngine: a.finalEngine,
            escalated: a.escalated,
            escalationPath: a.escalationPath,
            elapsedMs: a.elapsedMs,
            nodeCount: a.nodeCount,
            estimatedTokens: a.estimatedTokens,
          }
        : null,
    };
  });

  return {
    engines: ["fast-http", "worker-spa", "adaptive"],
    tier2Available,
    tier2Engine,
    summary: {
      "fast-http": summarizeStandaloneEngineResults(fastHttpResults),
      "worker-spa": summarizeStandaloneEngineResults(workerSpaResults),
      adaptive: {
        ...adaptiveSummary.counts,
        successRate:
          adaptiveSummary.counts.total > 0
            ? roundValue(
                adaptiveSummary.counts.succeeded / adaptiveSummary.counts.total,
                4,
              )
            : 0,
        tier0Final: adaptiveSummary.routing.tier0Final,
        tier1Final: adaptiveSummary.routing.tier1Final,
        tier2Final: adaptiveSummary.routing.tier2Final,
        escalationRate: adaptiveSummary.routing.escalationRate,
        avgTokens:
          adaptiveTokenCount > 0
            ? roundValue(adaptiveTokenSum / adaptiveTokenCount, 2)
            : 0,
        latencyMs: {
          overall: adaptiveSummary.latencyMs.overall,
          succeededOnly: adaptiveSummary.latencyMs.succeededOnly,
        },
      },
    },
    perTarget,
  };
}

export async function runLiveWebBench(options = {}) {
  const maxUrlsExplicit =
    options.maxUrlsExplicit ?? options.maxUrls !== undefined;
  const opts = {
    timeoutMs: 5000,
    maxUrls: DEFAULT_LIVE_URLS.length,
    urlFile: null,
    category: null,
    compareEngines: false,
    noChrome: false,
    offlineFallback: false,
    requireNetwork: false,
    simulateOffline: process.env.CAIRN_LIVE_BENCH_OFFLINE === "1",
    proxy: null,
    ...options,
  };

  const categoryFilter = parseCategoryFilter(opts.category);
  const loadedUrlFileTargets = opts.urlFile
    ? await loadUrlFileTargets(opts.urlFile, {
        allowLoopback: false,
        allowPrivateNetwork: false,
      })
    : null;

  const cairnVersion = await loadCairnVersion();
  const preflight =
    opts.preflightResult ??
    (await detectPublicNetwork({
      urls: opts.preflightUrls ?? DEFAULT_PREFLIGHT_URLS,
      timeoutMs: Math.min(opts.timeoutMs, 4000),
      fetchImpl: opts.preflightFetchImpl ?? globalThis.fetch,
      simulateOffline: opts.simulateOffline,
    }));

  const isOfflineMode = !preflight.reachable;
  if (isOfflineMode && !opts.offlineFallback) {
    const emptySummary = buildMetricsSummary([]);
    return emptyReport({
      cairnVersion,
      mode: "live",
      status: "network_unavailable",
      networkUnavailable: true,
      liveNetworkVerified: false,
      tier2Available: false,
      tier2Engine: null,
      config: {
        maxUrls: opts.maxUrls,
        timeoutMs: opts.timeoutMs,
        urlFile: opts.urlFile,
        category: categoryFilter,
        compareEngines: opts.compareEngines,
        noChrome: opts.noChrome,
        offlineFallback: opts.offlineFallback,
        requireNetwork: opts.requireNetwork,
        allowLoopback: false,
        allowPrivateNetwork: false,
        proxy: opts.proxy,
      },
      preflight,
      engineComparison: opts.compareEngines
        ? buildEngineComparisonReport({
            targets: [],
            fastHttpResults: [],
            workerSpaResults: [],
            adaptiveResults: [],
            adaptiveSummary: emptySummary,
            tier2Available: false,
            tier2Engine: null,
          })
        : undefined,
    });
  }

  let offlineServer = null;
  let chromeProfileDir = null;
  let chromeInstance = null;
  let fastHttp = null;
  let workerSpa = null;
  let remoteCdp = null;
  let router = null;
  let ctx = null;
  let fastHttpCmpCtx = null;
  let workerSpaCmpCtx = null;

  try {
    const mode = isOfflineMode ? "offline-fallback" : "live";
    const allowLoopback = isOfflineMode;

    let sourceList;
    if (isOfflineMode) {
      offlineServer = opts.offlineServerFactory
        ? await opts.offlineServerFactory()
        : await startOfflineFallbackServer();
      sourceList = offlineServer.targets;
    } else if (loadedUrlFileTargets) {
      sourceList = loadedUrlFileTargets;
    } else {
      sourceList = opts.urls ?? DEFAULT_LIVE_URLS;
    }

    if (categoryFilter) {
      const catSet = new Set(categoryFilter);
      sourceList = sourceList.filter((t) =>
        catSet.has(String(t.category ?? "").toLowerCase()),
      );
    }

    const useCustomLimit =
      !isOfflineMode &&
      (loadedUrlFileTargets !== null || opts.urls !== undefined) &&
      !maxUrlsExplicit;
    const effectiveMaxUrls = useCustomLimit ? sourceList.length : opts.maxUrls;
    const targets = sourceList.slice(0, effectiveMaxUrls);

    let tier2Available = false;
    let tier2Engine = null;

    if (opts.injectedTier2Engine) {
      remoteCdp = opts.injectedTier2Engine;
      const health = await remoteCdp.healthCheck().catch(() => ({ ok: false }));
      if (health.ok) {
        tier2Available = true;
        tier2Engine = remoteCdp.kind;
      } else {
        remoteCdp = null;
      }
    } else if (!opts.noChrome) {
      chromeProfileDir = await mkdtemp(
        join(tmpdir(), "cairn-live-bench-chrome-"),
      );
      chromeInstance = await launchHeadlessChrome(chromeProfileDir, {
        proxy: opts.proxy,
      });
      if (chromeInstance.available) {
        const candidateCdp = new RemoteCdpEngine({
          httpEndpoint: chromeInstance.httpEndpoint,
          timeoutMs: Math.max(opts.timeoutMs, 8000),
          // Local Chrome DevTools endpoint is on 127.0.0.1; target URLs still obey assertValidHttpUrl().
          allowLoopback: true,
          allowPrivateNetwork: false,
        });
        const health = await candidateCdp
          .healthCheck()
          .catch(() => ({ ok: false }));
        if (health.ok) {
          remoteCdp = candidateCdp;
          tier2Available = true;
          tier2Engine = "remote-cdp";
        } else {
          await candidateCdp.dispose().catch(() => {});
        }
      }
    }

    fastHttp = new FastHttpDomEngine({
      timeoutMs: opts.timeoutMs,
      allowLoopback,
      allowPrivateNetwork: false,
      ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
    });
    workerSpa = new WorkerSpaEngine({
      poolSize: 2,
      maxWorkers: 4,
      wallClockTimeoutMs: Math.max(opts.timeoutMs, 6000),
      quiescenceTimeoutMs: Math.min(opts.timeoutMs, 3000),
      allowLoopback,
      allowPrivateNetwork: false,
      ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
    });

    router = new HybridEngineRouter({
      fastHttp,
      workerSpa,
      ...(remoteCdp ? { remoteCdp } : {}),
    });
    ctx = await router.createContext(`cairn-bench-${mode}`);

    const results = [];
    for (const target of targets) {
      const res = await evaluateSingleTarget({
        target,
        router,
        ctx,
        timeoutMs: opts.timeoutMs,
        allowLoopback,
      });
      results.push(res);
    }

    const routerTelemetry = router.getTelemetry();
    const summary = buildMetricsSummary(results);
    const { counts, routing, latencyMs, byCategory } = summary;
    const liveNetworkVerified =
      mode === "live" && !isOfflineMode && counts.succeeded > 0;

    let engineComparison;
    if (opts.compareEngines) {
      fastHttpCmpCtx = await fastHttp.createContext(
        `cairn-bench-cmp-fast-http-${mode}`,
      );
      workerSpaCmpCtx = await workerSpa.createContext(
        `cairn-bench-cmp-worker-spa-${mode}`,
      );
      const fastHttpResults = [];
      const workerSpaResults = [];
      for (const target of targets) {
        fastHttpResults.push(
          await evaluateSingleEngineTarget({
            engineKind: "fast-http",
            ctx: fastHttpCmpCtx,
            target,
            timeoutMs: opts.timeoutMs,
            allowLoopback,
          }),
        );
        workerSpaResults.push(
          await evaluateSingleEngineTarget({
            engineKind: "worker-spa",
            ctx: workerSpaCmpCtx,
            target,
            timeoutMs: opts.timeoutMs,
            allowLoopback,
          }),
        );
      }
      engineComparison = buildEngineComparisonReport({
        targets,
        fastHttpResults,
        workerSpaResults,
        adaptiveResults: results,
        adaptiveSummary: summary,
        tier2Available,
        tier2Engine,
      });
    }

    return {
      schemaVersion: "1.0",
      cairnVersion,
      timestamp: new Date().toISOString(),
      mode,
      status: mode === "offline-fallback" ? "offline_fallback" : "ok",
      liveNetworkVerified,
      networkUnavailable: isOfflineMode,
      tier2Available,
      tier2Engine,
      config: {
        maxUrls: effectiveMaxUrls,
        timeoutMs: opts.timeoutMs,
        urlFile: opts.urlFile,
        category: categoryFilter,
        compareEngines: opts.compareEngines,
        noChrome: opts.noChrome,
        offlineFallback: opts.offlineFallback,
        requireNetwork: opts.requireNetwork,
        allowLoopback,
        allowPrivateNetwork: false,
        proxy: opts.proxy,
      },
      preflight,
      counts,
      routing,
      latencyMs,
      byCategory,
      routerTelemetry,
      ...(engineComparison !== undefined ? { engineComparison } : {}),
      results,
    };
  } finally {
    if (fastHttpCmpCtx) {
      await fastHttpCmpCtx.close().catch(() => {});
    }
    if (workerSpaCmpCtx) {
      await workerSpaCmpCtx.close().catch(() => {});
    }
    if (ctx) {
      await ctx.close().catch(() => {});
    }
    if (router) {
      await router.dispose().catch(() => {});
    }
    if (chromeInstance?.close) {
      await chromeInstance.close().catch(() => {});
    }
    if (chromeProfileDir) {
      await rm(chromeProfileDir, {
        recursive: true,
        force: true,
        maxRetries: 6,
        retryDelay: 100,
      }).catch(() => {});
    }
    if (offlineServer) {
      await offlineServer.close().catch(() => {});
    }
  }
}

const isDirectCli =
  process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;

if (isDirectCli) {
  const args = parseLiveBenchArgs(process.argv.slice(2));
  if (args.help) {
    printUsage();
    process.exit(0);
  }

  const report = await runLiveWebBench(args);
  const serialized = `${JSON.stringify(report, null, 2)}\n`;
  if (args.out) {
    await mkdir(dirname(args.out), { recursive: true });
    await writeFile(args.out, serialized, "utf8");
  }
  process.stdout.write(serialized);

  if (
    args.requireNetwork &&
    report.networkUnavailable &&
    report.mode === "live"
  ) {
    process.exitCode = 2;
  }
}
