import assert from "node:assert/strict";
import http from "node:http";
import { after, before, test } from "node:test";
import {
  FastHttpDomEngine,
  createHybridEngineRouter,
  evaluateEscalationSignals,
} from "../../dist/src/engine/index.js";
import { WorkerSpaEngine } from "../../dist/src/engine/worker-spa-engine.js";

let server;
let baseUrl = "";

function createMockChromeEngine() {
  let pageSeq = 0;
  let ctxSeq = 0;
  return {
    kind: "chrome-cdp",
    displayName: "Mock Chrome CDP",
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
    async healthCheck() {
      return { ok: true, estimatedMemoryMb: 180 };
    },
    async createContext(name) {
      ctxSeq += 1;
      const pages = new Map();
      const makePage = (initialUrl = "about:blank") => {
        pageSeq += 1;
        const id = `mock-cdp-${ctxSeq}-${pageSeq}`;
        let currentUrl = initialUrl;
        let currentTitle = "Rendered by Chrome";
        let epoch = 1;
        const page = {
          id,
          engineKind: "chrome-cdp",
          capabilities: this.capabilities,
          async url() {
            return currentUrl;
          },
          async title() {
            return currentTitle;
          },
          async navigate(targetUrl) {
            currentUrl = targetUrl;
            epoch += 1;
            return {
              engine: "chrome-cdp",
              url: currentUrl,
              status: 200,
              title: currentTitle,
              epoch,
              elapsedMs: 2,
            };
          },
          async snapshot() {
            return {
              engine: "chrome-cdp",
              epoch,
              url: currentUrl,
              title: currentTitle,
              text: 'heading "Rendered by Chrome" [ref=1]\nbutton "Continue" [ref=2]',
              nodes: [
                {
                  ref: 1,
                  role: "heading",
                  name: "Rendered by Chrome",
                  tag: "h1",
                  cssPath: "h1",
                },
                {
                  ref: 2,
                  role: "button",
                  name: "Continue",
                  tag: "button",
                  cssPath: "button",
                },
              ],
              taintFlags: [],
              elapsedMs: 1,
              estimatedTokens: 16,
            };
          },
          async act() {
            return {
              ok: true,
              engine: "chrome-cdp",
              url: currentUrl,
              epoch,
              elapsedMs: 1,
            };
          },
          async dehydrate() {
            return {
              schemaVersion: "1.0",
              sourceEngine: "chrome-cdp",
              timestampMs: Date.now(),
              currentUrl,
              historyStack: [{ url: currentUrl, title: currentTitle }],
              viewport: {
                width: 1280,
                height: 720,
                deviceScaleFactor: 1,
                userAgent: "MockChrome/1.0",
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
            currentUrl = bundle.currentUrl;
            currentTitle = bundle.historyStack?.at(-1)?.title || currentTitle;
          },
          async close() {
            pages.delete(id);
          },
        };
        pages.set(id, page);
        return page;
      };

      return {
        id: `mock-cdp-ctx-${ctxSeq}`,
        name,
        engineKind: "chrome-cdp",
        async newPage(initialUrl) {
          return makePage(initialUrl);
        },
        async listPages() {
          return Array.from(pages.values());
        },
        async exportBundle() {
          return {
            schemaVersion: "1.0",
            sourceEngine: "chrome-cdp",
            timestampMs: Date.now(),
            currentUrl: "about:blank",
            historyStack: [],
            viewport: {
              width: 1280,
              height: 720,
              deviceScaleFactor: 1,
              userAgent: "MockChrome/1.0",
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
        async importBundle(bundle) {
          const p = makePage(bundle.currentUrl);
          await p.hydrate(bundle);
          return p;
        },
        async close() {
          pages.clear();
        },
      };
    },
    async dispose() {},
  };
}

const RICH_DOCS_HTML = `<!doctype html>
<html>
  <head>
    <title>Understanding Web Proof-of-Work and Bot Protection</title>
    <script type="application/ld+json">{"@type":"TechArticle","about":"anubis_challenge"}</script>
  </head>
  <body>
    <nav aria-label="Primary">
      <a href="/docs">Docs</a>
      <a href="/security">Security</a>
      <a href="/guides">Guides</a>
      <a href="/api">API</a>
    </nav>
    <main>
      <article>
        <h1>Making sure your scraper handles proof-of-work challenges</h1>
        <p>Modern sites sometimes show an interstitial saying "Making sure you're not a bot!" or "Checking your browser before accessing" while running WebCrypto SHA-256 via crypto.subtle.digest and storing a token in document.cookie before calling location.reload().</p>
        <p>Cookie-gated endpoints may also emit a minimal page or meta refresh redirect until cookies are enabled in the browser session. Documentation pages like this one contain well over six hundred visible characters and multiple navigation links so static readers should never escalate them to a headless browser.</p>
        <p>Always verify that low-density content ceilings prevent false positives when technical articles discuss anubis_challenge payloads, browser verification flows, or cookie requirements in plain prose.</p>
      </article>
    </main>
    <script>console.log("docs telemetry initialized");</script>
  </body>
</html>`;

before(async () => {
  server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
    const pathname = reqUrl.pathname;

    if (pathname === "/pow-interstitial") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
<html>
  <head><title>Making sure you're not a bot!</title></head>
  <body>
    <h1>Making sure you're not a bot!</h1>
    <p>Loading...</p>
    <a href="#why">Why am I seeing this?</a>
    <script>
      async function runChallenge() {
        const challenge = window.anubis_challenge || "nonce";
        await crypto.subtle.digest("SHA-256", new TextEncoder().encode(challenge));
        document.cookie = "pow_verified=1; Path=/";
        location.reload();
      }
      runChallenge();
    </script>
  </body>
</html>`);
      return;
    }

    if (pathname === "/meta-cookie-gate") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
<html>
  <head><meta http-equiv="refresh" content="1;url=/retry"></head>
  <body>Cookie monster!</body>
</html>`);
      return;
    }

    if (pathname === "/js-cookie-reload") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
<html>
  <head><title>Redirecting</title></head>
  <body>
    <p>Please wait...</p>
    <script>
      document.cookie = "gate_ok=1; path=/";
      location.replace("/next");
    </script>
  </body>
</html>`);
      return;
    }

    if (pathname === "/rich-docs") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(RICH_DOCS_HTML);
      return;
    }

    if (pathname === "/spa-empty-silent") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
<html>
  <head><title>Silent Empty SPA</title></head>
  <body>
    <div id="root"></div>
    <script>
      window.__bootAttempted = true;
      // Simulates client bundle that skips hydration on missing browser API
    </script>
  </body>
</html>`);
      return;
    }

    if (pathname === "/spa-empty-error") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
<html>
  <head><title>Failing Empty SPA</title></head>
  <body>
    <div id="app"></div>
    <script src="/missing-bundle.js"></script>
    <script>
      hydrateMissingFramework();
    </script>
  </body>
</html>`);
      return;
    }

    if (pathname === "/spa-loading-stuck") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
<html>
  <head><title>Stuck Shell</title></head>
  <body>
    <div id="root">Loading...</div>
    <script src="/missing-bundle.js"></script>
  </body>
</html>`);
      return;
    }

    if (pathname === "/static-minimal") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
<html>
  <head><title>Status</title></head>
  <body><p>OK</p></body>
</html>`);
      return;
    }

    if (pathname === "/spa-tiny-interactive") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
<html>
  <head><title>Tiny Interactive SPA</title></head>
  <body>
    <div id="root"></div>
    <script>
      document.getElementById("root").innerHTML = "<button id='go'>Go</button>";
    </script>
  </body>
</html>`);
      return;
    }

    res.writeHead(404, { "content-type": "text/plain" });
    res.end("Not found");
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

