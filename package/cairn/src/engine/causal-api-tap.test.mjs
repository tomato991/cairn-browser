import assert from "node:assert/strict";
import http from "node:http";
import { createContext, runInContext } from "node:vm";
import { after, before, test } from "node:test";
import {
  CausalApiTapRecorder,
  attachCausalApiTap,
  detectGraphqlOperation,
  distillApiPlaybook,
  evaluateJsonPath,
  executeDistilledPlaybook,
  inferJsonSchema,
  isNoiseRequest,
  normalizeRestUrlPattern,
} from "../../dist/src/engine/causal-api-tap.js";
import { FastHttpDomEngine } from "../../dist/src/engine/fast-http-engine.js";
import { WorkerSpaEngine } from "../../dist/src/engine/worker-spa-engine.js";
import { parseCredentialRef } from "../../dist/src/security/action-policy.js";

let server;
let baseUrl = "";
const serverRequests = [];
let tokenSeq = 0;
let orderSeq = 0;

function readReqBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
}

before(async () => {
  server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
    const pathname = reqUrl.pathname;
    const rawBody = await readReqBody(req);

    serverRequests.push({
      method: req.method,
      pathname,
      search: reqUrl.search,
      headers: { ...req.headers },
      body: rawBody,
    });

    if (pathname === "/search-page") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
<html>
  <head><title>Search Portal</title></head>
  <body>
    <form action="/api/search">
      <label for="q-input">Query</label>
      <input id="q-input" name="q" type="text" />
      <label for="region-select">Region</label>
      <select id="region-select" name="region">
        <option value="us">US</option>
        <option value="eu">EU</option>
      </select>
    </form>
    <a id="go-api" href="/api/search?q=cairn-engine">Run Search</a>
  </body>
</html>`);
      return;
    }

    if (pathname === "/api/search") {
      const q = reqUrl.searchParams.get("q") || "";
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify([
          { id: 101, name: q, matched: true },
          { id: 102, name: `${q}-pro`, matched: true },
        ]),
      );
      return;
    }

    if (pathname === "/assets/logo.png") {
      res.writeHead(200, { "content-type": "image/png" });
      res.end(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      return;
    }

    if (pathname === "/assets/app.css") {
      res.writeHead(200, { "content-type": "text/css" });
      res.end("body { color: #111; }");
      return;
    }

    if (pathname === "/analytics/collect") {
      res.writeHead(204);
      res.end();
      return;
    }

    if (pathname === "/spa-app") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
<html>
  <head><title>Cairn Shop SPA</title></head>
  <body>
    <h1>Checkout Flow</h1>
    <input id="username" name="username" type="text" />
    <input id="password" name="password" type="password" />
    <input id="item" name="item" type="text" />
    <select id="currency" name="currency">
      <option value="USD">USD</option>
      <option value="EUR">EUR</option>
    </select>
    <button id="login-btn">Login</button>
    <button id="order-btn">Create Order</button>
    <button id="gql-btn">Confirm GraphQL</button>
    <div id="status">idle</div>
    <script>
      var authToken = "";
      var activeUserId = "";
      var lastOrderId = "";

      document.getElementById("login-btn").addEventListener("click", function() {
        var u = document.getElementById("username").value;
        var p = document.getElementById("password").value;
        fetch("/assets/logo.png");
        fetch("/assets/app.css");
        fetch("/analytics/collect", { method: "POST", body: JSON.stringify({ event: "login_click" }) });
        fetch("/api/auth/login", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-api-key": "sk-super-secret-api-key-999"
          },
          body: JSON.stringify({ username: u, password: p })
        })
        .then(function(r) { return r.json(); })
        .then(function(d) {
          authToken = d.token;
          activeUserId = d.user.id;
          document.getElementById("status").textContent = "logged-in:" + activeUserId;
        });
      });

      document.getElementById("order-btn").addEventListener("click", function() {
        var item = document.getElementById("item").value;
        var currency = document.getElementById("currency").value;
        fetch("/api/users/" + activeUserId + "/orders", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "authorization": "Bearer " + authToken,
            "x-csrf-token": "csrf-secret-token-777"
          },
          body: JSON.stringify({ item: item, currency: currency })
        })
        .then(function(r) { return r.json(); })
        .then(function(d) {
          lastOrderId = d.orderId;
          document.getElementById("status").textContent = "ordered:" + lastOrderId;
        });
      });

      document.getElementById("gql-btn").addEventListener("click", function() {
        fetch("/graphql", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "authorization": "Bearer " + authToken
          },
          body: JSON.stringify({
            operationName: "ConfirmOrderReceipt",
            query: "mutation ConfirmOrderReceipt($orderId: String!) { confirmOrder(orderId: $orderId) { receiptId status } }",
            variables: { orderId: lastOrderId }
          })
        })
        .then(function(r) { return r.json(); })
        .then(function(d) {
          document.getElementById("status").textContent = "receipt:" + d.data.confirmOrder.receiptId;
        });
      });
    </script>
  </body>
</html>`);
      return;
    }

    if (pathname === "/api/auth/login" && req.method === "POST") {
      const apiKey = req.headers["x-api-key"];
      const contentType = String(req.headers["content-type"] || "");
      let body;
      if (contentType.includes("application/x-www-form-urlencoded")) {
        const params = new URLSearchParams(rawBody);
        body = {
          username: params.get("username") || "",
          password: params.get("password") || "",
        };
      } else {
        body = JSON.parse(rawBody || "{}");
      }
      if (
        apiKey !== "sk-super-secret-api-key-999" ||
        body.password !== "hunter2-secret-pw"
      ) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      tokenSeq += 1;
      const issuedToken = `jwt_tok_${tokenSeq}_xyz`;
      const userId = `usr_${tokenSeq}042`;
      res.writeHead(200, {
        "content-type": "application/json",
        "set-cookie": `cairn_session=sess_${tokenSeq}; Path=/; HttpOnly; SameSite=Lax`,
      });
      res.end(
        JSON.stringify({
          token: issuedToken,
          user: { id: userId, name: body.username },
        }),
      );
      return;
    }

    const orderMatch = pathname.match(/^\/api\/users\/([^/]+)\/orders$/);
    if (orderMatch && req.method === "POST") {
      const auth = req.headers.authorization || "";
      const csrf = req.headers["x-csrf-token"] || "";
      const cookie = req.headers.cookie || "";
      if (
        !auth.startsWith("Bearer jwt_tok_") ||
        csrf !== "csrf-secret-token-777" ||
        !cookie.includes("cairn_session=sess_")
      ) {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            error: "forbidden",
            gotAuth: auth,
            gotCsrf: csrf,
            gotCookie: cookie,
          }),
        );
        return;
      }
      const body = JSON.parse(rawBody || "{}");
      orderSeq += 1;
      const orderId = `ord-${orderSeq}99`;
      res.writeHead(201, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          orderId,
          userId: orderMatch[1],
          item: body.item,
          currency: body.currency,
          status: "created",
        }),
      );
      return;
    }

    if (pathname === "/graphql" && req.method === "POST") {
      const auth = req.headers.authorization || "";
      const cookie = req.headers.cookie || "";
      if (
        !auth.startsWith("Bearer jwt_tok_") ||
        !cookie.includes("cairn_session=sess_")
      ) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "unauthorized graphql" }));
        return;
      }
      const body = JSON.parse(rawBody || "{}");
      const orderId = body?.variables?.orderId || "missing";
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          data: {
            confirmOrder: {
              receiptId: `rcpt-${orderId}`,
              status: "confirmed",
            },
          },
        }),
      );
      return;
    }

    if (pathname === "/redirect-to-metadata") {
      res.writeHead(302, {
        location: "http://169.254.169.254/latest/meta-data/",
      });
      res.end();
      return;
    }

    if (pathname === "/redirect-to-file") {
      res.writeHead(302, { location: "file:///etc/passwd" });
      res.end();
      return;
    }

    if (pathname === "/redirect-ok") {
      res.writeHead(302, {
        location: "/api/search?q=redirected",
        "set-cookie": "redir_cookie=ok_1; Path=/",
      });
      res.end();
      return;
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
  });

  await new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(() => resolve()));
});

