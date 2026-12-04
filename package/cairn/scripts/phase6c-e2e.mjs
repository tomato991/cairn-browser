// Real-Chrome RemoteCDP + Mock-BiDi + CoW Fork/Write-Barrier + CausalApiTap E2E verifier for Phase 6C.
// Zero external network: uses local `node:http` fixture server + `mock-bidi-server.mjs` + real Chrome.
// Strict `try/finally` ensures 0 zombie Chrome/BiDi/Worker/HTTP processes.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import {
  FastHttpDomEngine,
  FirefoxBiDiEngine,
  HybridEngineRouter,
  RemoteCdpEngine,
  WorkerSpaEngine,
  attachCausalApiTap,
  distillApiPlaybook,
  executeDistilledPlaybook,
} from "../dist/src/engine/index.js";
import { findChrome } from "../dist/src/linux/launcher.js";
import { startMockBiDiServer } from "./mock-bidi-server.mjs";

function startE2eHttpServer() {
  const stats = {
    orderPosts: 0,
    lastOrderBody: "",
    lastOrderCookie: "",
  };
  const orders = new Map();
  let orderSeq = 0;

  const server = createServer((req, res) => {
    const rawUrl = req.url || "/";
    const parsedUrl = new URL(rawUrl, "http://127.0.0.1");
    const path = parsedUrl.pathname;
    const cookieHeader = String(req.headers.cookie || "");

    if (path === "/ssr") {
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end(`<!doctype html><html><head><title>E2E SSR</title></head><body>
        <main><h1>Phase 6C SSR Page</h1><p>Zero JS static document.</p></main>
      </body></html>`);
      return;
    }

    if (path === "/api/e2e/delayed") {
      setTimeout(() => {
        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
        });
        res.end(
          JSON.stringify({ status: "ready", component: "WorkerSpaTier1" }),
        );
      }, 25);
      return;
    }

    if (path === "/spa-delayed") {
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end(`<!doctype html><html><head><title>Delayed SPA</title></head><body>
        <div id="root"></div>
        <script>(async () => {
          const r = await fetch("/api/e2e/delayed");
          const d = await r.json();
          document.getElementById("root").innerHTML = '<h1>' + d.component + '</h1><button id="done-btn">Done</button>';
        })();</script>
      </body></html>`);
      return;
    }

    if (path === "/remote-cdp-app" || path === "/bidi-app") {
      const expectedCookie =
        path === "/remote-cdp-app"
          ? "cairn_v100_rcdp=rcdp_httponly_secret"
          : "cairn_v100_bidi=bidi_httponly_secret";
      const storageKey =
        path === "/remote-cdp-app" ? "cairn_v100_jwt" : "cairn_v100_bidi_jwt";
      const serverSawCookie = cookieHeader.includes(expectedCookie);

      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Set-Cookie": `${expectedCookie}; Path=/; HttpOnly; SameSite=Lax`,
      });
      res.end(`<!doctype html><html><head><title>Cross-Engine App</title></head><body>
        <div id="root"></div>
        <script>
          window.__EARLY_JWT__ = window.localStorage.getItem(${JSON.stringify(storageKey)});
          window.__SERVER_SAW_COOKIE__ = ${JSON.stringify(serverSawCookie)};
          (function () {
            const root = document.getElementById("root");
            root.innerHTML =
              '<h1>Cross-Engine Workspace</h1>' +
              '<label for="rcdp-name">Operator</label>' +
              '<input id="rcdp-name" name="operator" type="text" />' +
              '<button id="rcdp-btn" type="button">Confirm</button>' +
              '<div id="rcdp-echo"></div>';
            const inp = document.getElementById("rcdp-name");
            let tracked = "";
            inp._valueTracker = {
              getValue: function () { return tracked; },
              setValue: function (v) { tracked = String(v); },
            };
            inp.addEventListener("input", function () {
              document.getElementById("rcdp-echo").textContent = "echo:" + inp.value;
            });
            document.getElementById("rcdp-btn").addEventListener("click", function () {
              document.getElementById("rcdp-echo").textContent = "confirmed:" + inp.value;
            });
          })();
        </script>
      </body></html>`);
      return;
    }

    if (path === "/tot-order") {
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Set-Cookie": "tot_sid=tot_secret_cookie; Path=/; HttpOnly",
      });
      res.end(`<!doctype html><html><head><title>ToT Order Page</title></head><body>
        <div id="root"></div>
        <script>(function () {
          window.localStorage.setItem("tot_parent", "untouched");
          const root = document.getElementById("root");
          root.innerHTML =
            '<h1>Speculative Checkout</h1>' +
            '<input id="order-sku" name="sku" type="text" value="INIT-SKU" />' +
            '<button id="submit-order" type="button">Submit Order</button>' +
            '<div id="order-out">idle</div>';
          document.getElementById("submit-order").addEventListener("click", async function () {
            const sku = document.getElementById("order-sku").value;
            const resp = await fetch("/api/e2e/orders", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ item: sku }),
            });
            const data = await resp.json();
            document.getElementById("order-out").textContent = "resp:" + resp.status + ":" + Boolean(data.synthetic);
          });
        })();</script>
      </body></html>`);
      return;
    }

    if (path === "/causal-app") {
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Set-Cookie": "causal_e2e_sid=causal_e2e_secret; Path=/; HttpOnly",
      });
      res.end(`<!doctype html><html><head><title>Causal API App</title></head><body>
        <div id="root"></div>
        <script>(function () {
          const root = document.getElementById("root");
          root.innerHTML =
            '<h1>Causal Flow</h1>' +
            '<input id="item" name="item" type="text" />' +
            '<button id="api-create" type="button">Create</button>' +
            '<button id="api-lookup" type="button">Lookup</button>' +
            '<div id="api-out"></div>';
          let lastId = "e2e-1";
          document.getElementById("api-create").addEventListener("click", async function () {
            const item = document.getElementById("item").value;
            const r = await fetch("/api/e2e/orders", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ item }),
            });
            const d = await r.json();
            lastId = d.id;
            setTimeout(() => {
              document.getElementById("api-out").textContent = "created:" + lastId;
            }, 30);
          });
          document.getElementById("api-lookup").addEventListener("click", async function () {
            const r = await fetch("/api/e2e/orders/" + lastId);
            const d = await r.json();
            setTimeout(() => {
              document.getElementById("api-out").textContent = "lookup:" + d.id + ":" + d.item;
            }, 30);
          });
        })();</script>
      </body></html>`);
      return;
    }

    if (path === "/api/e2e/orders" && req.method === "POST") {
      stats.orderPosts += 1;
      stats.lastOrderCookie = cookieHeader;
      let raw = "";
      req.on("data", (chunk) => {
        raw += chunk;
      });
      req.on("end", () => {
        stats.lastOrderBody = raw;
        orderSeq += 1;
        const id = `e2e-ord-${orderSeq}`;
        let parsed = {};
        try {
          parsed = JSON.parse(raw || "{}");
        } catch {
          parsed = {};
        }
        const record = {
          id,
          item: parsed.item || "default",
          status: "created",
        };
        orders.set(id, record);
        res.writeHead(201, {
          "Content-Type": "application/json; charset=utf-8",
        });
        res.end(JSON.stringify(record));
      });
      return;
    }

    if (path.startsWith("/api/e2e/orders/") && req.method === "GET") {
      const id = path.split("/").pop();
      const record = orders.get(id) ?? {
        id,
        item: "fallback",
        status: "created",
      };
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(record));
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
        stats,
        close: () => {
          server.closeAllConnections?.();
          return new Promise((done) => server.close(() => done()));
        },
      });
    });
  });
}

