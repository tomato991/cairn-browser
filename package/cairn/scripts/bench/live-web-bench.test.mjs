import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_LIVE_URLS,
  classifyErrorOutcome,
  detectPublicNetwork,
  isWafOrChallengeResponse,
  loadCairnVersion,
  parseLiveBenchArgs,
  runLiveWebBench,
} from "./live-web-bench.mjs";

const benchDir = dirname(fileURLToPath(import.meta.url));
const pkgDir = resolve(benchDir, "../..");
const scriptPath = join(benchDir, "live-web-bench.mjs");

function runCliSubprocess(args, envOverrides = {}) {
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

function createMockTier2Engine() {
  let ctxSeq = 0;
  let pageSeq = 0;
  let disposed = false;
  let closeCount = 0;

  return {
    kind: "remote-cdp",
    displayName: "Mock Remote CDP Tier-2",
    capabilities: {
      javascript: true,
      screenshots: true,
      webgl: true,
      authInteractive: true,
      softNavigation: true,
      cowFork: false,
      nativeTaint: false,
      zeroCopyDelta: false,
    },
    get stats() {
      return { disposed, closeCount };
    },
    async healthCheck() {
      return { ok: !disposed, estimatedMemoryMb: 120 };
    },
    async createContext(name) {
      ctxSeq += 1;
      const pages = [];
      return {
        id: `mock-tier2-ctx-${ctxSeq}`,
        name,
        engineKind: "remote-cdp",
        async newPage() {
          pageSeq += 1;
          let currentUrl = "about:blank";
          let currentTitle = "";
          let epoch = 0;
          return {
            id: `mock-tier2-page-${pageSeq}`,
            engineKind: "remote-cdp",
            capabilities: {
              javascript: true,
              screenshots: true,
              webgl: true,
              authInteractive: true,
              softNavigation: true,
              cowFork: false,
              nativeTaint: false,
              zeroCopyDelta: false,
            },
            async url() {
              return currentUrl;
            },
            async title() {
              return currentTitle;
            },
            async navigate(url) {
              currentUrl = url;
              epoch += 1;
              const isWaf = url.includes("waf");
              currentTitle = isWaf ? "Just a moment..." : "Mock Tier-2 WebGL";
              return {
                engine: "remote-cdp",
                url: currentUrl,
                status: isWaf ? 403 : 200,
                title: currentTitle,
                epoch,
                elapsedMs: 5,
              };
            },
            async snapshot() {
              const isWaf = currentUrl.includes("waf");
              return {
                engine: "remote-cdp",
                epoch,
                url: currentUrl,
                title: currentTitle,
                text: isWaf
                  ? "Checking your browser before accessing"
                  : "WebGL Canvas Rendered",
                nodes: isWaf
                  ? []
                  : [
                      {
                        ref: 1,
                        role: "heading",
                        name: "WebGL Canvas Rendered",
                        tag: "h1",
                        cssPath: "h1",
                      },
                    ],
                taintFlags: [],
                elapsedMs: 1,
                estimatedTokens: 12,
              };
            },
            async act() {
              return {
                ok: true,
                engine: "remote-cdp",
                url: currentUrl,
                epoch,
                elapsedMs: 1,
              };
            },
            async dehydrate() {
              return {
                schemaVersion: "1.0",
                sourceEngine: "remote-cdp",
                timestampMs: Date.now(),
                currentUrl,
                historyStack: [{ url: currentUrl, title: currentTitle }],
                viewport: {
                  width: 1280,
                  height: 720,
                  deviceScaleFactor: 1,
                  userAgent: "MockTier2",
                },
                cookies: [],
                storage: { version: 1, origins: [] },
                ephemeralDomDraft: {
                  scrollPosition: { x: 0, y: 0 },
                  dirtyInputs: [],
                },
                taintManifest: [],
              };
            },
            async hydrate(bundle) {
              await this.navigate(bundle.currentUrl);
            },
            async close() {},
          };
        },
        async listPages() {
          return pages;
        },
        async exportBundle() {
          throw new Error("not implemented");
        },
        async importBundle(bundle) {
          const p = await this.newPage();
          await p.hydrate(bundle);
          return p;
        },
        async close() {
          closeCount += 1;
        },
      };
    },
    async dispose() {
      disposed = true;
    },
  };
}

test("parseLiveBenchArgs parses defaults and flags accurately", () => {
  const defaults = parseLiveBenchArgs([]);
  assert.equal(defaults.timeoutMs, 5000);
  assert.equal(defaults.maxUrls, DEFAULT_LIVE_URLS.length);
  assert.ok(DEFAULT_LIVE_URLS.length >= 12 && DEFAULT_LIVE_URLS.length <= 16);
  assert.equal(defaults.noChrome, false);
  assert.equal(defaults.offlineFallback, false);
  assert.equal(defaults.requireNetwork, false);
  assert.equal(defaults.proxy, null);

  const parsed = parseLiveBenchArgs([
    "--out",
    "artifacts/live.json",
    "--timeout-ms",
    "3500",
    "--max-urls",
    "8",
    "--no-chrome",
    "--offline-fallback",
    "--require-network",
    "--simulate-offline",
    "--proxy",
    "http://127.0.0.1:8888",
  ]);
  assert.ok(parsed.out.endsWith("artifacts/live.json"));
  assert.equal(parsed.timeoutMs, 3500);
  assert.equal(parsed.maxUrls, 8);
  assert.equal(parsed.noChrome, true);
  assert.equal(parsed.offlineFallback, true);
  assert.equal(parsed.requireNetwork, true);
  assert.equal(parsed.simulateOffline, true);
  assert.equal(parsed.proxy, "http://127.0.0.1:8888");
});

test("detectPublicNetwork and runLiveWebBench report networkUnavailable honestly without proxy false-positives", async () => {
  const preflight = await detectPublicNetwork({
    fetchImpl: async () => {
      throw new TypeError("fetch failed");
    },
    timeoutMs: 1000,
  });
  assert.equal(preflight.checked, true);
  assert.equal(preflight.reachable, false);
  assert.equal(preflight.probes.length, 2);

  const report = await runLiveWebBench({
    simulateOffline: true,
    noChrome: true,
  });
  const expectedVersion = await loadCairnVersion();
  assert.equal(report.schemaVersion, "1.0");
  assert.equal(report.cairnVersion, expectedVersion);
  assert.equal(report.mode, "live");
  assert.equal(report.status, "network_unavailable");
  assert.equal(report.networkUnavailable, true);
  assert.equal(report.liveNetworkVerified, false);
  assert.equal(report.tier2Available, false);
  assert.equal(report.counts.total, 0);
  assert.deepEqual(report.results, []);
});

test("CLI --require-network exits with code 2 and writes report when network is unavailable", async () => {
  const workDir = await mkdtemp(join(tmpdir(), "cairn-live-bench-test-"));
  const outPath = join(workDir, "out", "live-report.json");
  try {
    const res = await runCliSubprocess([
      "--simulate-offline",
      "--require-network",
      "--no-chrome",
      "--out",
      outPath,
    ]);
    assert.equal(res.code, 2, `stderr=${res.stderr}`);
    const parsedStdout = JSON.parse(res.stdout);
    const parsedFile = JSON.parse(await readFile(outPath, "utf8"));
    assert.deepEqual(parsedStdout, parsedFile);
    assert.equal(parsedStdout.mode, "live");
    assert.equal(parsedStdout.status, "network_unavailable");
    assert.equal(parsedStdout.networkUnavailable, true);
    assert.equal(parsedStdout.liveNetworkVerified, false);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test("offline-fallback exercises local multi-archetype server across Tier-0, Tier-1, and Tier-2 escalation", async () => {
  const expectedVersion = await loadCairnVersion();
  const mockTier2 = createMockTier2Engine();

  const report = await runLiveWebBench({
    simulateOffline: true,
    offlineFallback: true,
    injectedTier2Engine: mockTier2,
    timeoutMs: 4000,
  });

  assert.equal(report.cairnVersion, expectedVersion);
  assert.equal(report.mode, "offline-fallback");
  assert.equal(report.status, "offline_fallback");
  assert.equal(report.networkUnavailable, true);
  assert.equal(report.liveNetworkVerified, false);
  assert.equal(report.tier2Available, true);
  assert.equal(report.tier2Engine, "remote-cdp");

  assert.equal(report.counts.total, 7);
  assert.equal(report.counts.ok, 3);
  assert.equal(report.counts.escalated_ok, 3);
  assert.equal(report.counts.waf_or_challenge, 1);
  assert.equal(report.counts.network_error, 0);
  assert.equal(report.counts.timeout, 0);

  assert.equal(report.routing.tier0Final, 3);
  assert.equal(report.routing.tier1Final, 2);
  assert.equal(report.routing.tier2Final, 2);
  assert.equal(report.routing.escalatedCount, 4);
  assert.ok(report.routing.escalationRate > 0.5);

  assert.equal(report.routerTelemetry.tier0ToTier1Count, 2);
  assert.equal(report.routerTelemetry.remoteCdpCount, 2);
  assert.equal(report.latencyMs.overall.samples, 7);
  assert.ok(report.latencyMs.byFinalEngine["fast-http"]);
  assert.ok(report.latencyMs.byFinalEngine["worker-spa"]);
  assert.ok(report.latencyMs.byFinalEngine["remote-cdp"]);
  assert.equal(mockTier2.stats.disposed, true);
});

test("WAF/403/CAPTCHA, timeout, network_error, and SSRF loopback rejection are classified honestly", async () => {
  assert.deepEqual(
    isWafOrChallengeResponse({ status: 403, title: "Forbidden" }),
    { matched: true, reason: "http_status_403" },
  );
  assert.deepEqual(
    isWafOrChallengeResponse({
      status: 200,
      title: "Verify",
      text: "Please complete the security check h-captcha",
    }),
    { matched: true, reason: "challenge_content_marker" },
  );
  const timeoutErr = new Error("Request timed out");
  timeoutErr.name = "TimeoutError";
  assert.equal(classifyErrorOutcome(timeoutErr).outcome, "timeout");

  const mockFetch = async (url) => {
    if (url.includes("/ssr")) {
      return new Response(
        `<!doctype html><html><head><title>SSR</title></head><body><main><h1>Static Page</h1><p>Content</p><a href="/more">More</a></main></body></html>`,
        { status: 200, headers: { "content-type": "text/html" } },
      );
    }
    if (url.includes("/spa")) {
      return new Response(
        `<!doctype html><html><head><title>SPA</title></head><body><div id="app"></div><script>document.getElementById("app").innerHTML = "<h1>Hydrated</h1><button>Go</button>";</script></body></html>`,
        { status: 200, headers: { "content-type": "text/html" } },
      );
    }
    if (url.includes("/waf-403")) {
      return new Response(
        `<!doctype html><html><head><title>Just a moment...</title></head><body><div id="cf-challenge-running">cf-turnstile</div></body></html>`,
        {
          status: 403,
          headers: {
            "content-type": "text/html",
            "cf-mitigated": "challenge",
          },
        },
      );
    }
    if (url.includes("/captcha-200")) {
      return new Response(
        `<!doctype html><html><head><title>Security Check</title></head><body><div class="g-recaptcha" data-sitekey="abc">Verify you are human</div></body></html>`,
        { status: 200, headers: { "content-type": "text/html" } },
      );
    }
    if (url.includes("/slow")) {
      const err = new Error("The operation was aborted due to timeout");
      err.name = "TimeoutError";
      throw err;
    }
    throw new TypeError("fetch failed");
  };

  const report = await runLiveWebBench({
    noChrome: true,
    timeoutMs: 2000,
    preflightResult: {
      checked: true,
      reachable: true,
      simulated: true,
      probes: [],
    },
    fetchImpl: mockFetch,
    urls: [
      {
        id: "ssr",
        category: "static-ssr",
        url: "https://mock-ssr.example/ssr",
      },
      { id: "spa", category: "spa", url: "https://mock-spa.example/spa" },
      {
        id: "waf",
        category: "registry",
        url: "https://mock-waf.example/waf-403",
      },
      {
        id: "captcha",
        category: "docs",
        url: "https://mock-cap.example/captcha-200",
      },
      { id: "slow", category: "news", url: "https://mock-slow.example/slow" },
      {
        id: "down",
        category: "news",
        url: "https://mock-down.example/unreachable",
      },
      {
        id: "ssrf-loopback",
        category: "ssrf",
        url: "http://127.0.0.1:8080/internal",
      },
    ],
  });

  assert.equal(report.mode, "live");
  assert.equal(report.networkUnavailable, false);
  assert.equal(report.liveNetworkVerified, true);
  assert.equal(report.counts.total, 7);
  assert.equal(report.counts.ok, 1);
  assert.equal(report.counts.escalated_ok, 1);
  assert.equal(report.counts.waf_or_challenge, 2);
  assert.equal(report.counts.timeout, 1);
  assert.equal(report.counts.network_error, 2);

  const byId = Object.fromEntries(report.results.map((r) => [r.id, r]));
  assert.equal(byId.ssr.outcome, "ok");
  assert.equal(byId.spa.outcome, "escalated_ok");
  assert.equal(byId.spa.finalEngine, "worker-spa");
  assert.equal(byId.waf.outcome, "waf_or_challenge");
  assert.equal(byId.captcha.outcome, "waf_or_challenge");
  assert.equal(byId.slow.outcome, "timeout");
  assert.equal(byId.down.outcome, "network_error");
  assert.equal(byId["ssrf-loopback"].outcome, "network_error");
  assert.match(byId["ssrf-loopback"].error, /loopback|blocked/i);
});

test("CLI --offline-fallback runs isolated local fixtures cleanly with zero leaked temp dirs", async () => {
  const beforeTmp = new Set(
    (await readdir(tmpdir())).filter((name) =>
      name.startsWith("cairn-live-bench-chrome-"),
    ),
  );
  const workDir = await mkdtemp(join(tmpdir(), "cairn-live-bench-cli-"));
  const outPath = join(workDir, "offline-report.json");
  try {
    const res = await runCliSubprocess([
      "--simulate-offline",
      "--offline-fallback",
      "--no-chrome",
      "--max-urls",
      "5",
      "--out",
      outPath,
    ]);
    assert.equal(res.code, 0, `stderr=${res.stderr}`);
    const report = JSON.parse(res.stdout);
    assert.equal(report.mode, "offline-fallback");
    assert.equal(report.status, "offline_fallback");
    assert.equal(report.networkUnavailable, true);
    assert.equal(report.liveNetworkVerified, false);
    assert.equal(report.tier2Available, false);
    assert.equal(report.counts.total, 5);
    assert.equal(report.counts.ok, 3);
    assert.equal(report.counts.escalated_ok, 2);
    assert.equal(report.routing.tier0Final, 3);
    assert.equal(report.routing.tier1Final, 2);

    const afterTmp = (await readdir(tmpdir())).filter(
      (name) =>
        name.startsWith("cairn-live-bench-chrome-") && !beforeTmp.has(name),
    );
    assert.deepEqual(afterTmp, []);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});