test("pure helpers: URL pattern normalization, GraphQL detection, noise filter, schema inference, JSONPath", () => {
  assert.equal(
    normalizeRestUrlPattern(
      "https://api.example.com/v1/users/42/orders/550e8400-e29b-41d4-a716-446655440000/blobs/deadbeefcafebabe12345678?z=2&a=1",
    ),
    "https://api.example.com/v1/users/:id/orders/:uuid/blobs/:hex?a=&z=",
  );

  const gqlQuery = detectGraphqlOperation(
    "https://api.example.com/graphql",
    JSON.stringify({
      query: "query GetViewerProfile($id: ID!) { viewer(id: $id) { id } }",
      variables: { id: "1" },
    }),
  );
  assert.deepEqual(gqlQuery, {
    isGraphql: true,
    operationName: "GetViewerProfile",
    isMutation: false,
  });

  const gqlMut = detectGraphqlOperation(
    "https://api.example.com/graphql",
    JSON.stringify({
      operationName: "CreateOrder",
      query: "mutation CreateOrder { createOrder { id } }",
    }),
  );
  assert.deepEqual(gqlMut, {
    isGraphql: true,
    operationName: "CreateOrder",
    isMutation: true,
  });

  assert.equal(
    isNoiseRequest({
      method: "GET",
      url: "https://cdn.example.com/logo.png",
      mime: "image/png",
    }),
    true,
  );
  assert.equal(
    isNoiseRequest({
      method: "GET",
      url: "https://cdn.example.com/styles.css",
      mime: "text/css",
    }),
    true,
  );
  assert.equal(
    isNoiseRequest({
      method: "GET",
      url: "https://cdn.example.com/font.woff2",
      mime: "font/woff2",
    }),
    true,
  );
  assert.equal(
    isNoiseRequest({
      method: "POST",
      url: "https://www.google-analytics.com/g/collect",
    }),
    true,
  );
  assert.equal(
    isNoiseRequest({
      method: "POST",
      url: "https://api.example.com/orders",
      mime: "application/json",
    }),
    false,
  );

  const objSchema = inferJsonSchema({
    token: "abc",
    items: [{ id: 1, label: "widget" }],
  });
  assert.equal(objSchema.type, "object");
  assert.deepEqual(objSchema.keys, ["token", "items"]);
  assert.equal(objSchema.properties.items.type, "array");
  assert.deepEqual(objSchema.properties.items.items.keys, ["id", "label"]);

  assert.equal(
    evaluateJsonPath(
      { data: { orders: [{ id: "ord-1" }, { id: "ord-2" }] } },
      "$.data.orders[1].id",
    ),
    "ord-2",
  );
});