async function terminateChildProcess(child) {
  if (child.exitCode === null && child.signalCode === null) {
    await new Promise((done) => {
      const killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
      }, 3000);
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
}

async function launchRealChromeRemoteDebug(profileDir) {
  const chromeBin = findChrome();
  if (!chromeBin) {
    throw new Error("Chrome/Chromium binary not found via findChrome()");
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
    "--no-proxy-server",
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
          new Error(`Chrome exited early (${code}). stderr=${stderrBuf}`),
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
            `Timed out waiting for Chrome DevTools WS URL. stderr=${stderrBuf}`,
          ),
        );
      }, 15_000);

      child.on("error", onError);
      child.on("exit", onExit);
      child.stderr.on("data", onData);
    });
  } catch (err) {
    await terminateChildProcess(child);
    throw err;
  }

  const parsedWs = new URL(wsUrl);
  const httpEndpoint = `http://${parsedWs.host}`;

  return {
    binary: chromeBin,
    wsUrl,
    httpEndpoint,
    process: child,
    close: () => terminateChildProcess(child),
  };
}

export async function runPhase6cE2e() {
  let srv = null;
  let bidiSrv = null;
  let chromeProfileDir = null;
  let chromeInstance = null;
  let remoteCdp = null;
  let firefoxBiDi = null;
  let fastHttp = null;
  let workerSpa = null;
  let router = null;

  try {
    srv = await startE2eHttpServer();
    bidiSrv = await startMockBiDiServer();
    chromeProfileDir = await mkdtemp(join(tmpdir(), "cairn-phase6c-chrome-"));

    // 1. Launch real Chrome with --remote-debugging-port=0 & connect RemoteCdpEngine via /json/version discovery
    chromeInstance = await launchRealChromeRemoteDebug(chromeProfileDir);
    const versionResp = await fetch(
      `${chromeInstance.httpEndpoint}/json/version`,
    );
    assert.equal(versionResp.status, 200);
    const versionMeta = await versionResp.json();
    assert.ok(
      versionMeta.webSocketDebuggerUrl,
      "/json/version must expose webSocketDebuggerUrl",
    );

    remoteCdp = new RemoteCdpEngine({
      httpEndpoint: chromeInstance.httpEndpoint,
      allowLoopback: true,
    });
    const remoteHealth = await remoteCdp.healthCheck();
    assert.equal(
      remoteHealth.ok,
      true,
      `RemoteCdp healthCheck failed: ${remoteHealth.detail}`,
    );

    const rcdpCtx = await remoteCdp.createContext("e2e-remote-cdp");
    const rcdpPage = await rcdpCtx.newPage();
    await rcdpPage.hydrate({
      schemaVersion: "1.0",
      sourceEngine: "worker-spa",
      timestampMs: Date.now(),
      currentUrl: `${srv.baseUrl}/remote-cdp-app`,
      historyStack: [
        { url: `${srv.baseUrl}/remote-cdp-app`, title: "RemoteCDP" },
      ],
      viewport: {
        width: 1280,
        height: 720,
        deviceScaleFactor: 1,
        userAgent: "CairnPhase6C/1.0",
      },
      cookies: [
        {
          name: "cairn_v100_rcdp",
          value: "rcdp_httponly_secret",
          domain: "127.0.0.1",
          path: "/",
          httpOnly: true,
          sameSite: "Lax",
        },
      ],
      storage: {
        version: 1,
        origins: [
          {
            origin: srv.baseUrl,
            localStorage: [
              { name: "cairn_v100_jwt", value: "jwt_v100_remote_cdp" },
            ],
          },
        ],
      },
      ephemeralDomDraft: {
        focusedSelector: "#rcdp-name",
        scrollPosition: { x: 0, y: 80 },
        dirtyInputs: [
          {
            stableAnchor: {
              id: "rcdp-name",
              name: "operator",
              cssPath: "#rcdp-name",
            },
            inputType: "text",
            value: "RemoteCdp Draft",
          },
        ],
      },
      taintManifest: [],
    });

    const rcdpProof = await rcdpPage.evaluate(
      `(() => ({
        earlyJwt: window.__EARLY_JWT__,
        serverSawCookie: window.__SERVER_SAW_COOKIE__,
        inputVal: document.getElementById("rcdp-name")?.value || null,
        echoText: document.getElementById("rcdp-echo")?.textContent || null,
      }))()`,
    );
    assert.equal(
      rcdpProof.serverSawCookie,
      true,
      "RemoteCDP must forward HttpOnly cookie",
    );
    assert.equal(
      rcdpProof.earlyJwt,
      "jwt_v100_remote_cdp",
      "RemoteCDP must inject pre-JS localStorage",
    );
    assert.equal(
      rcdpProof.inputVal,
      "RemoteCdp Draft",
      "RemoteCDP must replay dirty draft input",
    );
    assert.equal(
      rcdpProof.echoText,
      "echo:RemoteCdp Draft",
      "RemoteCDP draft replay must trigger React _valueTracker",
    );

    const rcdpSnap = await rcdpPage.snapshot({ mode: "interactive" });
    assert.match(rcdpSnap.text, /Confirm/);
    const rcdpDehydrated = await rcdpPage.dehydrate();
    assert.ok(
      rcdpDehydrated.cookies.some(
        (c) =>
          c.name === "cairn_v100_rcdp" &&
          c.value === "rcdp_httponly_secret" &&
          c.httpOnly,
      ),
      "RemoteCDP dehydrate must recover HttpOnly cookie",
    );
    await rcdpCtx.close();

    // 2. Connect FirefoxBiDiEngine to mock-bidi-server.mjs
    firefoxBiDi = new FirefoxBiDiEngine({
      wsEndpoint: bidiSrv.wsUrl,
      allowLoopback: true,
    });
    const bidiHealth = await firefoxBiDi.healthCheck();
    assert.equal(
      bidiHealth.ok,
      true,
      `FirefoxBiDi healthCheck failed: ${bidiHealth.detail}`,
    );

    const bidiCtx = await firefoxBiDi.createContext("e2e-firefox-bidi");
    const bidiPage = await bidiCtx.newPage();
    await bidiPage.hydrate({
      schemaVersion: "1.0",
      sourceEngine: "worker-spa",
      timestampMs: Date.now(),
      currentUrl: `${srv.baseUrl}/bidi-app`,
      historyStack: [{ url: `${srv.baseUrl}/bidi-app`, title: "BiDi" }],
      viewport: {
        width: 1280,
        height: 720,
        deviceScaleFactor: 1,
        userAgent: "CairnBiDi/1.0",
      },
      cookies: [
        {
          name: "cairn_v100_bidi",
          value: "bidi_httponly_secret",
          domain: "127.0.0.1",
          path: "/",
          httpOnly: true,
          sameSite: "Lax",
        },
      ],
      storage: {
        version: 1,
        origins: [
          {
            origin: srv.baseUrl,
            localStorage: [
              { name: "cairn_v100_bidi_jwt", value: "jwt_v100_bidi" },
            ],
          },
        ],
      },
      ephemeralDomDraft: {
        focusedSelector: "#rcdp-name",
        scrollPosition: { x: 0, y: 0 },
        dirtyInputs: [
          {
            stableAnchor: {
              id: "rcdp-name",
              name: "operator",
              cssPath: "#rcdp-name",
            },
            inputType: "text",
            value: "BiDi Draft",
          },
        ],
      },
      taintManifest: [],
    });
    const bidiProof = await bidiPage.evaluate(
      `(() => ({
        earlyJwt: window.__EARLY_JWT__,
        serverSawCookie: window.__SERVER_SAW_COOKIE__,
        inputVal: document.getElementById("rcdp-name")?.value || null,
        echoText: document.getElementById("rcdp-echo")?.textContent || null,
      }))()`,
    );
    assert.equal(
      bidiProof.serverSawCookie,
      true,
      "BiDi must forward HttpOnly cookie",
    );
    assert.equal(
      bidiProof.earlyJwt,
      "jwt_v100_bidi",
      "BiDi must inject pre-JS localStorage",
    );
    assert.equal(
      bidiProof.inputVal,
      "BiDi Draft",
      "BiDi must replay dirty draft",
    );
    const bidiNet = await bidiPage.network();
    assert.ok(
      bidiNet.entries.length >= 1,
      "BiDi must record network telemetry",
    );
    const bidiDehydrated = await bidiPage.dehydrate();
    assert.ok(
      bidiDehydrated.cookies.some(
        (c) => c.name === "cairn_v100_bidi" && c.httpOnly,
      ),
      "BiDi dehydrate must recover HttpOnly cookie",
    );
    await bidiCtx.close();

    // 3. Quad-engine router check
    fastHttp = new FastHttpDomEngine({ allowLoopback: true });
    workerSpa = new WorkerSpaEngine({ poolSize: 2, allowLoopback: true });
    router = new HybridEngineRouter({
      fastHttp,
      workerSpa,
      remoteCdp,
      firefoxBiDi,
      firefoxBiDiDomains: ["127.0.0.1"],
    });
    const quadCtx = await router.createContext("e2e-quad");
    const directBidiPage = await quadCtx.newPage(`${srv.baseUrl}/bidi-app`);
    assert.equal(directBidiPage.engineKind, "firefox-bidi");
    await quadCtx.close();

    // 4. ToT WorkerSpaPage.fork() + HostWriteBarrier (block -> discardFork -> commitWriteBarrierMutations)
    const totCtx = await workerSpa.createContext("e2e-tot-fork");
    const parentPage = await totCtx.newPage();
    await parentPage.navigate(`${srv.baseUrl}/tot-order`, {
      waitUntil: "quiescent",
    });
    const postsBefore = srv.stats.orderPosts;

    const tForkA = performance.now();
    const forkA = await parentPage.fork({
      writeBarrier: "block",
      speculativeBranchId: "e2e-tot-discard",
    });
    const forkALatencyMs = Math.round((performance.now() - tForkA) * 100) / 100;

    await forkA.act({
      kind: "fill",
      target: "#order-sku",
      value: "FORK-A-DISCARD",
    });
    await forkA.evaluate(() =>
      window.localStorage.setItem("tot_parent", "fork-a-dirty"),
    );
    await forkA.act({ kind: "click", target: "#submit-order" });
    const forkASnap = await forkA.snapshot({ mode: "full" });
    assert.match(
      forkASnap.text,
      /resp:202:true/,
      "Write-Barrier must return synthetic 202 to guest",
    );
    assert.equal(
      srv.stats.orderPosts,
      postsBefore,
      "Origin server must receive 0 POSTs during blocked fork",
    );

    const barrierA = await forkA.inspectWriteBarrier();
    assert.equal(barrierA.blockedCount, 1);
    assert.equal(barrierA.mutations[0].method, "POST");
    const discardedReport = await forkA.discardFork();
    assert.equal(discardedReport.discarded, true);
    assert.equal(srv.stats.orderPosts, postsBefore);
    await forkA.close();

    const parentLocal = await parentPage.evaluate(() =>
      window.localStorage.getItem("tot_parent"),
    );
    assert.equal(
      parentLocal,
      "untouched",
      "Parent page storage must remain isolated after fork discard",
    );

    const forkB = await parentPage.fork({
      writeBarrier: "block",
      speculativeBranchId: "e2e-tot-commit",
    });
    await forkB.act({
      kind: "fill",
      target: "#order-sku",
      value: "FORK-B-COMMIT",
    });
    await forkB.act({ kind: "click", target: "#submit-order" });
    assert.equal(srv.stats.orderPosts, postsBefore);

    const commitRes = await forkB.commitWriteBarrierMutations({
      discardAfterCommit: true,
    });
    assert.equal(commitRes.committed, 1);
    assert.equal(commitRes.failed, 0);
    assert.equal(
      srv.stats.orderPosts,
      postsBefore + 1,
      "Committed fork must emit exactly 1 real POST",
    );
    const serverSawHttpOnlyOnCommit = srv.stats.lastOrderCookie.includes(
      "tot_sid=tot_secret_cookie",
    );
    assert.ok(
      serverSawHttpOnlyOnCommit,
      "Host commit must carry HttpOnly cookie",
    );
    assert.ok(srv.stats.lastOrderBody.includes("FORK-B-COMMIT"));
    await forkB.close();
    await totCtx.close();

    // 5. CausalApiTap + distillApiPlaybook + executeDistilledPlaybook + SSRF rejection
    const tapCtx = await workerSpa.createContext("e2e-causal-tap");
    const rawTapPage = await tapCtx.newPage();
    const tappedPage = attachCausalApiTap(rawTapPage);
    const browserStart = performance.now();
    await tappedPage.navigate(`${srv.baseUrl}/causal-app`, {
      waitUntil: "quiescent",
    });
    await tappedPage.act({
      kind: "fill",
      target: "#item",
      value: "Sensor-Alpha",
    });
    await tappedPage.act({ kind: "click", target: "#api-create" });
    await tappedPage.act({ kind: "click", target: "#api-lookup" });
    const browserElapsedMs = Math.max(1, performance.now() - browserStart);

    const tapBundle = await tappedPage.dehydrate();
    const playbook = distillApiPlaybook(tappedPage.getTraces(), {
      name: "e2e-causal-order",
      recordedBrowserElapsedMs: browserElapsedMs,
    });
    assert.ok(playbook.steps.length >= 2);
    const serializedPlaybook = JSON.stringify(playbook);
    assert.equal(
      serializedPlaybook.includes("causal_e2e_secret"),
      false,
      "Playbook must not leak plaintext cookies",
    );

    const replayRes = await executeDistilledPlaybook(
      playbook,
      { item: "Sensor-Beta" },
      { allowLoopback: true, cookies: tapBundle.cookies },
    );
    assert.equal(
      replayRes.ok,
      true,
      `Distilled playbook replay failed: ${replayRes.error}`,
    );
    assert.ok(replayRes.stepsExecuted >= 2);

    // SSRF negative verification: 169.254.169.254 & file://
    const ssrfMetadataPlaybook = {
      ...playbook,
      origin: "http://169.254.169.254",
      steps: [
        {
          id: "ssrf-meta",
          stepIndex: 0,
          sourceActionKind: "click",
          method: "GET",
          urlTemplate: "http://169.254.169.254/latest/meta-data/",
          headersTemplate: {},
          expectedStatus: 200,
          usesCookieJar: false,
        },
      ],
    };
    let metadataBlocked = false;
    try {
      const r = await executeDistilledPlaybook(ssrfMetadataPlaybook, {});
      metadataBlocked = r.ok === false;
    } catch {
      metadataBlocked = true;
    }
    assert.equal(metadataBlocked, true, "SSRF 169.254.169.254 must be blocked");

    const ssrfFilePlaybook = {
      ...ssrfMetadataPlaybook,
      origin: "file://",
      steps: [
        {
          id: "ssrf-file",
          stepIndex: 0,
          sourceActionKind: "click",
          method: "GET",
          urlTemplate: "file:///etc/passwd",
          headersTemplate: {},
          expectedStatus: 200,
          usesCookieJar: false,
        },
      ],
    };
    let fileBlocked = false;
    try {
      const r = await executeDistilledPlaybook(ssrfFilePlaybook, {});
      fileBlocked = r.ok === false;
    } catch {
      fileBlocked = true;
    }
    assert.equal(fileBlocked, true, "SSRF file:// must be blocked");
    await tapCtx.close();

    return {
      ok: true,
      chromeBinary: chromeInstance.binary,
      chromeVersion: versionMeta.Browser,
      remoteCdp: {
        discoveredWs: true,
        ...rcdpProof,
        dehydratedHttpOnly: true,
      },
      firefoxBiDi: {
        ...bidiProof,
        networkEntries: bidiNet.entries.length,
        dehydratedHttpOnly: true,
      },
      totForkWriteBarrier: {
        forkALatencyMs,
        discardedMisfires: 0,
        committedCount: commitRes.committed,
        serverSawHttpOnlyOnCommit,
      },
      causalApiTap: {
        distilledSteps: playbook.steps.length,
        replayOk: replayRes.ok,
        replayElapsedMs: Math.round(replayRes.elapsedMs * 100) / 100,
        speedupRatio: Math.round(replayRes.speedupRatio * 100) / 100,
        ssrfMetadataBlocked: metadataBlocked,
        ssrfFileBlocked: fileBlocked,
      },
      routerTelemetry: router.getTelemetry(),
    };
  } finally {
    await Promise.allSettled([
      router?.dispose(),
      remoteCdp?.dispose?.(),
      firefoxBiDi?.dispose?.(),
      workerSpa?.dispose?.(),
      fastHttp?.dispose?.(),
      chromeInstance?.close(),
      bidiSrv?.close(),
      srv?.close(),
    ]);
    if (chromeProfileDir) {
      await rm(chromeProfileDir, { recursive: true, force: true }).catch(
        () => {},
      );
    }
  }
}

const isDirectCli =
  process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;

if (isDirectCli) {
  const result = await runPhase6cE2e();
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}