after(async () => {
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("evaluateEscalationSignals detects HTTP 200 PoW, cookie-reload, and meta-refresh interstitials without domain names", () => {
  const pow = evaluateEscalationSignals({
    url: "https://git.example.test/repo",
    status: 200,
    html: `<html><head><title>Making sure you're not a bot!</title></head>
      <body><h1>Making sure you're not a bot!</h1><p>Loading...</p>
      <script>
        const c = anubis_challenge;
        crypto.subtle.digest("SHA-256", new Uint8Array()).then(() => {
          document.cookie = "tok=" + c;
          location.reload();
        });
      </script></body></html>`,
  });
  assert.equal(pow.shouldEscalate, true);
  assert.equal(pow.reason, "waf_challenge");
  assert.equal(pow.recommendedTarget, "chrome-cdp");
  assert.ok(pow.signals.includes("interstitial:bot_check"));
  assert.ok(pow.signals.includes("interstitial:js_pow_or_cookie_gate"));

  const metaGate = evaluateEscalationSignals({
    url: "https://archive.example.test/item",
    status: 200,
    html: `<html><head><meta http-equiv="refresh" content="0;url=/verify"></head><body>Cookie monster!</body></html>`,
  });
  assert.equal(metaGate.shouldEscalate, true);
  assert.equal(metaGate.reason, "waf_challenge");
  assert.equal(metaGate.recommendedTarget, "chrome-cdp");
  assert.ok(metaGate.signals.includes("interstitial:meta_refresh_gate"));

  const jsCookieReload = evaluateEscalationSignals({
    url: "https://portal.example.test/gate",
    status: 200,
    html: `<html><body><p>Checking session</p><script>document.cookie="ck=1";location.replace("/home");</script></body></html>`,
  });
  assert.equal(jsCookieReload.shouldEscalate, true);
  assert.equal(jsCookieReload.reason, "waf_challenge");
  assert.equal(jsCookieReload.recommendedTarget, "chrome-cdp");
  assert.ok(
    jsCookieReload.signals.includes("interstitial:js_pow_or_cookie_gate"),
  );

  const verificationText = evaluateEscalationSignals({
    url: "https://check.example.test/",
    status: 200,
    html: `<html><head><title>Browser verification</title></head><body><p>Enable cookies to continue.</p><script src="/verify.js"></script></body></html>`,
  });
  assert.equal(verificationText.shouldEscalate, true);
  assert.equal(verificationText.reason, "waf_challenge");
  assert.ok(verificationText.signals.includes("interstitial:bot_check"));
});

test("evaluateEscalationSignals keeps rich docs/blogs and <noscript> meta-refresh SPAs free of interstitial false positives", () => {
  const richDocs = evaluateEscalationSignals({
    url: "https://docs.example.test/pow-guide",
    status: 200,
    html: RICH_DOCS_HTML,
  });
  assert.equal(richDocs.shouldEscalate, false);
  assert.equal(richDocs.recommendedTarget, "fast-http");

  const proseWithoutScript = evaluateEscalationSignals({
    url: "https://notes.example.test/security",
    status: 200,
    html: `<html><head><title>Notes</title></head><body><p>A proof-of-work check requires browser verification on some servers.</p></body></html>`,
  });
  assert.equal(proseWithoutScript.shouldEscalate, false);

  const spaWithNoscriptMeta = evaluateEscalationSignals({
    url: "https://app.example.test/",
    status: 200,
    html: `<html><head><noscript><meta http-equiv="refresh" content="0;url=/nojs"></noscript></head><body><div id="root"></div><script type="module" src="/app.js"></script></body></html>`,
  });
  assert.equal(spaWithNoscriptMeta.shouldEscalate, true);
  assert.equal(spaWithNoscriptMeta.reason, "js_hydration_required");
});

test("WorkerSpaEngine attaches empty_dom_post_quiescence on empty/stuck JS shells and ignores static or interactive pages", async () => {
  const engine = new WorkerSpaEngine({ poolSize: 1, quiescenceWindowMs: 20 });
  try {
    const ctx = await engine.createContext("w1-empty-dom");

    const silentPage = await ctx.newPage();
    const silentNav = await silentPage.navigate(`${baseUrl}/spa-empty-silent`);
    assert.equal(silentNav.escalation?.shouldEscalate, true);
    assert.equal(silentNav.escalation?.reason, "empty_interactive_tree");
    assert.equal(silentNav.escalation?.confidence, 0.92);
    assert.equal(silentNav.escalation?.recommendedTarget, "chrome-cdp");
    assert.ok(
      silentNav.escalation?.signals.includes(
        "worker_spa:empty_dom_post_quiescence",
      ),
    );
    const silentInspect = await silentPage.inspectEscalation();
    assert.equal(silentInspect.shouldEscalate, true);
    assert.equal(silentInspect.reason, "empty_interactive_tree");
    assert.ok(
      silentInspect.signals.includes("worker_spa:empty_dom_post_quiescence"),
    );

    const errPage = await ctx.newPage();
    const errNav = await errPage.navigate(`${baseUrl}/spa-empty-error`);
    assert.equal(errNav.escalation?.shouldEscalate, true);
    assert.equal(errNav.escalation?.reason, "empty_interactive_tree");
    assert.ok(
      errNav.escalation?.signals.includes(
        "worker_spa:empty_dom_post_quiescence",
      ),
    );

    const stuckPage = await ctx.newPage();
    const stuckNav = await stuckPage.navigate(`${baseUrl}/spa-loading-stuck`);
    assert.equal(stuckNav.escalation?.shouldEscalate, true);
    assert.equal(stuckNav.escalation?.reason, "empty_interactive_tree");
    assert.ok(
      stuckNav.escalation?.signals.includes(
        "worker_spa:empty_dom_post_quiescence",
      ),
    );

    const staticPage = await ctx.newPage();
    const staticNav = await staticPage.navigate(`${baseUrl}/static-minimal`);
    assert.equal(staticNav.escalation, undefined);
    assert.equal((await staticPage.inspectEscalation()).shouldEscalate, false);

    const tinyInteractive = await ctx.newPage();
    const tinyNav = await tinyInteractive.navigate(
      `${baseUrl}/spa-tiny-interactive`,
    );
    assert.equal(tinyNav.escalation, undefined);
    assert.equal(
      (await tinyInteractive.inspectEscalation()).shouldEscalate,
      false,
    );

    await ctx.close();
  } finally {
    await engine.dispose();
  }
});

test("HybridEngineRouter routes PoW/cookie interstitials directly to chrome-cdp, keeps docs on fast-http, and chains empty-DOM SPA in <= 2 hops", async () => {
  const fastHttp = new FastHttpDomEngine();
  const workerSpa = new WorkerSpaEngine({
    poolSize: 1,
    quiescenceWindowMs: 20,
  });
  const chromeCdp = createMockChromeEngine();

  const router = createHybridEngineRouter({
    fastHttp,
    workerSpa,
    chromeCdp,
  });

  try {
    const ctx = await router.createContext("w1-e2e");

    // 1. Rich docs stay on fast-http (0 hops)
    const docsPage = await ctx.newPage();
    const docsNav = await docsPage.navigate(`${baseUrl}/rich-docs`);
    assert.equal(docsNav.engine, "fast-http");
    assert.equal(docsPage.engineKind, "fast-http");
    assert.equal(docsPage.escalationHistory.length, 0);

    // 2. HTTP 200 PoW interstitial bypasses worker-spa directly to chrome-cdp (1 hop)
    const powPage = await ctx.newPage();
    const powNav = await powPage.navigate(`${baseUrl}/pow-interstitial`);
    assert.equal(powNav.engine, "chrome-cdp");
    assert.equal(powPage.engineKind, "chrome-cdp");
    assert.deepEqual(
      powPage.escalationHistory.map((e) => [e.fromEngine, e.toEngine]),
      [["fast-http", "chrome-cdp"]],
    );

    // 3. HTTP 200 meta-refresh cookie interstitial routes directly to chrome-cdp (1 hop)
    const metaPage = await ctx.newPage();
    const metaNav = await metaPage.navigate(`${baseUrl}/meta-cookie-gate`);
    assert.equal(metaNav.engine, "chrome-cdp");
    assert.deepEqual(
      metaPage.escalationHistory.map((e) => [e.fromEngine, e.toEngine]),
      [["fast-http", "chrome-cdp"]],
    );

    // 4. Empty-DOM SPA escalates fast-http -> worker-spa -> chrome-cdp in <= 2 hops
    const spaPage = await ctx.newPage();
    const spaNav = await spaPage.navigate(`${baseUrl}/spa-empty-silent`);
    assert.equal(spaNav.engine, "chrome-cdp");
    assert.equal(spaPage.engineKind, "chrome-cdp");
    assert.ok(spaPage.escalationHistory.length <= 2);
    assert.deepEqual(
      spaPage.escalationHistory.map((e) => [e.fromEngine, e.toEngine]),
      [
        ["fast-http", "worker-spa"],
        ["worker-spa", "chrome-cdp"],
      ],
    );
    assert.equal(spaNav.escalation?.reason, "empty_interactive_tree");
    assert.ok(
      spaNav.escalation?.signals.includes(
        "worker_spa:empty_dom_post_quiescence",
      ),
    );

    const spaErrorPage = await ctx.newPage();
    const spaErrorNav = await spaErrorPage.navigate(
      `${baseUrl}/spa-empty-error`,
    );
    assert.equal(spaErrorNav.engine, "chrome-cdp");
    assert.deepEqual(
      spaErrorPage.escalationHistory.map((e) => [e.fromEngine, e.toEngine]),
      [
        ["fast-http", "worker-spa"],
        ["worker-spa", "chrome-cdp"],
      ],
    );

    await ctx.close();
  } finally {
    await router.dispose();
  }
});

test("bot interstitial: detects JSON-payload Anubis PoW page with 900-char explanatory text", () => {
  const explanation =
    "You are seeing this because the administrator of this website has set up a proof-of-work verification step to protect the server against aggressive automated scrapers that overwhelm shared infrastructure. ".repeat(
      4,
    );
  const html = `<!doctype html>
<html lang="en">
<head>
  <title>Making sure you&#39;re not a bot!</title>
  <script id="anubis_challenge" type="application/json">{"rules":{"algorithm":"fast","difficulty":5}}</script>
</head>
<body>
  <main>
    <h1>Making sure you&#39;re not a bot!</h1>
    <p>Loading...</p>
    <details><summary>Why am I seeing this?</summary><p>${explanation}</p></details>
    <script defer type="module" src="/static/js/main.mjs"></script>
  </main>
</body>
</html>`;
  const decision = evaluateEscalationSignals({
    url: "https://git.example.org/",
    html,
    httpStatus: 200,
    headers: { "content-type": "text/html; charset=utf-8" },
  });
  assert.equal(decision.shouldEscalate, true);
  assert.equal(decision.reason, "waf_challenge");
  assert.equal(decision.recommendedTarget, "chrome-cdp");
  assert.ok(decision.signals.includes("interstitial:bot_check"));
  assert.ok(decision.signals.includes("interstitial:js_pow_or_cookie_gate"));
});