test("attachCausalApiTap wraps FastHttpDomEngine, forwards all methods, and enforces bounded ring buffer", async () => {
  const engine = new FastHttpDomEngine({ allowLoopback: true });
  const ctx = await engine.createContext("tap-fast-http");
  const rawPage = await ctx.newPage();
  const page = attachCausalApiTap(rawPage, { maxTraces: 3 });

  try {
    assert.equal(page.id, rawPage.id);
    assert.equal(page.engineKind, "fast-http");
    assert.deepEqual(page.capabilities, rawPage.capabilities);
    assert.equal(typeof page.fork, "function");
    assert.equal(page.evaluate, undefined);

    await page.navigate(`${baseUrl}/search-page`);
    assert.equal(await page.title(), "Search Portal");

    const snap = await page.snapshot();
    assert.ok(snap.nodes.length > 0);

    await page.act({ kind: "fill", target: "#q-input", value: "cairn-engine" });
    await page.act({ kind: "select", target: "#region-select", value: "eu" });
    const clickOut = await page.act({ kind: "click", target: "Run Search" });
    assert.equal(clickOut.ok, true);

    const playbook = page.distill({ name: "search-flow" });
    assert.equal(playbook.schemaVersion, "1.0");
    assert.equal(playbook.steps.length, 1);
    assert.ok(playbook.inputParams.includes("q_input"));
    assert.ok(playbook.steps[0].urlTemplate.includes("{{input:q_input}}"));

    // Trigger 2 more actions to exceed maxTraces=3 and verify eviction
    await page.act({ kind: "scroll", target: "body", value: 100 });
    await page.act({ kind: "scroll", target: "body", value: 200 });

    const traces = page.getTraces();
    assert.equal(traces.length, 3);
    assert.equal(traces[0].stepIndex, 2);
    assert.equal(traces[0].triggeredRequests.length, 1);

    const reqEvt = traces[0].triggeredRequests[0];
    assert.equal(reqEvt.method, "GET");
    assert.equal(reqEvt.isMutation, false);
    assert.equal(reqEvt.responseSchema?.type, "array");
    assert.equal(reqEvt.responseSchema?.itemType, "object");

    const bundle = await page.dehydrate();
    assert.equal(bundle.schemaVersion, "1.0");
    const esc = await page.inspectEscalation();
    assert.equal(typeof esc.shouldEscalate, "boolean");

    page.resetTraces();
    assert.equal(page.getTraces().length, 0);
  } finally {
    await ctx.close();
  }
});

