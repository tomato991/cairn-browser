import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import {
  distillApiPlaybook,
  inferJsonSchema,
} from "../../dist/src/engine/causal-api-tap.js";
import {
  CAUSAL_PLAYBOOK_SCHEMA_VERSION,
  CausalPlaybookStoreV2,
  assertZeroPlaintextPlaybook,
  getDefaultCausalPlaybookStore,
  resolveCausalPlaybookDir,
  runDistilledOrHeal,
  validateResponseAgainstSchema,
} from "../../dist/src/engine/causal-playbook-store.js";

function makeSafePlaybook(overrides = {}) {
  return {
    schemaVersion: "1.0",
    id: "safe-search",
    name: "Safe Search Playbook",
    origin: "http://127.0.0.1",
    createdAtMs: Date.now(),
    sourceEngine: "fast-http",
    inputParams: ["q"],
    credentialRefs: ["{{cred:demo.api_key}}"],
    steps: [
      {
        id: "step_1",
        stepIndex: 0,
        sourceActionKind: "click",
        method: "GET",
        urlTemplate: "http://127.0.0.1:9999/api/search?q={{input:q}}",
        headersTemplate: {
          accept: "application/json",
          authorization: "Bearer {{cred:demo.api_key}}",
        },
        expectedStatus: 200,
        responseSchema: inferJsonSchema({
          items: [{ id: 1, title: "alpha" }],
          total: 1,
        }),
        extractors: [{ name: "firstId", jsonPath: "$.items[0].id" }],
        usesCookieJar: true,
      },
    ],
    sourceTraceCount: 1,
    recordedBrowserElapsedMs: 1200,
    ...overrides,
  };
}

function makeTempDir(prefix = "cairn-causal-store-") {
  return mkdtempSync(join(tmpdir(), prefix));
}

test("resolveCausalPlaybookDir respects EGO_LINUX_STATE_DIR, XDG_CACHE_HOME, and default", () => {
  assert.equal(
    resolveCausalPlaybookDir({ EGO_LINUX_STATE_DIR: "/tmp/custom-state" }),
    "/tmp/custom-state/playbooks-api",
  );
  assert.equal(
    resolveCausalPlaybookDir({ XDG_CACHE_HOME: "/tmp/custom-xdg" }),
    "/tmp/custom-xdg/ego-lite/linux/playbooks-api",
  );
  assert.equal(
    resolveCausalPlaybookDir({}),
    join(homedir(), ".cache", "ego-lite", "linux", "playbooks-api"),
  );
});

