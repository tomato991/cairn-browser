import assert from "node:assert/strict";
import {
  lstatSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";
import { executeDistilledPlaybook } from "../dist/src/engine/causal-api-tap.js";
import {
  assertZeroPlaintextPlaybook,
  CausalPlaybookStoreV2,
} from "../dist/src/engine/causal-playbook-store.js";
import {
  compileRecordedPlaybook,
  MAX_RECORD_TRACE_BYTES,
  normalizeTraceInput,
  parseRecordArgs,
  RECORD_USAGE,
  redactPlaybookSecrets,
  runRecordCli,
} from "../dist/src/record-playbook.js";
import { parseCredentialRef } from "../dist/src/security/action-policy.js";
import { resolveCredential } from "../dist/src/security/credential-store.js";

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), "cairn-record-test-"));
}

function createSink() {
  let buffer = "";
  return {
    write(chunk) {
      buffer += String(chunk);
    },
    read() {
      return buffer;
    },
  };
}

function makeMulberry32(seed) {
  let t = seed >>> 0;
  return () => {
    t = (t + 0x6d2b79f5) >>> 0;
    let x = Math.imul(t ^ (t >>> 15), 1 | t);
    x ^= x + Math.imul(x ^ (x >>> 7), 61 | x);
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

function randomAlphaNum(rng, len) {
  const chars =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-";
  let out = "";
  for (let i = 0; i < len; i += 1) {
    out += chars[Math.floor(rng() * chars.length)];
  }
  return out;
}

test("normalizeTraceInput accepts traces array, { traces }, { steps } and strips __proto__ keys", () => {
  const fromSteps = normalizeTraceInput({
    steps: [
      {
        method: "post",
        url: "https://api.example.com/v1/items/42",
        headers: JSON.parse('{"x-test":"ok","__proto__":{"polluted":true}}'),
        body: '{"name":"widget"}',
        status: 201,
        responseBody: '{"id":"item_9"}',
        actionKind: "submit",
        target: "form#create",
        elapsedMs: 120,
      },
    ],
  });

  assert.equal(fromSteps.length, 1);
  assert.equal(fromSteps[0].triggeredRequests[0].method, "POST");
  assert.equal(
    fromSteps[0].triggeredRequests[0].normalizedUrlPattern,
    "https://api.example.com/v1/items/:id",
  );
  assert.equal(fromSteps[0].triggeredRequests[0].isMutation, true);
  assert.equal(
    Object.prototype.hasOwnProperty.call(
      fromSteps[0].triggeredRequests[0].requestHeaders,
      "__proto__",
    ),
    false,
  );
  assert.equal({}.polluted, undefined);

  const wrappedTraces = normalizeTraceInput({ traces: fromSteps });
  assert.equal(wrappedTraces.length, 1);
  assert.equal(wrappedTraces[0].stepIndex, 0);

  const directArray = normalizeTraceInput(fromSteps);
  assert.equal(directArray.length, 1);

  assert.throws(
    () => normalizeTraceInput({ bad: true }),
    (err) => err?.error_code === "RECORD_INVALID_ARGUMENT",
  );
  assert.throws(
    () => normalizeTraceInput({ steps: [{ method: "GET", url: "" }] }),
    (err) => err?.error_code === "RECORD_INVALID_ARGUMENT",
  );
});

test("redactPlaybookSecrets closes all distilled gaps, counterexamples, and maintains idempotence", () => {
  const rawJwt =
    "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c2VyXzEyMyJ9.sig_abc12345";
  const rawGhp = "ghp_1234567890abcdefghij";
  const rawSk = "sk-proj-abcdef1234567890";
  const rawAkia = "AKIAIOSFODNN7EXAMPLE";
  const rawBasic = Buffer.from("alice:super_secret_pw").toString("base64");
  const knownSec = "my_known_secret!99";
  const doubleEncodedKnown = encodeURIComponent(encodeURIComponent(knownSec));

  const dirtyPlaybook = {
    schemaVersion: "1.0",
    id: "test-dirty",
    name: `Basic flow with ${rawGhp}`,
    origin: "https://app.example.com",
    createdAtMs: 1000,
    sourceEngine: "fast-http",
    inputParams: ["q"],
    credentialRefs: ["{{cred:broken_ref}}"],
    sourceTraceCount: 1,
    recordedBrowserElapsedMs: 100,
    steps: [
      {
        id: "step_1",
        stepIndex: 0,
        sourceActionKind: "submit",
        method: "POST",
        urlTemplate: `https://app.example.com/api/${rawSk}/submit?q=${doubleEncodedKnown}&sig=sigval_1&x-amz-signature=aws_sig_1&x-amz-credential=aws_cred_1&apikey=ak_1#access_token=${rawJwt}`,
        headersTemplate: {
          " CoOkIe ": "sid=leaked_cookie",
          "set-cookie": "sid=leaked_set_cookie",
          authorization: `Basic ${rawBasic}`,
          "x-custom-note": `Bearer raw_bearer_999 and ${rawAkia}`,
          "x-safe-desc": "Basic authentication header note",
          "x-auth-token": "{{input:user_token}}",
        },
        bodyTemplate: "password=hunter2&api_key=abc123&user={{input:q}}",
        expectedStatus: 200,
        usesCookieJar: true,
      },
      {
        id: "step_2",
        stepIndex: 1,
        sourceActionKind: "submit",
        method: "POST",
        urlTemplate: `https://app.example.com/api/pin?note={{cred:evil_unclosed`,
        headersTemplate: {
          "content-type": "application/json",
          "x-duplicate": rawGhp,
        },
        bodyTemplate: JSON.stringify({
          auth: { pin: 482910, cvv: 731 },
          note: Buffer.from(knownSec).toString("base64"),
          query: "query GetUser { user { name } }",
        }),
        expectedStatus: 200,
        usesCookieJar: true,
      },
    ],
  };

  const pass1 = redactPlaybookSecrets(dirtyPlaybook, {
    knownSecrets: [knownSec],
  });

  assert.doesNotThrow(() => assertZeroPlaintextPlaybook(pass1.playbook));

  const serialized1 = JSON.stringify(pass1.playbook);
  for (const secret of [
    rawJwt,
    rawGhp,
    rawSk,
    rawAkia,
    rawBasic,
    knownSec,
    doubleEncodedKnown,
    "leaked_cookie",
    "leaked_set_cookie",
    "raw_bearer_999",
    "hunter2",
    "abc123",
    "482910",
    "731",
    "sigval_1",
    "aws_sig_1",
    "aws_cred_1",
    "ak_1",
  ]) {
    assert.equal(
      serialized1.includes(secret),
      false,
      `secret survived in redacted playbook: ${secret}`,
    );
  }

  // Safe prose and GraphQL query must not be falsely scrubbed.
  assert.equal(
    pass1.playbook.steps[0].headersTemplate["x-safe-desc"],
    "Basic authentication header note",
  );
  assert.equal(pass1.playbook.steps[0].headersTemplate["cookie"], undefined);
  assert.equal(
    pass1.playbook.steps[0].headersTemplate["set-cookie"],
    undefined,
  );
  assert.ok(pass1.playbook.steps[1].bodyTemplate.includes("query GetUser"));
  assert.equal(
    pass1.playbook.steps[1].urlTemplate.includes("{{cred:evil"),
    false,
  );

  // Duplicate rawGhp in name and step_2 header must share one deterministic cred ref.
  const nameRefMatch = pass1.playbook.name.match(/\{\{cred:[^}]+\}\}/);
  assert.ok(nameRefMatch);
  assert.equal(
    pass1.playbook.steps[1].headersTemplate["x-duplicate"],
    nameRefMatch[0],
  );

  for (const ref of pass1.playbook.credentialRefs) {
    const parsed = parseCredentialRef(ref);
    assert.ok(parsed !== null, `invalid ref: ${ref}`);
    assert.equal(parsed.field.includes("."), false);
  }

  // Idempotence: second pass must be identical with zero new redactions.
  const pass2 = redactPlaybookSecrets(pass1.playbook, {
    knownSecrets: [knownSec],
  });
  assert.deepEqual(pass2.playbook, pass1.playbook);
  assert.equal(pass2.redactions.length, 0);
  assert.equal(pass2.extractedSecrets.size, 0);

  // URI style check: cred://service.field also satisfies assertZeroPlaintextPlaybook.
  const uriPass = redactPlaybookSecrets(dirtyPlaybook, {
    credStyle: "uri",
    knownSecrets: [knownSec],
  });
  assert.doesNotThrow(() => assertZeroPlaintextPlaybook(uriPass.playbook));
  assert.ok(uriPass.playbook.credentialRefs.length > 0);
  for (const ref of uriPass.playbook.credentialRefs) {
    assert.ok(ref.startsWith("cred://"), `expected cred:// ref, got ${ref}`);
    const parsed = parseCredentialRef(ref);
    assert.ok(parsed !== null);
    assert.equal(parsed.field.includes("."), false);
  }
});

test("compileRecordedPlaybook stores in CausalPlaybookStoreV2 + CredentialStore and replays end-to-end", async () => {
  const root = makeTempDir();
  try {
    const stateDir = join(root, "state");
    const credDir = join(root, "creds");

    const rawTraceInput = {
      steps: [
        {
          method: "GET",
          url: "https://shop.example.com/static/logo.png",
          status: 200,
        },
        {
          method: "POST",
          url: "https://shop.example.com/api/login?api_key=top_secret_key_1",
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            " CoOkIe ": "session=drop_me",
          },
          body: "username=alice&password=hunter2_password",
          status: 200,
          responseBody: JSON.stringify({ session_token: "dyn_sess_tok_777" }),
          actionKind: "submit",
          target: "form#login",
          elapsedMs: 150,
        },
        {
          method: "POST",
          url: "https://shop.example.com/api/orders",
          headers: {
            "content-type": "application/json",
            authorization: "Bearer dyn_sess_tok_777",
            "x-api-key": "static_order_key_2",
          },
          body: JSON.stringify({
            item: "notebook",
            pin: 948271,
          }),
          status: 201,
          responseBody: JSON.stringify({ order_id: "ord_555" }),
          actionKind: "fill",
          target: "[name=item]",
          value: "notebook",
          elapsedMs: 200,
        },
      ],
    };

    const res = await compileRecordedPlaybook({
      input: rawTraceInput,
      id: "shop-checkout",
      name: "Shop Checkout",
      stateDir,
      credDir,
      storeCreds: true,
    });

    assert.equal(res.ok, true);
    assert.equal(res.id, "shop-checkout");
    assert.equal(res.saved, true);
    assert.equal(res.version, 1);
    // Logo PNG noise must be filtered out; 2 API steps remain.
    assert.equal(res.stepCount, 2);
    assert.ok(res.credsStored >= 3);
    assert.ok(res.inputParams.includes("item"));

    // Verify zero secrets in compile result JSON.
    const resultJson = JSON.stringify(res);
    for (const secret of [
      "top_secret_key_1",
      "hunter2_password",
      "static_order_key_2",
      "948271",
      "drop_me",
      "dyn_sess_tok_777",
    ]) {
      assert.equal(resultJson.includes(secret), false);
    }

    // Verify CausalPlaybookStoreV2 persistence & permissions.
    const store = new CausalPlaybookStoreV2({
      baseDir: join(stateDir, "playbooks-api"),
    });
    const loaded = await store.get("shop-checkout");
    assert.ok(loaded);
    assert.equal(loaded.version, 1);
    const fileMode =
      lstatSync(join(stateDir, "playbooks-api", "shop-checkout.json")).mode &
      0o777;
    assert.equal(fileMode, 0o600);

    // Resolve stored credentials from CredentialStore into replay map.
    const replayCreds = {};
    for (const ref of loaded.playbook.credentialRefs) {
      const parsed = parseCredentialRef(ref);
      assert.ok(parsed);
      const val = await resolveCredential(parsed.service, parsed.field, {
        stateDir: credDir,
        keychain: "off",
      });
      assert.ok(val && val.length > 0, `missing stored cred for ${ref}`);
      replayCreds[`${parsed.service}.${parsed.field}`] = val;
    }

    const calls = [];
    const mockFetch = async (url, init) => {
      calls.push({ url: String(url), headers: init.headers, body: init.body });
      if (calls.length === 1) {
        return new Response(
          JSON.stringify({ session_token: "fresh_sess_999" }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        );
      }
      return new Response(JSON.stringify({ order_id: "ord_999" }), {
        status: 201,
        headers: { "content-type": "application/json" },
      });
    };

    const outcome = await executeDistilledPlaybook(
      loaded.playbook,
      { item: "mechanical_keyboard" },
      { credentials: replayCreds, fetchImpl: mockFetch },
    );

    assert.equal(outcome.ok, true);
    assert.equal(outcome.stepsExecuted, 2);
    assert.ok(calls[0].url.includes("api_key=top_secret_key_1"));
    assert.ok(calls[0].body.includes("hunter2_password"));
    assert.equal(calls[1].headers.authorization, "Bearer fresh_sess_999");
    assert.equal(calls[1].headers["x-api-key"], "static_order_key_2");
    assert.deepEqual(JSON.parse(calls[1].body), {
      item: "mechanical_keyboard",
      pin: "948271",
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("compileRecordedPlaybook enforces safe IDs, CAIRN_LINUX_STATE_DIR bridge, symlink rejection, and 8 MiB cap", async () => {
  const root = makeTempDir();
  try {
    await assert.rejects(
      () =>
        compileRecordedPlaybook({
          input: { steps: [{ method: "GET", url: "https://example.com/a" }] },
          id: "../escape",
          save: false,
        }),
      (err) => err?.error_code === "RECORD_INVALID_ARGUMENT",
    );

    await assert.rejects(
      () =>
        compileRecordedPlaybook({
          input: {
            steps: [{ method: "GET", url: "https://example.com/a.png" }],
          },
          save: false,
        }),
      (err) => err?.error_code === "RECORD_EMPTY_TRACE",
    );

    // Symlink trace file rejected via lstat.
    const realJson = join(root, "real.json");
    const linkJson = join(root, "link.json");
    writeFileSync(
      realJson,
      JSON.stringify({
        steps: [{ method: "GET", url: "https://example.com/api/ping" }],
      }),
    );
    symlinkSync(realJson, linkJson);
    await assert.rejects(
      () => compileRecordedPlaybook({ fromJson: linkJson, save: false }),
      (err) => err?.error_code === "RECORD_INVALID_ARGUMENT",
    );

    // Oversize > 8 MiB rejected before JSON.parse.
    const hugeJson = join(root, "huge.json");
    writeFileSync(hugeJson, " ".repeat(MAX_RECORD_TRACE_BYTES + 16));
    await assert.rejects(
      () => compileRecordedPlaybook({ fromJson: hugeJson, save: false }),
      (err) => err?.error_code === "RECORD_PAYLOAD_TOO_LARGE",
    );

    // CAIRN_LINUX_STATE_DIR bridging when stateDir omitted.
    const cairnState = join(root, "cairn-state");
    const compiled = await compileRecordedPlaybook({
      fromJson: realJson,
      id: "bridged-id",
      env: { ...process.env, CAIRN_LINUX_STATE_DIR: cairnState },
    });
    assert.equal(compiled.saved, true);
    const bridgedStore = new CausalPlaybookStoreV2({
      baseDir: join(cairnState, "playbooks-api"),
    });
    assert.ok(await bridgedStore.get("bridged-id"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("parseRecordArgs & runRecordCli support compile (file/stdin/dry-run), list, inspect, delete, and fail-closed errors", async () => {
  const root = makeTempDir();
  try {
    const stateDir = join(root, "cli-state");

    // Help
    const helpOut = createSink();
    const helpErr = createSink();
    assert.equal(
      await runRecordCli({ argv: [], stdout: helpOut, stderr: helpErr }),
      0,
    );
    assert.equal(helpOut.read(), RECORD_USAGE);

    // Bad argument with --json -> exit 2
    const badOut = createSink();
    const badErr = createSink();
    assert.equal(
      await runRecordCli({
        argv: ["compile", "--bogus", "--json"],
        stdout: badOut,
        stderr: badErr,
      }),
      2,
    );
    const badErrJson = JSON.parse(badErr.read());
    assert.equal(badErrJson.ok, false);
    assert.equal(badErrJson.error_code, "RECORD_INVALID_ARGUMENT");

    // Compile from stdin (`--from-json -`)
    const compileOut = createSink();
    const compileErr = createSink();
    const tracePayload = JSON.stringify({
      steps: [
        {
          method: "POST",
          url: "https://cli.example.com/api/auth?token=tok_cli_1",
          body: "password=cli_pw_1",
          status: 200,
        },
      ],
    });
    assert.equal(
      await runRecordCli({
        argv: [
          "compile",
          "--from-json",
          "-",
          "--id",
          "cli-pbk",
          "--state-dir",
          stateDir,
          "--json",
        ],
        stdout: compileOut,
        stderr: compileErr,
        stdin: Readable.from([tracePayload]),
      }),
      0,
    );
    const compileRes = JSON.parse(compileOut.read());
    assert.equal(compileRes.ok, true);
    assert.equal(compileRes.id, "cli-pbk");
    assert.equal(compileOut.read().includes("tok_cli_1"), false);
    assert.equal(compileOut.read().includes("cli_pw_1"), false);

    // List
    const listOut = createSink();
    assert.equal(
      await runRecordCli({
        argv: ["list", "--state-dir", stateDir, "--json"],
        stdout: listOut,
        stderr: createSink(),
      }),
      0,
    );
    const listRes = JSON.parse(listOut.read());
    assert.equal(listRes.count, 1);
    assert.equal(listRes.playbooks[0].id, "cli-pbk");

    // Inspect
    const inspectOut = createSink();
    assert.equal(
      await runRecordCli({
        argv: ["inspect", "--id", "cli-pbk", "--state-dir", stateDir, "--json"],
        stdout: inspectOut,
        stderr: createSink(),
      }),
      0,
    );
    const inspectRes = JSON.parse(inspectOut.read());
    assert.equal(inspectRes.record.id, "cli-pbk");

    // Delete
    const delOut = createSink();
    assert.equal(
      await runRecordCli({
        argv: ["delete", "--id", "cli-pbk", "--state-dir", stateDir, "--json"],
        stdout: delOut,
        stderr: createSink(),
      }),
      0,
    );
    assert.equal(JSON.parse(delOut.read()).deleted, true);

    // Inspect deleted -> exit 1 RECORD_NOT_FOUND
    const missErr = createSink();
    assert.equal(
      await runRecordCli({
        argv: ["inspect", "--id", "cli-pbk", "--state-dir", stateDir, "--json"],
        stdout: createSink(),
        stderr: missErr,
      }),
      1,
    );
    assert.equal(JSON.parse(missErr.read()).error_code, "RECORD_NOT_FOUND");

    // Path traversal id -> exit 2 RECORD_INVALID_ARGUMENT
    const travErr = createSink();
    assert.equal(
      await runRecordCli({
        argv: [
          "inspect",
          "--id",
          "../escape",
          "--state-dir",
          stateDir,
          "--json",
        ],
        stdout: createSink(),
        stderr: travErr,
      }),
      2,
    );
    assert.equal(
      JSON.parse(travErr.read()).error_code,
      "RECORD_INVALID_ARGUMENT",
    );

    // Oversize stdin -> exit 2 RECORD_PAYLOAD_TOO_LARGE
    const bigErr = createSink();
    assert.equal(
      await runRecordCli({
        argv: ["compile", "--from-json", "-", "--json"],
        stdout: createSink(),
        stderr: bigErr,
        stdinText: "x".repeat(MAX_RECORD_TRACE_BYTES + 1),
      }),
      2,
    );
    assert.equal(
      JSON.parse(bigErr.read()).error_code,
      "RECORD_PAYLOAD_TOO_LARGE",
    );

    const parsedDry = parseRecordArgs([
      "compile",
      "--from-json=trace.json",
      "--cred-style=uri",
      "--dry-run",
    ]);
    assert.equal(parsedDry.kind, "command");
    assert.equal(parsedDry.credStyle, "uri");
    assert.equal(parsedDry.dryRun, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("property-based: zero plaintext secret survival, valid refs, dedup, and idempotence across 40 seeded cases", async () => {
  const sensitiveQueryKeys = [
    "token",
    "access_token",
    "api_key",
    "apikey",
    "secret",
    "sig",
    "signature",
    "x-amz-signature",
    "x-amz-credential",
  ];
  const numericJsonKeys = ["pin", "cvv"];

  for (let seed = 1; seed <= 40; seed += 1) {
    const rng = makeMulberry32(seed * 9973);
    const credStyle = seed % 2 === 0 ? "template" : "uri";

    const jwtTok = `eyJ${randomAlphaNum(rng, 10)}.eyJ${randomAlphaNum(rng, 10)}.${randomAlphaNum(rng, 12)}`;
    const ghpTok = `ghp_${randomAlphaNum(rng, 16)}`;
    const skTok = `sk-${randomAlphaNum(rng, 16)}`;
    const akiaTok = `AKIA${randomAlphaNum(rng, 16).replace(/[^A-Z0-9]/g, "X")}`;
    const bearerTok = `br_${randomAlphaNum(rng, 14)}`;
    const basicRaw = Buffer.from(
      `u_${randomAlphaNum(rng, 5)}:p_${randomAlphaNum(rng, 8)}`,
    ).toString("base64");
    const knownSec = `ks_${randomAlphaNum(rng, 12)}`;
    const doubleEncKnown = encodeURIComponent(encodeURIComponent(knownSec));
    const b64Known = Buffer.from(knownSec).toString("base64");
    const numericVal = 100000 + Math.floor(rng() * 899999);
    const qKey = sensitiveQueryKeys[seed % sensitiveQueryKeys.length];
    const qVal = `qv_${randomAlphaNum(rng, 12)}`;
    const numKey = numericJsonKeys[seed % numericJsonKeys.length];
    const formSecret = `fsec_${randomAlphaNum(rng, 12)}`;

    const secrets = [
      jwtTok,
      ghpTok,
      skTok,
      akiaTok,
      bearerTok,
      basicRaw,
      knownSec,
      doubleEncKnown,
      b64Known,
      String(numericVal),
      qVal,
      formSecret,
    ];

    const traceInput = {
      steps: [
        {
          method: "POST",
          url: `https://prop-${seed}.example.com/v1/${skTok}/action?${qKey}=${qVal}&leak=${doubleEncKnown}`,
          headers: {
            " CoOkIe ": `sid=${randomAlphaNum(rng, 12)}`,
            authorization: `Basic ${basicRaw}`,
            "x-note": `Bearer ${bearerTok} ${akiaTok}`,
          },
          body: `password=${formSecret}&note=${b64Known}`,
          status: 200,
        },
        {
          method: "POST",
          url: `https://prop-${seed}.example.com/v1/confirm?bad={{cred:unclosed_${seed}`,
          headers: {
            "content-type": "application/json",
            "x-dup-ghp": ghpTok,
          },
          body: JSON.stringify({
            nested: { [numKey]: numericVal, jwt: jwtTok },
            dup: ghpTok,
          }),
          status: 200,
        },
      ],
    };

    const res = await compileRecordedPlaybook({
      input: traceInput,
      name: `Prop ${seed} ${ghpTok}`,
      credStyle,
      knownSecrets: [knownSec],
      save: false,
    });

    // 1. Fail-closed gate passes.
    assert.doesNotThrow(() => assertZeroPlaintextPlaybook(res.playbook));

    // 2. Zero plaintext secrets anywhere in serialized output.
    const outJson = JSON.stringify(res);
    for (const s of secrets) {
      assert.equal(
        outJson.includes(s),
        false,
        `seed ${seed} leaked secret ${s}`,
      );
    }
    assert.equal(outJson.includes("{{cred:unclosed"), false);

    // 3. All cred refs valid and compatible with CredentialStore (!field.includes(".")).
    assert.ok(res.credentialRefs.length > 0);
    for (const ref of res.credentialRefs) {
      const parsed = parseCredentialRef(ref);
      assert.ok(parsed !== null, `seed ${seed} invalid ref ${ref}`);
      assert.equal(parsed.field.includes("."), false);
      if (credStyle === "uri") {
        assert.ok(ref.startsWith("cred://"));
      } else {
        assert.ok(ref.startsWith("{{cred:"));
      }
    }

    // 4. Duplicate ghpTok across name, header, and JSON body shares one deterministic ref.
    const dupBody = JSON.parse(res.playbook.steps[1].bodyTemplate);
    assert.equal(
      res.playbook.steps[1].headersTemplate["x-dup-ghp"],
      dupBody.dup,
    );
    assert.ok(res.playbook.name.includes(dupBody.dup));

    // 5. Redaction idempotence.
    const rerun = redactPlaybookSecrets(res.playbook, {
      credStyle,
      knownSecrets: [knownSec],
    });
    assert.deepEqual(rerun.playbook, res.playbook);
    assert.equal(rerun.redactions.length, 0);
    assert.equal(rerun.extractedSecrets.size, 0);
  }
});