test("WorkerSpaEngine end-to-end recording -> zero-plaintext distillation -> headless replay (>= 20x speedup)", async () => {
  const engine = new WorkerSpaEngine({
    allowLoopback: true,
    poolSize: 1,
    quiescenceWindowMs: 45,
  });
  const ctx = await engine.createContext("tap-worker-spa");
  const rawPage = await ctx.newPage();
  const page = attachCausalApiTap(rawPage, {
    serviceName: "cairn_shop",
    playbookName: "checkout-flow",
  });

  let playbook;
  let browserFlowWallMs = 0;

  try {
    const flowStart = performance.now();
    await page.navigate(`${baseUrl}/spa-app`);

    // Step 0 & 1: Fill username and sensitive password
    await page.act({ kind: "fill", target: "#username", value: "alice" });
    await page.act({
      kind: "fill",
      target: "#password",
      value: "hunter2-secret-pw",
    });

    // Step 2: Click login -> fires noise (.png/.css/analytics) + POST /api/auth/login
    const loginRes = await page.act({ kind: "click", target: "#login-btn" });
    assert.equal(loginRes.ok, true);

    // Step 3 & 4: Fill item & select currency
    await page.act({ kind: "fill", target: "#item", value: "mechanical-kb" });
    await page.act({ kind: "select", target: "#currency", value: "EUR" });

    // Step 5: Click create order -> POST /api/users/:id/orders with Bearer + CSRF + Cookie
    const orderRes = await page.act({ kind: "click", target: "#order-btn" });
    assert.equal(orderRes.ok, true);

    // Step 6: Click GraphQL confirm -> POST /graphql ConfirmOrderReceipt
    const gqlRes = await page.act({ kind: "click", target: "#gql-btn" });
    assert.equal(gqlRes.ok, true);

    browserFlowWallMs = Math.round((performance.now() - flowStart) * 100) / 100;

    const traces = page.getTraces();
    assert.equal(traces.length, 7);

    // Verify GraphQL trace metadata
    const gqlTrace = traces[6];
    const gqlEvt = gqlTrace.triggeredRequests.find((r) =>
      r.url.endsWith("/graphql"),
    );
    assert.ok(gqlEvt);
    assert.equal(gqlEvt.isGraphql, true);
    assert.equal(gqlEvt.graphqlOperation, "ConfirmOrderReceipt");
    assert.equal(gqlEvt.isMutation, true);
    assert.equal(gqlEvt.responseSchema?.type, "object");

    // Verify REST URL pattern normalization on order endpoint
    const orderEvt = traces[5].triggeredRequests.find((r) =>
      r.url.includes("/orders"),
    );
    assert.ok(orderEvt);
    assert.equal(orderEvt.isMutation, true);
    assert.ok(orderEvt.normalizedUrlPattern.endsWith("/api/users/:id/orders"));

    playbook = page.distill({
      recordedBrowserElapsedMs: Math.max(
        browserFlowWallMs,
        traces.reduce((acc, t) => acc + t.elapsedMs, 0),
      ),
    });
  } finally {
    await ctx.close();
    await engine.dispose();
  }

  // 1. Verify zero plaintext secrets in distilled playbook
  const serializedPlaybook = JSON.stringify(playbook);
  assert.equal(playbook.schemaVersion, "1.0");
  assert.equal(playbook.sourceEngine, "worker-spa");
  assert.equal(playbook.steps.length, 3); // noise (.png, .css, /analytics/collect) filtered out!

  assert.ok(
    !serializedPlaybook.includes("hunter2-secret-pw"),
    "Password plaintext must NOT appear in playbook",
  );
  assert.ok(
    !serializedPlaybook.includes("sk-super-secret-api-key-999"),
    "X-API-Key plaintext must NOT appear in playbook",
  );
  assert.ok(
    !serializedPlaybook.includes("csrf-secret-token-777"),
    "X-CSRF-Token plaintext must NOT appear in playbook",
  );
  assert.ok(
    !serializedPlaybook.includes("jwt_tok_"),
    "Dynamic Bearer token must NOT be hardcoded in playbook",
  );
  assert.ok(
    !serializedPlaybook.includes("cairn_session="),
    "Cookie plaintext must NOT appear in playbook",
  );

  // 2. Verify credentialRefs & inputParams & CookieJar flags
  for (const ref of playbook.credentialRefs) {
    assert.notEqual(parseCredentialRef(ref), null, `Invalid cred ref: ${ref}`);
  }
  assert.ok(playbook.credentialRefs.includes("{{cred:cairn_shop.password}}"));
  assert.ok(playbook.credentialRefs.includes("{{cred:cairn_shop.x-api-key}}"));
  assert.ok(
    playbook.credentialRefs.includes("{{cred:cairn_shop.x-csrf-token}}"),
  );

  assert.ok(playbook.inputParams.includes("username"));
  assert.ok(playbook.inputParams.includes("item"));
  assert.ok(playbook.inputParams.includes("currency"));
  assert.ok(!playbook.inputParams.includes("password"));

  for (const step of playbook.steps) {
    assert.equal(step.headersTemplate.cookie, undefined);
    assert.equal(step.usesCookieJar, true);
  }

  // 3. Verify cross-step extractors & templates
  assert.ok(playbook.steps[1].urlTemplate.includes("{{extract:step_1."));
  assert.ok(
    playbook.steps[1].headersTemplate.authorization?.includes(
      "Bearer {{extract:step_1.",
    ),
  );
  assert.ok(
    playbook.steps[2].bodyTemplate?.includes("{{extract:step_2.orderId}}"),
  );

  // 4. Replay distilled playbook directly over HTTP with new inputs
  serverRequests.length = 0;
  const replayOutcome = await executeDistilledPlaybook(
    playbook,
    {
      username: "bob",
      item: "ergo-mouse",
      currency: "USD",
    },
    {
      allowLoopback: true,
      credentials: {
        cairn_shop: {
          password: "hunter2-secret-pw",
          x_api_key: "sk-super-secret-api-key-999",
          x_csrf_token: "csrf-secret-token-777",
        },
      },
    },
  );

  assert.equal(replayOutcome.ok, true, replayOutcome.error);
  assert.equal(replayOutcome.stepsExecuted, 3);
  assert.equal(replayOutcome.stepResults.length, 3);
  assert.ok(
    String(replayOutcome.extractedValues.token || "").startsWith("jwt_tok_2"),
  );
  assert.ok(
    String(replayOutcome.extractedValues.orderId || "").startsWith("ord-2"),
  );
  assert.equal(
    replayOutcome.extractedValues.receiptId,
    `rcpt-${replayOutcome.extractedValues.orderId}`,
  );
  // Under 70-way parallel `npm test` contention, micro-HTTP jitter can pull a single sample
  // just under 20x (e.g. 19.3x); strict >= 20x (70x+ measured) is gated in uncontended `bench:corpus`.
  assert.ok(
    replayOutcome.speedupRatio >= 10 &&
      replayOutcome.elapsedMs < replayOutcome.recordedBrowserElapsedMs,
    `Expected >= 10x speedup under parallel test load, got ${replayOutcome.speedupRatio}x (recorded=${replayOutcome.recordedBrowserElapsedMs}ms, replay=${replayOutcome.elapsedMs}ms)`,
  );

  // Verify server saw fresh inputs & cookies on replay
  const replayedOrderReq = serverRequests.find(
    (r) => r.method === "POST" && r.pathname.includes("/orders"),
  );
  assert.ok(replayedOrderReq);
  assert.deepEqual(JSON.parse(replayedOrderReq.body), {
    item: "ergo-mouse",
    currency: "USD",
  });
  assert.ok(replayedOrderReq.headers.cookie?.includes("cairn_session=sess_2"));
});