test("CausalPlaybookStoreV2 enforces 0o700 dir, 0o600 atomic files, version bumps, CRUD, and origin filter", async () => {
  const root = makeTempDir();
  try {
    const storeDir = join(root, "state", "playbooks-api");
    const store = new CausalPlaybookStoreV2({ baseDir: storeDir });

    const pb1 = makeSafePlaybook({
      id: "alpha.flow-v1_0",
      origin: "https://alpha.example",
    });
    const rec1 = await store.save(pb1);
    assert.equal(rec1.schemaVersion, CAUSAL_PLAYBOOK_SCHEMA_VERSION);
    assert.equal(rec1.version, 1);
    assert.equal(rec1.healCount, 0);
    assert.deepEqual(rec1.stats, {
      runs: 0,
      fastHits: 0,
      heals: 0,
      failures: 0,
    });

    const dirMode = statSync(storeDir).mode & 0o777;
    assert.equal(dirMode, 0o700);

    const filePath = join(storeDir, "alpha.flow-v1_0.json");
    const fileMode = statSync(filePath).mode & 0o777;
    assert.equal(fileMode, 0o600);

    // Ensure no lingering temp files
    const entries = readdirSync(storeDir);
    assert.deepEqual(entries, ["alpha.flow-v1_0.json"]);

    // Heal save increments version & healCount
    const rec2 = await store.save(pb1, { healed: true });
    assert.equal(rec2.version, 2);
    assert.equal(rec2.healCount, 1);
    assert.equal(typeof rec2.lastHealedAtMs, "number");
    assert.equal(rec2.lastStatus, "healed");
    assert.equal(rec2.stats.heals, 1);

    // Save second playbook on different origin
    const pb2 = makeSafePlaybook({
      id: "beta-flow",
      origin: "https://beta.example",
    });
    await store.save(pb2);

    const all = await store.list();
    assert.equal(all.length, 2);
    const filtered = await store.list({ origin: "https://beta.example" });
    assert.equal(filtered.length, 1);
    assert.equal(filtered[0].id, "beta-flow");

    const fetched = await store.get("alpha.flow-v1_0");
    assert.equal(fetched?.version, 2);
    assert.equal(fetched?.healCount, 1);

    assert.equal(await store.delete("beta-flow"), true);
    assert.equal(await store.delete("beta-flow"), false);
    assert.equal(await store.get("beta-flow"), undefined);

    const defA = getDefaultCausalPlaybookStore({ baseDir: storeDir });
    const defB = getDefaultCausalPlaybookStore({ baseDir: storeDir });
    assert.equal(defA, defB);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("CausalPlaybookStoreV2 rejects path traversal and invalid IDs without writing files", async () => {
  const root = makeTempDir();
  try {
    const storeDir = join(root, "playbooks-api");
    const store = new CausalPlaybookStoreV2({ baseDir: storeDir });
    const badIds = [
      "",
      ".",
      "..",
      "../escape",
      "foo/../bar",
      "foo..bar",
      "a/b",
      "a\\b",
      "bad id",
      "bad$id",
      "a".repeat(97),
    ];

    for (const badId of badIds) {
      await assert.rejects(
        () => store.save(makeSafePlaybook({ id: badId })),
        /Invalid playbook id/,
      );
      await assert.rejects(() => store.get(badId), /Invalid playbook id/);
      await assert.rejects(() => store.delete(badId), /Invalid playbook id/);
    }

    assert.equal(existsSync(storeDir), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("assertZeroPlaintextPlaybook Fail-Closed Gate rejects all secret/header/ref leaks and writes 0 bytes", async () => {
  const root = makeTempDir();
  try {
    const storeDir = join(root, "playbooks-api");
    const store = new CausalPlaybookStoreV2({ baseDir: storeDir });

    const invalidCases = [
      [
        "cookie header",
        () => {
          const pb = makeSafePlaybook();
          pb.steps[0].headersTemplate.Cookie = "session=secret";
          return pb;
        },
      ],
      [
        "set-cookie header",
        () => {
          const pb = makeSafePlaybook();
          pb.steps[0].headersTemplate["Set-Cookie"] = "sid=secret; HttpOnly";
          return pb;
        },
      ],
      [
        "un-placeholdered sensitive header (x-api-key)",
        () => {
          const pb = makeSafePlaybook();
          pb.steps[0].headersTemplate["x-api-key"] = "raw-api-key-value";
          return pb;
        },
      ],
      [
        "un-placeholdered sensitive header using {{input:...}}",
        () => {
          const pb = makeSafePlaybook();
          pb.steps[0].headersTemplate["x-auth-token"] = "{{input:token}}";
          return pb;
        },
      ],
      [
        "un-placeholdered sensitive JSON key",
        () => {
          const pb = makeSafePlaybook();
          pb.steps[0].method = "POST";
          pb.steps[0].headersTemplate["content-type"] = "application/json";
          pb.steps[0].bodyTemplate = JSON.stringify({
            username: "alice",
            password: "hunter2-plaintext",
          });
          return pb;
        },
      ],
      [
        "un-placeholdered sensitive form field",
        () => {
          const pb = makeSafePlaybook();
          pb.steps[0].method = "POST";
          pb.steps[0].headersTemplate["content-type"] =
            "application/x-www-form-urlencoded";
          pb.steps[0].bodyTemplate = "user=alice&client_secret=plainsecret";
          return pb;
        },
      ],
      [
        "un-placeholdered sensitive query param",
        () => {
          const pb = makeSafePlaybook();
          pb.steps[0].urlTemplate =
            "http://127.0.0.1:9999/api/search?q={{input:q}}&api_key=plaintext123";
          return pb;
        },
      ],
      [
        "literal JWT token",
        () => {
          const pb = makeSafePlaybook();
          pb.steps[0].bodyTemplate = JSON.stringify({
            note: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.signature123",
          });
          return pb;
        },
      ],
      [
        "literal GitHub ghp_ token",
        () => {
          const pb = makeSafePlaybook();
          pb.steps[0].bodyTemplate = JSON.stringify({
            note: "ghp_1234567890abcdef123456",
          });
          return pb;
        },
      ],
      [
        "literal sk- API key",
        () => {
          const pb = makeSafePlaybook();
          pb.steps[0].bodyTemplate = JSON.stringify({
            note: "sk-proj-abcdef1234567890",
          });
          return pb;
        },
      ],
      [
        "literal AKIA AWS key",
        () => {
          const pb = makeSafePlaybook();
          pb.steps[0].bodyTemplate = JSON.stringify({
            note: "AKIAIOSFODNN7EXAMPLE",
          });
          return pb;
        },
      ],
      [
        "literal Bearer token",
        () => {
          const pb = makeSafePlaybook();
          pb.steps[0].headersTemplate.authorization =
            "Bearer raw_literal_token_123";
          return pb;
        },
      ],
      [
        "invalid parseCredentialRef in credentialRefs",
        () =>
          makeSafePlaybook({
            credentialRefs: ["{{cred:missing_dot}}"],
          }),
      ],
      [
        "invalid parseCredentialRef in header",
        () => {
          const pb = makeSafePlaybook();
          pb.steps[0].headersTemplate.authorization =
            "Bearer {{cred:../evil.token}}";
          return pb;
        },
      ],
      [
        "oversized parseCredentialRef",
        () => {
          const pb = makeSafePlaybook();
          pb.steps[0].headersTemplate["x-api-key"] =
            `{{cred:${"a".repeat(65)}.key}}`;
          return pb;
        },
      ],
    ];

    for (const [label, buildPb] of invalidCases) {
      const pb = buildPb();
      assert.throws(
        () => assertZeroPlaintextPlaybook(pb),
        /Zero-plaintext violation/,
        `assertZeroPlaintextPlaybook should reject: ${label}`,
      );
      await assert.rejects(
        () => store.save(pb),
        /Zero-plaintext violation/,
        `store.save should reject: ${label}`,
      );
    }

    // Zero bytes / zero directories written on disk
    assert.equal(existsSync(storeDir), false);

    // Valid placeholders pass cleanly
    const validPb = makeSafePlaybook();
    validPb.steps[0].headersTemplate["x-csrf-token"] =
      "{{extract:step_0.csrf}}";
    assert.doesNotThrow(() => assertZeroPlaintextPlaybook(validPb));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("validateResponseAgainstSchema detects type, property, required, and items drift", () => {
  const sample = {
    ok: true,
    user: { id: 42, name: "Ada" },
    items: [{ sku: "A-1", qty: 3 }],
  };
  const schema = inferJsonSchema(sample);

  assert.deepEqual(
    validateResponseAgainstSchema("step_1", schema, {
      ok: false,
      user: { id: 99, name: "Grace" },
      items: [{ sku: "B-2", qty: 1 }],
    }),
    [],
  );

  // Empty array matches array schema cleanly
  assert.deepEqual(
    validateResponseAgainstSchema("step_1", schema, {
      ok: true,
      user: { id: 1, name: "Alan" },
      items: [],
    }),
    [],
  );

  // Top-level type mismatch
  const rootDrift = validateResponseAgainstSchema("step_1", schema, ["bad"]);
  assert.equal(rootDrift.length, 1);
  assert.equal(rootDrift[0].path, "$");
  assert.equal(rootDrift[0].expectedType, "object");
  assert.equal(rootDrift[0].actualType, "array");

  // Missing property + nested type mismatch + array item drift
  const nestedDrift = validateResponseAgainstSchema("step_1", schema, {
    ok: true,
    user: { id: "42" }, // missing name + id is string instead of number
    items: [{ sku: 123, qty: 3 }], // sku is number instead of string
  });
  assert.equal(nestedDrift.length, 3);
  assert.ok(
    nestedDrift.some(
      (v) => v.path === "$.user.name" && v.actualType === "missing",
    ),
  );
  assert.ok(
    nestedDrift.some(
      (v) =>
        v.path === "$.user.id" &&
        v.expectedType === "number" &&
        v.actualType === "string",
    ),
  );
  assert.ok(
    nestedDrift.some(
      (v) =>
        v.path === "$.items[0].sku" &&
        v.expectedType === "string" &&
        v.actualType === "number",
    ),
  );

  // Explicit JSON Schema `required` allows absent optional fields
  const explicitSchema = {
    type: "object",
    required: ["id"],
    properties: {
      id: { type: "number" },
      nickname: { type: "string" },
    },
  };
  assert.deepEqual(
    validateResponseAgainstSchema("step_1", explicitSchema, { id: 7 }),
    [],
  );
  const missingReq = validateResponseAgainstSchema("step_1", explicitSchema, {
    nickname: "neo",
  });
  assert.equal(missingReq.length, 1);
  assert.equal(missingReq[0].path, "$.id");
});

// ---------------------------------------------------------------------------
// Integration tests for runDistilledOrHeal against local HTTP server
// ---------------------------------------------------------------------------

let server;
let baseUrl = "";
let serverMode = "v1"; // "v1" | "auth401" | "auth403" | "gone410" | "drift" | "v2" | "missing_ext"
let activeToken = "tok_v1_valid";

function readReqBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
}

before(async () => {
  server = http.createServer(async (req, res) => {
    const u = new URL(req.url || "/", "http://127.0.0.1");
    await readReqBody(req);

    if (u.pathname === "/api/v1/items") {
      if (serverMode === "auth401") {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "token expired" }));
        return;
      }
      if (serverMode === "auth403") {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "forbidden" }));
        return;
      }
      if (serverMode === "gone410") {
        res.writeHead(410, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "endpoint deprecated" }));
        return;
      }
      if (serverMode === "drift") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            results: [{ uuid: "u-1", label: "drifted" }],
            count: 1,
          }),
        );
        return;
      }
      if (serverMode === "missing_ext") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            items: [{ id: 1, title: "ok" }],
            total: 1,
            // nextCursor intentionally omitted when serverMode === "missing_ext"
          }),
        );
        return;
      }

      const auth = req.headers.authorization;
      if (auth !== `Bearer ${activeToken}`) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      const q = u.searchParams.get("q") ?? "";
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          items: [{ id: 101, title: `v1:${q}` }],
          total: 1,
          nextCursor: "cur_1",
        }),
      );
      return;
    }

    if (u.pathname === "/api/v2/items") {
      const auth = req.headers.authorization;
      if (auth !== `Bearer ${activeToken}`) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      const q = u.searchParams.get("q") ?? "";
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          results: [{ uuid: "u-202", label: `v2:${q}` }],
          count: 1,
        }),
      );
      return;
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
  });

  await new Promise((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const addr = server.address();
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

after(async () => {
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
});

function makeTraces({
  path = "/api/v1/items",
  query = "cairn",
  token = "tok_v1_valid",
  responseBody = {
    items: [{ id: 101, title: "v1:cairn" }],
    total: 1,
    nextCursor: "cur_1",
  },
  elapsedMs = 1500,
}) {
  return [
    {
      stepIndex: 0,
      action: { kind: "fill", target: "#q", value: query },
      pageUrlBefore: `${baseUrl}/app`,
      pageUrlAfter: `${baseUrl}/app`,
      startedAtMs: 1000,
      endedAtMs: 1000 + elapsedMs,
      elapsedMs,
      outcomeOk: true,
      inferredInputValues: { q: query },
      triggeredRequests: [
        {
          id: "req-1",
          stepIndex: 0,
          method: "GET",
          url: `${baseUrl}${path}?q=${encodeURIComponent(query)}`,
          normalizedUrlPattern: `${path}?q=`,
          status: 200,
          mime: "application/json",
          startedAtMs: 1010,
          latencyMs: 5,
          requestHeaders: {
            authorization: `Bearer ${token}`,
            accept: "application/json",
          },
          responseBodyPreview: JSON.stringify(responseBody),
          responseSchema: inferJsonSchema(responseBody),
          isMutation: false,
        },
      ],
    },
  ];
}

test("runDistilledOrHeal: cache miss -> recorded_fresh -> fast cache hit (>= 20x speedup)", async () => {
  const root = makeTempDir();
  try {
    serverMode = "v1";
    activeToken = "tok_v1_valid";
    const store = new CausalPlaybookStoreV2({ baseDir: join(root, "pb-api") });

    let reRecordCalls = 0;
    const first = await runDistilledOrHeal({
      store,
      playbookId: "items-search",
      inputs: { q: "widgets" },
      replayOpts: {
        allowLoopback: true,
        credentials: {
          "127.0.0.1": { authorization: "Bearer tok_v1_valid" },
        },
      },
      reRecord: async ({ reason }) => {
        reRecordCalls += 1;
        assert.equal(reason, "cache_miss");
        return {
          traces: makeTraces({}),
          distillOpts: { name: "Items Search", origin: baseUrl },
        };
      },
    });

    assert.equal(first.ok, true);
    assert.equal(first.mode, "recorded_fresh");
    assert.equal(first.healed, false);
    assert.equal(first.healReason, "cache_miss");
    assert.equal(first.playbookVersion, 1);
    assert.equal(reRecordCalls, 1);
    assert.equal(
      first.replay?.stepResults[0]?.json?.items[0]?.title,
      "v1:widgets",
    );

    // Second run must hit cache with >= 20x speedup and zero reRecord calls
    const second = await runDistilledOrHeal({
      store,
      playbookId: "items-search",
      inputs: { q: "gadgets" },
      replayOpts: {
        allowLoopback: true,
        credentials: {
          "127.0.0.1": { authorization: "Bearer tok_v1_valid" },
        },
      },
      reRecord: async () => {
        reRecordCalls += 1;
        throw new Error("Should not reRecord on fast cache hit");
      },
    });

    assert.equal(second.ok, true);
    assert.equal(second.mode, "fast_replay");
    assert.equal(second.healed, false);
    assert.equal(second.playbookVersion, 1);
    assert.equal(reRecordCalls, 1);
    assert.ok(
      second.speedupRatio >= 20,
      `Expected speedupRatio >= 20, got ${second.speedupRatio}`,
    );
    assert.equal(
      second.replay?.stepResults[0]?.json?.items[0]?.title,
      "v1:gadgets",
    );

    const stored = await store.get("items-search");
    assert.equal(stored?.stats.runs, 2);
    assert.equal(stored?.stats.fastHits, 1);
    assert.equal(stored?.lastStatus, "ok");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("runDistilledOrHeal: auto-heals on 401, 403, 410, schema_drift, and missing_extractor; subsequent call uses healed version", async () => {
  const root = makeTempDir();
  try {
    const store = new CausalPlaybookStoreV2({ baseDir: join(root, "pb-api") });
    const initialPb = distillApiPlaybook(makeTraces({}), {
      id: "heal-flow",
      name: "Heal Flow",
      origin: baseUrl,
    });
    await store.save(initialPb);

    const creds = {
      "127.0.0.1": { authorization: "Bearer tok_v2_refreshed" },
    };

    // 1. 401 where reRecord still fails verification -> fails honestly without corrupting v1
    serverMode = "auth401";
    let reRecordCount = 0;
    const res401StillFailing = await runDistilledOrHeal({
      store,
      playbookId: "heal-flow",
      inputs: { q: "alpha" },
      replayOpts: {
        allowLoopback: true,
        credentials: { "127.0.0.1": { authorization: "Bearer tok_v1_valid" } },
      },
      reRecord: async ({ reason, previousRecord }) => {
        reRecordCount += 1;
        assert.equal(reason, "http_auth_401");
        assert.equal(previousRecord?.version, 1);
        serverMode = "v1";
        activeToken = "tok_v2_refreshed";
        return {
          traces: makeTraces({ token: "tok_v2_refreshed" }),
          distillOpts: { id: "heal-flow", origin: baseUrl },
        };
      },
    });
    assert.equal(res401StillFailing.ok, false);
    assert.equal(res401StillFailing.mode, "failed");
    assert.equal(reRecordCount, 1);
    assert.equal((await store.get("heal-flow"))?.version, 1);

    // 1b. Clean 401 -> heal where rotated credential succeeds
    serverMode = "auth401";
    const res401Heal = await runDistilledOrHeal({
      store,
      playbookId: "heal-flow",
      inputs: { q: "alpha" },
      replayOpts: { allowLoopback: true, credentials: creds },
      reRecord: async ({ reason }) => {
        assert.equal(reason, "http_auth_401");
        serverMode = "v1";
        activeToken = "tok_v2_refreshed";
        return {
          traces: makeTraces({ token: "tok_v2_refreshed" }),
          distillOpts: { id: "heal-flow", origin: baseUrl },
        };
      },
    });
    assert.equal(res401Heal.ok, true);
    assert.equal(res401Heal.mode, "healed_replay");
    assert.equal(res401Heal.healed, true);
    assert.equal(res401Heal.healReason, "http_auth_401");
    assert.equal(res401Heal.playbookVersion, 2);
    assert.equal(res401Heal.healedPlaybook?.healCount, 1);

    // 2. 403 -> heal
    serverMode = "auth403";
    const res403Heal = await runDistilledOrHeal({
      store,
      playbookId: "heal-flow",
      inputs: { q: "beta" },
      replayOpts: { allowLoopback: true, credentials: creds },
      reRecord: async ({ reason, previousRecord }) => {
        assert.equal(reason, "http_forbidden_403");
        assert.equal(previousRecord?.version, 2);
        serverMode = "v1";
        return {
          traces: makeTraces({ token: "tok_v2_refreshed" }),
        };
      },
    });
    assert.equal(res403Heal.ok, true);
    assert.equal(res403Heal.mode, "healed_replay");
    assert.equal(res403Heal.playbookVersion, 3);
    assert.equal(res403Heal.healedPlaybook?.healCount, 2);

    // 3. 410 Gone -> endpoint migrated to /api/v2/items -> heal
    serverMode = "gone410";
    const res410Heal = await runDistilledOrHeal({
      store,
      playbookId: "heal-flow",
      inputs: { q: "gamma" },
      replayOpts: { allowLoopback: true, credentials: creds },
      reRecord: async ({ reason }) => {
        assert.equal(reason, "http_gone_410");
        serverMode = "v2";
        return {
          traces: makeTraces({
            path: "/api/v2/items",
            token: "tok_v2_refreshed",
            responseBody: {
              results: [{ uuid: "u-202", label: "v2:gamma" }],
              count: 1,
            },
          }),
        };
      },
    });
    assert.equal(res410Heal.ok, true);
    assert.equal(res410Heal.mode, "healed_replay");
    assert.equal(res410Heal.healReason, "http_gone_410");
    assert.equal(res410Heal.playbookVersion, 4);
    assert.equal(res410Heal.healedPlaybook?.healCount, 3);

    // Subsequent call hits v4 directly with NO reRecord and >= 20x speedup
    let calledAfter410 = false;
    const hitV4 = await runDistilledOrHeal({
      store,
      playbookId: "heal-flow",
      inputs: { q: "delta" },
      replayOpts: { allowLoopback: true, credentials: creds },
      reRecord: async () => {
        calledAfter410 = true;
        throw new Error("Should not call reRecord after healing");
      },
    });
    assert.equal(hitV4.ok, true);
    assert.equal(hitV4.mode, "fast_replay");
    assert.equal(hitV4.playbookVersion, 4);
    assert.equal(calledAfter410, false);
    assert.ok(hitV4.speedupRatio >= 20);
    assert.equal(
      hitV4.replay?.stepResults[0]?.json?.results[0]?.label,
      "v2:delta",
    );

    // 4. Schema drift -> heal to v1 schema again
    // Seed a v1 playbook and switch server to "drift" (returns { results, count } instead of { items, total })
    await store.save(
      distillApiPlaybook(makeTraces({ token: "tok_v2_refreshed" }), {
        id: "drift-flow",
        origin: baseUrl,
      }),
    );
    serverMode = "drift";
    const driftHeal = await runDistilledOrHeal({
      store,
      playbookId: "drift-flow",
      inputs: { q: "epsilon" },
      replayOpts: { allowLoopback: true, credentials: creds },
      reRecord: async ({ reason }) => {
        assert.equal(reason, "schema_drift");
        serverMode = "v2";
        return {
          traces: makeTraces({
            path: "/api/v2/items",
            token: "tok_v2_refreshed",
            responseBody: {
              results: [{ uuid: "u-202", label: "v2:epsilon" }],
              count: 1,
            },
          }),
        };
      },
    });
    assert.equal(driftHeal.ok, true);
    assert.equal(driftHeal.mode, "healed_replay");
    assert.equal(driftHeal.healReason, "schema_drift");
    assert.ok((driftHeal.schemaDrift?.length ?? 0) > 0);
    assert.equal(driftHeal.playbookVersion, 2);
    assert.equal(driftHeal.healedPlaybook?.healCount, 1);

    // Subsequent call hits healed v2 without reRecord
    let calledAfterDrift = false;
    const postDriftHit = await runDistilledOrHeal({
      store,
      playbookId: "drift-flow",
      inputs: { q: "zeta" },
      replayOpts: { allowLoopback: true, credentials: creds },
      reRecord: async () => {
        calledAfterDrift = true;
        throw new Error("Should not call reRecord on healed playbook");
      },
    });
    assert.equal(postDriftHit.ok, true);
    assert.equal(postDriftHit.mode, "fast_replay");
    assert.equal(postDriftHit.playbookVersion, 2);
    assert.equal(calledAfterDrift, false);
    assert.ok(postDriftHit.speedupRatio >= 20);

    // 5. missing_extractor (with schema validation disabled so missing_extractor triggers)
    const extPb = distillApiPlaybook(
      makeTraces({ token: "tok_v2_refreshed" }),
      { id: "ext-flow", origin: baseUrl },
    );
    extPb.steps[0].extractors = [
      { name: "nextCursor", jsonPath: "$.nextCursor" },
    ];
    await store.save(extPb);

    serverMode = "missing_ext";
    const extHeal = await runDistilledOrHeal({
      store,
      playbookId: "ext-flow",
      inputs: { q: "theta" },
      validateResponseSchema: false,
      replayOpts: { allowLoopback: true, credentials: creds },
      reRecord: async ({ reason }) => {
        assert.equal(reason, "missing_extractor");
        serverMode = "v2";
        return {
          traces: makeTraces({
            path: "/api/v2/items",
            token: "tok_v2_refreshed",
            responseBody: {
              results: [{ uuid: "u-202", label: "v2:theta" }],
              count: 1,
            },
          }),
        };
      },
    });
    assert.equal(extHeal.ok, true);
    assert.equal(extHeal.mode, "healed_replay");
    assert.equal(extHeal.healReason, "missing_extractor");
    assert.equal(extHeal.playbookVersion, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("runDistilledOrHeal with autoHeal: false fails honestly without calling reRecord or mutating store", async () => {
  const root = makeTempDir();
  try {
    const storeDir = join(root, "pb-api");
    const store = new CausalPlaybookStoreV2({ baseDir: storeDir });
    const pb = distillApiPlaybook(makeTraces({}), {
      id: "no-heal-flow",
      origin: baseUrl,
    });
    await store.save(pb);

    const filePath = join(storeDir, "no-heal-flow.json");
    const rawBefore = readFileSync(filePath, "utf8");
    const recordBefore = await store.get("no-heal-flow");

    let reRecordCalled = false;
    serverMode = "auth401";
    const res401 = await runDistilledOrHeal({
      store,
      playbookId: "no-heal-flow",
      inputs: { q: "test" },
      autoHeal: false,
      replayOpts: {
        allowLoopback: true,
        credentials: { "127.0.0.1": { authorization: "Bearer tok_v1_valid" } },
      },
      reRecord: async () => {
        reRecordCalled = true;
        return { traces: makeTraces({}) };
      },
    });

    assert.equal(res401.ok, false);
    assert.equal(res401.mode, "failed");
    assert.equal(res401.healed, false);
    assert.equal(res401.healReason, "http_auth_401");
    assert.equal(reRecordCalled, false);

    // Also test schema drift with autoHeal: false
    serverMode = "drift";
    const resDrift = await runDistilledOrHeal({
      store,
      playbookId: "no-heal-flow",
      inputs: { q: "test" },
      autoHeal: false,
      replayOpts: {
        allowLoopback: true,
        credentials: { "127.0.0.1": { authorization: "Bearer tok_v1_valid" } },
      },
      reRecord: async () => {
        reRecordCalled = true;
        return { traces: makeTraces({}) };
      },
    });
    assert.equal(resDrift.ok, false);
    assert.equal(resDrift.mode, "failed");
    assert.equal(resDrift.healed, false);
    assert.equal(resDrift.healReason, "schema_drift");
    assert.ok((resDrift.schemaDrift?.length ?? 0) > 0);
    assert.equal(reRecordCalled, false);

    // Store bytes & record completely untouched
    const rawAfter = readFileSync(filePath, "utf8");
    const recordAfter = await store.get("no-heal-flow");
    assert.equal(rawAfter, rawBefore);
    assert.deepEqual(recordAfter, recordBefore);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("runDistilledOrHeal fails closed if reRecord produces plaintext secret without mutating store", async () => {
  const root = makeTempDir();
  try {
    const store = new CausalPlaybookStoreV2({ baseDir: join(root, "pb-api") });
    const pb = distillApiPlaybook(makeTraces({}), {
      id: "leak-guard",
      origin: baseUrl,
    });
    await store.save(pb);
    const before = await store.get("leak-guard");

    serverMode = "auth401";
    const res = await runDistilledOrHeal({
      store,
      playbookId: "leak-guard",
      inputs: { q: "x" },
      replayOpts: {
        allowLoopback: true,
        credentials: { "127.0.0.1": { authorization: "Bearer tok_v1_valid" } },
      },
      reRecord: async () => {
        const leaky = makeSafePlaybook({ id: "leak-guard" });
        leaky.steps[0].headersTemplate.authorization = "Bearer raw_leaked_jwt";
        return leaky;
      },
    });

    assert.equal(res.ok, false);
    assert.equal(res.mode, "failed");
    assert.equal(res.healed, false);
    assert.match(res.error ?? "", /Zero-plaintext violation/);

    const after = await store.get("leak-guard");
    assert.equal(after?.version, before?.version);
    assert.equal(after?.healCount, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("CausalPlaybookStoreV2 serializes concurrent fast_hit updates, honors flush/delete ordering, clamps NaN opts, and re-validates on disk flush", async () => {
  const root = makeTempDir();
  try {
    const storeDir = join(root, "pb-batch");
    const store = new CausalPlaybookStoreV2({
      baseDir: storeDir,
      statsFlushBatchSize: 8,
      statsFlushMaxAgeMs: 60_000,
    });
    const pb = makeSafePlaybook({ id: "concurrent-flow" });
    await store.save(pb);

    // 20 concurrent fast_hit updates crossing multiple batch boundaries -> 0 lost updates
    await Promise.all(
      Array.from({ length: 20 }, (_, idx) =>
        store.recordRun("concurrent-flow", {
          kind: "fast_hit",
          speedupRatio: 10 + idx,
        }),
      ),
    );
    const inMem = await store.get("concurrent-flow");
    assert.equal(inMem?.stats.runs, 20);
    assert.equal(inMem?.stats.fastHits, 20);

    // Explicit flush persists exact stats to disk for fresh store instances
    await store.flush("concurrent-flow");
    const freshReader = new CausalPlaybookStoreV2({ baseDir: storeDir });
    const onDisk = await freshReader.get("concurrent-flow");
    assert.equal(onDisk?.stats.runs, 20);
    assert.equal(onDisk?.stats.fastHits, 20);

    // Concurrent recordRun + delete must never resurrect a deleted playbook
    await Promise.all([
      store.recordRun("concurrent-flow", { kind: "fast_hit" }),
      store.delete("concurrent-flow"),
      store.flush("concurrent-flow"),
    ]);
    assert.equal(await store.get("concurrent-flow"), undefined);
    const readerAfterDelete = new CausalPlaybookStoreV2({ baseDir: storeDir });
    assert.equal(await readerAfterDelete.get("concurrent-flow"), undefined);

    // Outward mutation isolation: mutating returned records from save/get/recordRun
    // must not alias or corrupt cached state or disk flushes
    const inputPb = makeSafePlaybook({ id: "mutate-guard" });
    const saved = await store.save(inputPb, { id: "mutate-guard-alias" });
    assert.equal(inputPb.id, "mutate-guard");
    saved.playbook.steps[0].headersTemplate.authorization =
      "Bearer sk-secret-mutated-in-place";
    saved.stats.runs = 999;

    const fetched = await store.get("mutate-guard-alias");
    assert.equal(
      fetched?.playbook.steps[0].headersTemplate.authorization,
      "Bearer {{cred:demo.api_key}}",
    );
    assert.equal(fetched?.stats.runs, 0);
    fetched.stats.fastHits = 888;

    const afterRun = await store.recordRun("mutate-guard-alias", {
      kind: "fast_hit",
    });
    assert.equal(afterRun?.stats.runs, 1);
    assert.equal(afterRun?.stats.fastHits, 1);
    afterRun.playbook.steps[0].headersTemplate.authorization =
      "Bearer sk-mutated-after-run";

    await store.flush("mutate-guard-alias");
    const readerAfterMutate = new CausalPlaybookStoreV2({ baseDir: storeDir });
    const persisted = await readerAfterMutate.get("mutate-guard-alias");
    assert.equal(
      persisted?.playbook.steps[0].headersTemplate.authorization,
      "Bearer {{cred:demo.api_key}}",
    );
    assert.equal(persisted?.stats.fastHits, 1);

    // NaN / negative constructor options clamp safely instead of disabling batching
    const sanitized = new CausalPlaybookStoreV2({
      baseDir: join(root, "pb-sanitized"),
      statsFlushBatchSize: Number.NaN,
      statsFlushMaxAgeMs: -1,
      maxCacheEntries: 0,
    });
    await sanitized.save(makeSafePlaybook({ id: "clamp-ok" }));
    await sanitized.recordRun("clamp-ok", { kind: "fast_hit" });
    await sanitized.flush();
    assert.equal((await sanitized.get("clamp-ok"))?.stats.fastHits, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("assertZeroPlaintextPlaybook hardening: case-insensitive Content-Type, templated JSON bodies, and multi-{{cred: tokens", () => {
  // 1. Capitalized Content-Type header still triggers JSON body check
  const capContentType = makeSafePlaybook();
  capContentType.steps[0].method = "POST";
  capContentType.steps[0].headersTemplate["Content-Type"] =
    "application/json; charset=utf-8";
  capContentType.steps[0].bodyTemplate = JSON.stringify({
    password: "plaintext-secret",
  });
  assert.throws(
    () => assertZeroPlaintextPlaybook(capContentType),
    /Zero-plaintext violation/,
  );

  // 2. Templated JSON body with unquoted {{input:...}} before sensitive key still caught
  const templatedJsonRaw = makeSafePlaybook();
  templatedJsonRaw.steps[0].method = "POST";
  templatedJsonRaw.steps[0].headersTemplate["Content-Type"] =
    "application/json";
  templatedJsonRaw.steps[0].bodyTemplate =
    '{"limit": {{input:n}}, "password": "raw"}';
  assert.throws(
    () => assertZeroPlaintextPlaybook(templatedJsonRaw),
    /Zero-plaintext violation/,
  );

  const templatedJsonInputPwd = makeSafePlaybook();
  templatedJsonInputPwd.steps[0].method = "POST";
  templatedJsonInputPwd.steps[0].bodyTemplate =
    '{"limit": {{input:n}}, "password": {{input:pw}}}';
  assert.throws(
    () => assertZeroPlaintextPlaybook(templatedJsonInputPwd),
    /Zero-plaintext violation/,
  );

  const templatedJsonValidCred = makeSafePlaybook();
  templatedJsonValidCred.steps[0].method = "POST";
  templatedJsonValidCred.steps[0].bodyTemplate =
    '{"limit": {{input:n}}, "password": {{cred:demo.api_key}}}';
  assert.doesNotThrow(() =>
    assertZeroPlaintextPlaybook(templatedJsonValidCred),
  );

  // 3. Second unclosed or malformed {{cred: token fails closed
  const secondUnclosed = makeSafePlaybook();
  secondUnclosed.steps[0].headersTemplate["x-custom"] =
    "ok={{cred:demo.api_key}} broken={{cred:unclosed";
  assert.throws(
    () => assertZeroPlaintextPlaybook(secondUnclosed),
    /Zero-plaintext violation.*malformed credential reference/,
  );

  const singleBraceThenValid = makeSafePlaybook();
  singleBraceThenValid.steps[0].headersTemplate["x-custom"] =
    "{{cred:demo.api_key} {{cred:demo.other}}";
  assert.throws(
    () => assertZeroPlaintextPlaybook(singleBraceThenValid),
    /Zero-plaintext violation/,
  );

  // 4. Unparseable JSON with json Content-Type fails closed
  const trailingCommaJsonCt = makeSafePlaybook();
  trailingCommaJsonCt.steps[0].method = "POST";
  trailingCommaJsonCt.steps[0].headersTemplate["Content-Type"] =
    "application/json";
  trailingCommaJsonCt.steps[0].bodyTemplate =
    '{"password":"plaintext-secret",}';
  assert.throws(
    () => assertZeroPlaintextPlaybook(trailingCommaJsonCt),
    /Zero-plaintext violation/,
  );

  const unquotedVarJsonCt = makeSafePlaybook();
  unquotedVarJsonCt.steps[0].method = "POST";
  unquotedVarJsonCt.steps[0].headersTemplate["Content-Type"] =
    "application/json";
  unquotedVarJsonCt.steps[0].bodyTemplate = '{"limit": {{var}}, "ok": true}';
  assert.throws(
    () => assertZeroPlaintextPlaybook(unquotedVarJsonCt),
    /Zero-plaintext violation/,
  );

  // 5. Unparseable '{'/'[' body without json Content-Type still catches sensitive keys & form payloads
  const unparseableNoCt = makeSafePlaybook();
  unparseableNoCt.steps[0].method = "POST";
  unparseableNoCt.steps[0].bodyTemplate = '{"password": "raw",}';
  assert.throws(
    () => assertZeroPlaintextPlaybook(unparseableNoCt),
    /Zero-plaintext violation/,
  );

  const unparseableVarNoCt = makeSafePlaybook();
  unparseableVarNoCt.steps[0].method = "POST";
  unparseableVarNoCt.steps[0].bodyTemplate = '{"password": {{var}}}';
  assert.throws(
    () => assertZeroPlaintextPlaybook(unparseableVarNoCt),
    /Zero-plaintext violation/,
  );

  const unparseableSafeCredNoCt = makeSafePlaybook();
  unparseableSafeCredNoCt.steps[0].method = "POST";
  unparseableSafeCredNoCt.steps[0].bodyTemplate =
    '{"password": {{cred:demo.api_key}},}';
  assert.doesNotThrow(() =>
    assertZeroPlaintextPlaybook(unparseableSafeCredNoCt),
  );

  const formStartingWithBrace = makeSafePlaybook();
  formStartingWithBrace.steps[0].method = "POST";
  formStartingWithBrace.steps[0].headersTemplate["Content-Type"] =
    "application/x-www-form-urlencoded";
  formStartingWithBrace.steps[0].bodyTemplate = "{prefix}=1&password=raw";
  assert.throws(
    () => assertZeroPlaintextPlaybook(formStartingWithBrace),
    /Zero-plaintext violation/,
  );
});

test("CausalPlaybookStoreV2 auto-flushes on batch size, statsFlushMaxAgeMs: 0, positive maxAge, and preserves dirty entries under LRU eviction", async () => {
  const root = makeTempDir();
  try {
    // 1. Batch auto-flush without explicit flush()
    const batchDir = join(root, "pb-auto-batch");
    const batchStore = new CausalPlaybookStoreV2({
      baseDir: batchDir,
      statsFlushBatchSize: 3,
      statsFlushMaxAgeMs: 60_000,
    });
    await batchStore.save(makeSafePlaybook({ id: "batch-auto" }));
    await batchStore.recordRun("batch-auto", { kind: "fast_hit" });
    await batchStore.recordRun("batch-auto", { kind: "fast_hit" });
    // Not yet flushed at 2/3
    assert.equal(
      (await new CausalPlaybookStoreV2({ baseDir: batchDir }).get("batch-auto"))
        ?.stats.fastHits,
      0,
    );
    // 3rd fast_hit crosses batch size and auto-flushes
    await batchStore.recordRun("batch-auto", { kind: "fast_hit" });
    assert.equal(
      (await new CausalPlaybookStoreV2({ baseDir: batchDir }).get("batch-auto"))
        ?.stats.fastHits,
      3,
    );

    // 2. statsFlushMaxAgeMs: 0 flushes immediately on every fast_hit
    const zeroAgeDir = join(root, "pb-zero-age");
    const zeroAgeStore = new CausalPlaybookStoreV2({
      baseDir: zeroAgeDir,
      statsFlushBatchSize: 100,
      statsFlushMaxAgeMs: 0,
    });
    await zeroAgeStore.save(makeSafePlaybook({ id: "zero-age" }));
    await zeroAgeStore.recordRun("zero-age", { kind: "fast_hit" });
    assert.equal(
      (await new CausalPlaybookStoreV2({ baseDir: zeroAgeDir }).get("zero-age"))
        ?.stats.fastHits,
      1,
    );

    // 3. Positive statsFlushMaxAgeMs flushes after age threshold elapses
    const posAgeDir = join(root, "pb-pos-age");
    const posAgeStore = new CausalPlaybookStoreV2({
      baseDir: posAgeDir,
      statsFlushBatchSize: 100,
      statsFlushMaxAgeMs: 25,
    });
    await posAgeStore.save(makeSafePlaybook({ id: "pos-age" }));
    await posAgeStore.recordRun("pos-age", { kind: "fast_hit" });
    assert.equal(
      (await new CausalPlaybookStoreV2({ baseDir: posAgeDir }).get("pos-age"))
        ?.stats.fastHits,
      0,
    );
    await new Promise((r) => setTimeout(r, 40));
    await posAgeStore.recordRun("pos-age", { kind: "fast_hit" });
    assert.equal(
      (await new CausalPlaybookStoreV2({ baseDir: posAgeDir }).get("pos-age"))
        ?.stats.fastHits,
      2,
    );

    // 4. Dirty eviction pressure never drops dirty entries
    const evictDir = join(root, "pb-evict");
    const evictStore = new CausalPlaybookStoreV2({
      baseDir: evictDir,
      statsFlushBatchSize: 100,
      statsFlushMaxAgeMs: 60_000,
      maxCacheEntries: 2,
    });
    await evictStore.save(makeSafePlaybook({ id: "dirty-1" }));
    await evictStore.save(makeSafePlaybook({ id: "dirty-2" }));
    await evictStore.recordRun("dirty-1", { kind: "fast_hit" });
    await evictStore.recordRun("dirty-2", { kind: "fast_hit" });
    // Insert 4 clean entries exceeding maxCacheEntries*2=4; dirty entries must survive
    for (let i = 1; i <= 4; i += 1) {
      await evictStore.save(makeSafePlaybook({ id: `clean-${i}` }));
    }
    await evictStore.flush();
    const evictReader = new CausalPlaybookStoreV2({ baseDir: evictDir });
    assert.equal((await evictReader.get("dirty-1"))?.stats.fastHits, 1);
    assert.equal((await evictReader.get("dirty-2"))?.stats.fastHits, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("CausalPlaybookStoreV2 flush() collects partial failures into AggregateError, delete() preserves cache on unlink error, ENOENT dir recreates, and list() skips '..'", async () => {
  const root = makeTempDir();
  try {
    const storeDir = join(root, "pb-faults");
    const store = new CausalPlaybookStoreV2({
      baseDir: storeDir,
      statsFlushBatchSize: 64,
      statsFlushMaxAgeMs: 60_000,
    });

    await store.save(makeSafePlaybook({ id: "fail-a" }));
    await store.save(makeSafePlaybook({ id: "ok-b" }));
    await store.save(makeSafePlaybook({ id: "fail-c" }));
    await store.recordRun("fail-a", { kind: "fast_hit" });
    await store.recordRun("ok-b", { kind: "fast_hit" });
    await store.recordRun("fail-c", { kind: "fast_hit" });

    // Replace fail-a.json and fail-c.json with directories so rename/unlink fails with EISDIR/EPERM
    const pathA = join(storeDir, "fail-a.json");
    const pathC = join(storeDir, "fail-c.json");
    rmSync(pathA);
    rmSync(pathC);
    mkdirSync(pathA);
    mkdirSync(pathC);

    // delete() must fail BEFORE deleting cached dirty stats
    await assert.rejects(() => store.delete("fail-a"));
    assert.equal((await store.get("fail-a"))?.stats.fastHits, 1);

    // flush() must still flush ok-b and throw AggregateError for fail-a and fail-c
    let flushErr;
    try {
      await store.flush();
    } catch (err) {
      flushErr = err;
    }
    assert.ok(flushErr instanceof AggregateError);
    assert.equal(flushErr.errors.length, 2);

    const reader = new CausalPlaybookStoreV2({ baseDir: storeDir });
    assert.equal((await reader.get("ok-b"))?.stats.fastHits, 1);

    // Single failure rethrows the single error directly (not wrapped in AggregateError)
    await assert.rejects(
      () => store.flush("fail-a"),
      (err) => !(err instanceof AggregateError),
    );

    // Remove directory blockers and verify ENOENT dir recreate recovery
    rmSync(storeDir, { recursive: true, force: true });
    assert.equal(existsSync(storeDir), false);
    await store.recordRun("ok-b", { kind: "fast_hit" });
    await store.flush("ok-b");
    assert.equal(existsSync(storeDir), true);
    assert.equal(statSync(storeDir).mode & 0o777, 0o700);
    assert.equal(
      (await new CausalPlaybookStoreV2({ baseDir: storeDir }).get("ok-b"))
        ?.stats.fastHits,
      2,
    );

    // list() skips files containing '..' cleanly
    writeFileSync(join(storeDir, "bad..id.json"), "{}");
    const listed = await store.list();
    assert.equal(
      listed.some((item) => item.id.includes("..")),
      false,
    );

    // Interleaved delete() + recordRun() leaves no ghost record on disk
    await Promise.all([
      store.delete("ok-b"),
      store.recordRun("ok-b", { kind: "fast_hit" }),
    ]);
    assert.equal(await store.get("ok-b"), undefined);
    assert.equal(
      await new CausalPlaybookStoreV2({ baseDir: storeDir }).get("ok-b"),
      undefined,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