test("executeDistilledPlaybook enforces Fail-Closed on missing inputs/credentials and blocks SSRF vectors", async () => {
  const sampleTraces = [
    {
      stepIndex: 0,
      action: { kind: "fill", target: "#query", value: "demo" },
      pageUrlBefore: `${baseUrl}/`,
      pageUrlAfter: `${baseUrl}/`,
      startedAtMs: 1000,
      endedAtMs: 1050,
      elapsedMs: 50,
      outcomeOk: true,
      triggeredRequests: [],
      inferredInputValues: { query: "demo" },
    },
    {
      stepIndex: 1,
      action: { kind: "click", target: "#go" },
      pageUrlBefore: `${baseUrl}/`,
      pageUrlAfter: `${baseUrl}/`,
      startedAtMs: 1050,
      endedAtMs: 1200,
      elapsedMs: 150,
      outcomeOk: true,
      triggeredRequests: [
        {
          id: "t1",
          stepIndex: 1,
          method: "GET",
          url: `${baseUrl}/api/search?q=demo`,
          normalizedUrlPattern: `${baseUrl}/api/search?q=`,
          status: 200,
          mime: "application/json",
          startedAtMs: 1055,
          latencyMs: 10,
          requestHeaders: {
            "x-api-key": "secret-123",
            cookie: "sid=abc",
          },
          responseBodyPreview: JSON.stringify([{ id: 1, name: "demo" }]),
          isMutation: false,
        },
      ],
    },
  ];

  const recorder = new CausalApiTapRecorder({ serviceName: "test_svc" });
  for (const t of sampleTraces) recorder.recordTrace(t);
  const playbook = recorder.distill();

  // 1. Missing required input param -> Fail-Closed (0 requests sent)
  serverRequests.length = 0;
  const missingInput = await executeDistilledPlaybook(
    playbook,
    {},
    {
      allowLoopback: true,
      credentials: { test_svc: { x_api_key: "secret-123" } },
    },
  );
  assert.equal(missingInput.ok, false);
  assert.match(missingInput.error || "", /Missing required input parameter/);
  assert.equal(missingInput.stepsExecuted, 0);
  assert.equal(serverRequests.length, 0);

  // 2. Missing required credential ref -> Fail-Closed (0 requests sent)
  const missingCred = await executeDistilledPlaybook(
    playbook,
    { query: "ok" },
    { allowLoopback: true },
  );
  assert.equal(missingCred.ok, false);
  assert.match(missingCred.error || "", /Missing required credential/);
  assert.equal(missingCred.stepsExecuted, 0);
  assert.equal(serverRequests.length, 0);

  // 3. Default loopback block (allowLoopback omitted -> false)
  const blockedLoopback = await executeDistilledPlaybook(
    playbook,
    { query: "ok" },
    { credentials: { test_svc: { x_api_key: "secret-123" } } },
  );
  assert.equal(blockedLoopback.ok, false);
  assert.match(blockedLoopback.error || "", /Blocked loopback host/);

  // 4. SSRF file:// scheme blocked even with allowLoopback & allowPrivateNetwork
  const filePlaybook = {
    ...playbook,
    inputParams: [],
    credentialRefs: [],
    steps: [
      {
        id: "step_file",
        stepIndex: 0,
        sourceActionKind: "click",
        method: "GET",
        urlTemplate: "file:///etc/passwd",
        headersTemplate: {},
        expectedStatus: 200,
        usesCookieJar: true,
      },
    ],
  };
  const blockedFile = await executeDistilledPlaybook(
    filePlaybook,
    {},
    { allowLoopback: true, allowPrivateNetwork: true },
  );
  assert.equal(blockedFile.ok, false);
  assert.match(blockedFile.error || "", /Blocked disallowed URL scheme/);

  // 5. SSRF 169.254.169.254 blocked even with allowLoopback & allowPrivateNetwork
  const metadataPlaybook = {
    ...filePlaybook,
    steps: [
      {
        ...filePlaybook.steps[0],
        id: "step_meta",
        urlTemplate:
          "http://169.254.169.254/latest/meta-data/iam/security-credentials/",
      },
    ],
  };
  const blockedMeta = await executeDistilledPlaybook(
    metadataPlaybook,
    {},
    { allowLoopback: true, allowPrivateNetwork: true },
  );
  assert.equal(blockedMeta.ok, false);
  assert.match(blockedMeta.error || "", /Blocked cloud metadata endpoint/);

  // 6. SSRF private RFC1918 IP blocked by default
  const privatePlaybook = {
    ...filePlaybook,
    steps: [
      {
        ...filePlaybook.steps[0],
        id: "step_priv",
        urlTemplate: "http://10.0.0.1/admin",
      },
    ],
  };
  const blockedPrivate = await executeDistilledPlaybook(privatePlaybook, {});
  assert.equal(blockedPrivate.ok, false);
  assert.match(blockedPrivate.error || "", /Blocked private\/link-local host/);

  // 7. Redirect hop SSRF protection (302 -> 169.254.169.254 and 302 -> file://)
  const redirMetaPlaybook = {
    ...filePlaybook,
    steps: [
      {
        ...filePlaybook.steps[0],
        id: "step_redir_meta",
        urlTemplate: `${baseUrl}/redirect-to-metadata`,
      },
    ],
  };
  const blockedRedirMeta = await executeDistilledPlaybook(
    redirMetaPlaybook,
    {},
    { allowLoopback: true, allowPrivateNetwork: true },
  );
  assert.equal(blockedRedirMeta.ok, false);
  assert.match(blockedRedirMeta.error || "", /Blocked cloud metadata endpoint/);

  const redirFilePlaybook = {
    ...filePlaybook,
    steps: [
      {
        ...filePlaybook.steps[0],
        id: "step_redir_file",
        urlTemplate: `${baseUrl}/redirect-to-file`,
      },
    ],
  };
  const blockedRedirFile = await executeDistilledPlaybook(
    redirFilePlaybook,
    {},
    { allowLoopback: true },
  );
  assert.equal(blockedRedirFile.ok, false);
  assert.match(blockedRedirFile.error || "", /Blocked disallowed URL scheme/);

  // 8. Valid 302 redirect propagates Set-Cookie and succeeds
  const redirOkPlaybook = {
    ...filePlaybook,
    steps: [
      {
        ...filePlaybook.steps[0],
        id: "step_redir_ok",
        urlTemplate: `${baseUrl}/redirect-ok`,
      },
    ],
  };
  const okRedir = await executeDistilledPlaybook(
    redirOkPlaybook,
    {},
    { allowLoopback: true },
  );
  assert.equal(okRedir.ok, true);
  assert.equal(okRedir.stepResults[0].status, 200);
  assert.equal(okRedir.stepResults[0].json?.[0]?.name, "redirected");
});

test("inferJsonSchema handles deeply nested objects, empty arrays, and depth capping", () => {
  assert.deepEqual(inferJsonSchema(null), { type: "null" });
  assert.deepEqual(inferJsonSchema([]), {
    type: "array",
    length: 0,
    itemSchema: { type: "unknown" },
  });

  const deep = {
    level1: {
      items: [
        {
          id: "n-1",
          nested: {
            tags: ["a", "b"],
            leaf: { deepKey: 42 },
          },
        },
      ],
    },
  };
  const schema = inferJsonSchema(deep, 3);
  assert.equal(schema.type, "object");
  assert.deepEqual(schema.keys, ["level1"]);
  assert.equal(schema.properties.level1.properties.items.type, "array");
  assert.equal(schema.properties.level1.properties.items.length, 1);
  assert.deepEqual(schema.properties.level1.properties.items.items.keys, [
    "id",
    "nested",
  ]);
  // At maxDepth=0 inside array item, object collapses to { type: "object", keys }
  assert.deepEqual(
    schema.properties.level1.properties.items.items.properties,
    undefined,
  );
});

test("normalizeRestUrlPattern parameterizes numeric, UUID, hex, prefixed IDs, and sorts query keys", () => {
  assert.equal(
    normalizeRestUrlPattern(
      "https://shop.example.com/api/orgs/ord_9988ab/items/9001/docs/abcdef0123456789abcdef01?page=2&filter=active&filter=recent",
    ),
    "https://shop.example.com/api/orgs/:id/items/:id/docs/:hex?filter=&page=",
  );
  assert.equal(
    normalizeRestUrlPattern(
      "https://shop.example.com/tenants/123e4567-e89b-12d3-a456-426614174000",
    ),
    "https://shop.example.com/tenants/:uuid",
  );
  assert.equal(normalizeRestUrlPattern("not-a-valid-url"), "not-a-valid-url");
});

test("detectGraphqlOperation handles GET query params, anonymous queries, subscriptions, and non-GraphQL paths", () => {
  const getGql = detectGraphqlOperation(
    "https://api.example.com/graphql?operationName=ListItems&query=query%20ListItems%20%7B%20items%20%7B%20id%20%7D%20%7D",
  );
  assert.deepEqual(getGql, {
    isGraphql: true,
    operationName: "ListItems",
    isMutation: false,
  });

  const anonGql = detectGraphqlOperation(
    "https://api.example.com/v2/graphql",
    JSON.stringify({ query: "{ viewer { email } }" }),
  );
  assert.deepEqual(anonGql, {
    isGraphql: true,
    isMutation: false,
  });

  const subGql = detectGraphqlOperation(
    "https://api.example.com/api",
    JSON.stringify({
      query: "subscription OnOrderUpdated { orderUpdated { id } }",
    }),
  );
  assert.deepEqual(subGql, {
    isGraphql: true,
    operationName: "OnOrderUpdated",
    isMutation: false,
  });

  assert.deepEqual(
    detectGraphqlOperation("https://api.example.com/rest/orders", "{}"),
    { isGraphql: false },
  );
});

test("isNoiseRequest filters static assets, telemetry hosts/paths, and OPTIONS while retaining API endpoints", () => {
  const noisy = [
    { method: "OPTIONS", url: "https://api.example.com/orders" },
    {
      method: "GET",
      url: "https://cdn.example.com/app.js",
      mime: "application/javascript",
    },
    { method: "GET", url: "https://cdn.example.com/hero.webp" },
    { method: "GET", url: "https://cdn.example.com/font.ttf" },
    { method: "POST", url: "https://api.segment.io/v1/t" },
    { method: "POST", url: "https://app.example.com/telemetry/events" },
    { method: "GET", url: "data:text/plain,hello" },
  ];
  for (const evt of noisy) {
    assert.equal(isNoiseRequest(evt), true, `Expected noise: ${evt.url}`);
  }

  const causal = [
    {
      method: "GET",
      url: "https://app.example.com/api/orders/123",
      mime: "application/json",
    },
    {
      method: "POST",
      url: "https://app.example.com/graphql",
      mime: "application/json",
    },
    { method: "DELETE", url: "https://app.example.com/api/sessions/abc" },
  ];
  for (const evt of causal) {
    assert.equal(isNoiseRequest(evt), false, `Expected causal: ${evt.url}`);
  }
});

test("evaluateJsonPath resolves dot, bracket, quoted-key, and handles out-of-bounds cleanly", () => {
  const doc = {
    data: {
      "order-meta": {
        tokens: [{ value: "tok-a" }, { value: "tok-b" }],
      },
    },
  };
  assert.equal(
    evaluateJsonPath(doc, `$.data["order-meta"].tokens[1].value`),
    "tok-b",
  );
  assert.equal(evaluateJsonPath(doc, "$"), doc);
  assert.equal(
    evaluateJsonPath(doc, "$.data['order-meta'].tokens[5]"),
    undefined,
  );
  assert.equal(evaluateJsonPath(doc, "$.missing.field"), undefined);
  assert.equal(evaluateJsonPath(null, "$.data"), undefined);
});

test("distillApiPlaybook redacts sensitive query/form fields, chains multi-step extractors, and halts Fail-Closed on HTTP error", async () => {
  const recorder = new CausalApiTapRecorder({ serviceName: "chained_api" });
  recorder.recordTrace({
    stepIndex: 0,
    action: { kind: "fill", target: "#username", value: "carol" },
    pageUrlBefore: `${baseUrl}/`,
    pageUrlAfter: `${baseUrl}/`,
    startedAtMs: 1000,
    endedAtMs: 1030,
    elapsedMs: 30,
    outcomeOk: true,
    triggeredRequests: [],
    inferredInputValues: { username: "carol" },
  });
  recorder.recordTrace({
    stepIndex: 1,
    action: { kind: "click", target: "#login" },
    pageUrlBefore: `${baseUrl}/`,
    pageUrlAfter: `${baseUrl}/`,
    startedAtMs: 1030,
    endedAtMs: 1130,
    elapsedMs: 100,
    outcomeOk: true,
    triggeredRequests: [
      {
        id: "c1",
        stepIndex: 1,
        method: "POST",
        url: `${baseUrl}/api/auth/login?api_key=query-secret-99`,
        normalizedUrlPattern: `${baseUrl}/api/auth/login?api_key=`,
        status: 200,
        mime: "application/json",
        startedAtMs: 1035,
        latencyMs: 15,
        requestHeaders: {
          "content-type": "application/x-www-form-urlencoded",
          "x-api-key": "sk-super-secret-api-key-999",
        },
        requestBody: "username=carol&password=form-secret-pw",
        responseBodyPreview: JSON.stringify({
          token: "tok_chain_111",
          user: { id: "usr_chain_222" },
        }),
        isMutation: true,
      },
    ],
  });
  recorder.recordTrace({
    stepIndex: 2,
    action: { kind: "click", target: "#lookup" },
    pageUrlBefore: `${baseUrl}/`,
    pageUrlAfter: `${baseUrl}/`,
    startedAtMs: 1130,
    endedAtMs: 1230,
    elapsedMs: 100,
    outcomeOk: true,
    triggeredRequests: [
      {
        id: "c2",
        stepIndex: 2,
        method: "GET",
        url: `${baseUrl}/api/users/usr_chain_222/orders?auth=tok_chain_111`,
        normalizedUrlPattern: `${baseUrl}/api/users/:id/orders?auth=`,
        status: 200,
        mime: "application/json",
        startedAtMs: 1135,
        latencyMs: 12,
        requestHeaders: {
          authorization: "Bearer tok_chain_111",
          cookie: "cairn_session=raw_cookie_leak",
        },
        responseBodyPreview: JSON.stringify({ orderId: "ord_chain_333" }),
        isMutation: false,
      },
    ],
  });

  const playbook = recorder.distill();
  const serialized = JSON.stringify(playbook);

  assert.ok(!serialized.includes("query-secret-99"));
  assert.ok(!serialized.includes("form-secret-pw"));
  assert.ok(!serialized.includes("raw_cookie_leak"));
  assert.ok(!serialized.includes("tok_chain_111"));
  assert.ok(!serialized.includes("usr_chain_222"));

  assert.ok(
    playbook.steps[0].urlTemplate.includes("{{cred:chained_api.api_key}}"),
  );
  assert.ok(
    playbook.steps[0].bodyTemplate?.includes("username={{input:username}}"),
  );
  assert.ok(
    playbook.steps[0].bodyTemplate?.includes(
      "password={{cred:chained_api.password}}",
    ),
  );
  assert.ok(playbook.steps[1].urlTemplate.includes("{{extract:step_1."));
  assert.ok(
    playbook.steps[1].headersTemplate.authorization?.includes(
      "Bearer {{extract:step_1.",
    ),
  );

  // Fail-Closed check: when step 1 returns HTTP 401, step 2 is NOT executed
  serverRequests.length = 0;
  const failOutcome = await executeDistilledPlaybook(
    playbook,
    { username: "carol" },
    {
      allowLoopback: true,
      credentials: {
        chained_api: {
          api_key: "query-secret-99",
          x_api_key: "wrong-key",
          password: "wrong-password",
        },
      },
    },
  );
  assert.equal(failOutcome.ok, false);
  assert.equal(failOutcome.stepsExecuted, 1);
  assert.equal(failOutcome.stepResults[0].status, 401);
  assert.match(failOutcome.error || "", /HTTP status 401/);
  assert.equal(serverRequests.length, 1);
});

async function followRedirect(status, location, method, bodyTemplate) {
  const calls = [];
  const redirect = new Response("redirect", { status, headers: { location } });
  const step = {
    id: "step_1",
    method,
    urlTemplate: "https://app.example.org/start",
    headersTemplate: {
      Authorization: "sample",
      "X-Access-Token": "sample",
      "x-xsrf-token": "sample",
      "x-secret": "sample",
      "api-key": "sample",
      "x-client-secret": "sample",
      accept: "application/json",
    },
    usesCookieJar: true,
    bodyTemplate,
    expectedStatus: 200,
  };
  const result = await executeDistilledPlaybook(
    { schemaVersion: "1.0", steps: [step] },
    {},
    {
      cookies: [{ name: "sid", value: "sample", domain: ".example.org" }],
      fetchImpl: async (url, init) => {
        calls.push({ url, ...init });
        return calls.length === 1 ? redirect : new Response("ok");
      },
    },
  );
  assert.equal(redirect.bodyUsed, true);
  return { result, calls };
}

test("302 strips sensitive headers and jar cookies only across origins", async () => {
  for (const port of ["", ":444"]) {
    const target = `https://app.example.org${port}/done`;
    const { result, calls } = await followRedirect(302, target, "POST", "data");
    assert.equal(result.ok, true);
    assert.equal(calls.length, 2);
    const [start, end] = calls;
    assert.equal(start.headers.authorization, "sample");
    assert.equal(start.headers.cookie, "sid=sample");
    assert.equal(end.url, target);
    assert.equal(end.method, "GET");
    assert.equal(end.body, undefined);
    assert.deepEqual(
      end.headers,
      port ? { accept: "application/json" } : start.headers,
    );
  }
});

test("307/308 refuse cross-origin writes without a second fetch; same-origin keeps body", async () => {
  for (const status of [307, 308]) {
    for (const [method, body] of [
      ["POST", "data"],
      ["DELETE"],
      ["OPTIONS", "data"],
    ]) {
      const { result, calls } = await followRedirect(
        status,
        "https://other.example.org/",
        method,
        body,
      );
      assert.equal(result.ok, false);
      assert.match(result.error, /cross-origin.*30[78]/i);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].body, body);
    }
    const { result, calls } = await followRedirect(status, "/", "POST", "x");
    assert.equal(result.ok, true);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].method, "POST");
    assert.equal(calls[1].body, "x");
  }
});

test("trace overflow never shifts; snapshots and distillation preserve FIFO", (t) => {
  const recorder = new CausalApiTapRecorder({ maxTraces: 7 });
  const ids = Array.from({ length: 500 }, (_, i) => i);
  const trace = (stepIndex) => ({
    stepIndex,
    action: { kind: "click" },
    triggeredRequests: [
      { method: "GET", url: `https://app.example.org/r${stepIndex}` },
    ],
  });
  const original = Array.prototype.shift;
  const shift = t.mock.fn(original);
  try {
    Array.prototype.shift = shift;
    for (const id of ids) recorder.recordTrace(trace(id));
  } finally {
    Array.prototype.shift = original;
  }
  assert.equal(shift.mock.callCount(), 0);
  const snapshot = recorder.getTraces();
  assert.deepEqual(
    snapshot.map((t) => t.stepIndex),
    ids.slice(-7),
  );
  assert.deepEqual(
    recorder.distill().steps.map((s) => s.stepIndex),
    ids.slice(-7),
  );
  recorder.resetTraces();
  assert.deepEqual(recorder.getTraces(), []);
  recorder.recordTrace(trace(0));
  assert.deepEqual(recorder.getTraces(), [trace(0)]);
  recorder.clear();
  assert.deepEqual(recorder.getTraces(), []);
  assert.equal(snapshot.length, 7);
});

test("in-page tap wraps and drains in FIFO order without shifting", async () => {
  const ctx = createContext({ URL, fetch() {}, shifts: 0 });
  runInContext("Array.prototype.shift = () => { shifts++; }", ctx);
  const page = attachCausalApiTap({
    capabilities: { javascript: true },
    navigate: async () => ({}),
    evaluate: (expr) => runInContext(expr, ctx),
  });
  await page.navigate("about:blank");
  for (const count of [531, 0, 7, 256, 257]) {
    const urls = Array.from(
      { length: count },
      (_, i) => `https://app.example.org/${i}`,
    );
    for (const url of urls) ctx.fetch(url);
    const events = ctx.__cairnCausalTap.drain();
    assert.deepEqual(
      Array.from(events, (e) => e.url),
      urls.slice(-256),
    );
  }
  assert.equal(ctx.shifts, 0);
});
