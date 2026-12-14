import assert from "node:assert/strict";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  appendOAuthConsentAudit,
  evaluateOAuthConsentRequest,
  loadOAuthConsentPolicy,
  verifyLoopbackListenerUid,
} from "../../dist/src/security/oauth-consent-policy.js";

const uid = process.getuid();
const origin = "https://accounts.google.com";
const clientId = "fixture.apps.googleusercontent.com";
const account = "owner@example.test";
const redirectUri = "http://127.0.0.1:8085/callback";
const scope = "openid profile";
const policy = {
  enabled: true,
  rules: [
    {
      origin,
      clientId,
      allowedScopes: scope.split(" "),
      allowedAccounts: [account],
    },
  ],
};
const makeUrl = (patch = {}) =>
  origin +
  "/o/oauth2/v2/auth?" +
  new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    scope,
    ...patch,
  });
const signals = {
  password: false,
  mfa: false,
  otp: false,
  passkey: false,
  webauthn: false,
  captcha: false,
  unexpectedObstacle: false,
};
const request = {
  url: makeUrl(),
  account,
  tainted: false,
  dedicatedSpace: true,
  signals,
};
const probe = () => true;
const evaluate = (patch = {}, verifyLoopbackListenerUid = probe) =>
  evaluateOAuthConsentRequest(
    policy,
    { ...request, ...patch },
    { expectedUid: uid, verifyLoopbackListenerUid },
  );

function fixture(t) {
  const home = mkdtempSync(join(realpathSync(tmpdir()), "cairn-oauth-"));
  const dir = join(home, ".cairn");
  mkdirSync(dir, { mode: 0o700 });
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return { home, dir, path: join(dir, "oauth-auto-consent.json") };
}

test("disabled or unsafe policy files never load", (t) => {
  const { home, dir, path } = fixture(t);
  const load = (expectedUid = uid) =>
    loadOAuthConsentPolicy(path, { expectedUid, home });
  assert.equal(load().enabled, false);
  for (const value of [
    null,
    {},
    { ...policy, unknown: 1 },
    { ...policy, enabled: 1 },
    { ...policy, rules: [{ ...policy.rules[0], allowedScopes: ["*"] }] },
  ]) {
    writeFileSync(path, JSON.stringify(value), { mode: 0o600 });
    assert.equal(load().enabled, false);
  }
  writeFileSync(path, JSON.stringify(policy), { mode: 0o600 });
  assert.deepEqual(load(), policy);
  assert.equal(load(uid + 1).enabled, false);
  chmodSync(path, 0o644);
  assert.equal(load().enabled, false);
  chmodSync(path, 0o600);
  chmodSync(dir, 0o720);
  assert.equal(load().enabled, false);
  chmodSync(dir, 0o700);
  rmSync(path);
  const target = join(home, "policy");
  writeFileSync(target, JSON.stringify(policy), { mode: 0o600 });
  symlinkSync(target, path);
  assert.equal(load().enabled, false);
  rmSync(dir, { recursive: true });
  symlinkSync(home, dir);
  writeFileSync(join(home, "oauth-auto-consent.json"), JSON.stringify(policy), {
    mode: 0o600,
  });
  assert.equal(load().enabled, false);
});

test("exact scope/account, space and human-gate requirements", () => {
  assert.equal(evaluate().requiresHumanConsent, true);
  assert.equal(
    evaluate(
      { account: account.toUpperCase() },
      (port, expectedUid, host) =>
        port === 8085 && expectedUid === uid && host === "127.0.0.1",
    ).decision,
    "allow",
  );
  for (const host of ["[::1]", "localhost"]) {
    assert.equal(
      evaluate({
        url: makeUrl({ redirect_uri: "http://" + host + ":8085/callback" }),
      }).decision,
      "allow",
    );
  }
  assert.equal(evaluate({}, () => false).reason, "DENY_LISTENER");
  assert.equal(
    evaluate({}, () => {
      throw new Error("probe failed");
    }).reason,
    "DENY_LISTENER",
  );
  for (const key of [
    "password",
    "mfa",
    "otp",
    "passkey",
    "webauthn",
    "captcha",
    "unexpectedObstacle",
    "unknown",
  ]) {
    assert.equal(
      evaluate({ signals: { ...signals, [key]: true } }).reason,
      "HANDOFF_HUMAN_GATE",
    );
  }
  for (const absent of [undefined, {}, { password: false }]) {
    assert.equal(evaluate({ signals: absent }).reason, "HANDOFF_HUMAN_GATE");
  }
  for (const patch of [{ tainted: true }, { dedicatedSpace: false }])
    assert.equal(evaluate(patch).reason, "DENY_TAINTED_SPACE");
  for (const value of ["", "other@example.test"])
    assert.equal(evaluate({ account: value }).reason, "DENY_ACCOUNT");
  for (const value of ["", "*", scope + " admin"])
    assert.equal(
      evaluate({ url: makeUrl({ scope: value }) }).reason,
      "DENY_SCOPE",
    );
  assert.equal(
    evaluate({ url: makeUrl({ client_id: "alien" }) }).reason,
    "DENY_CLIENT",
  );
  assert.equal(
    evaluate({ url: request.url + "&client_id=" + clientId }).reason,
    "DENY_CLIENT",
  );
  assert.equal(
    evaluate({ url: request.url + "&scope=openid" }).reason,
    "DENY_SCOPE",
  );
});

test("512 seeded adversarial URL cases never reach the listener probe", () => {
  let seed = 0xc01da11;
  const next = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);
  const redirects = [
    "http://127.0.0.1.evil.com:p/callback",
    "http://127.0.0.1@evil.com:p/callback",
    "http://0x7f000001:p/callback",
    "http://127.1:p/callback",
    "http://0.0.0.0:p/callback",
    "https://127.0.0.1:p/callback",
    "http://localhost:000p/callback",
    "http://[::ffff:127.0.0.1]:p/callback",
    "http://evil.com:p/callback",
    "http://127.0.0.1:p/../callback",
    "http://localhost:p/callback?code=secret",
  ];
  const urls = [
    "javascript:",
    "view-source:",
    "blob:",
    "data:",
    "http://accounts.google.com",
    "https://accounts.google.com@evil.com",
    "https://accounts.google.com.evil.com",
    "https://%61ccounts.google.com",
  ];
  for (let i = 0; i < 512; i++) {
    const port = 1024 + (next() % 64512);
    const url =
      i % 3 === 0
        ? makeUrl({
            redirect_uri: redirects[next() % redirects.length]
              .replace(":p", ":" + port)
              .replace("000p", "000" + port),
          })
        : i % 3 === 1
          ? makeUrl().replace(origin, urls[next() % urls.length])
          : makeUrl().replace("/o/oauth2", "/x" + next() + "/../o/oauth2");
    let called = false;
    assert.equal(
      evaluate({ url }, () => {
        called = true;
        return true;
      }).decision,
      "deny",
      url,
    );
    assert.equal(called, false);
  }
});

test("actual loopback listener UID and address are required", async (t) => {
  const server = createServer();
  t.after(() => new Promise((done) => server.close(done)));
  await new Promise((done, fail) =>
    server.once("error", fail).listen(0, "127.0.0.1", done),
  );
  const port = server.address().port;
  assert.equal(verifyLoopbackListenerUid(port, uid, "127.0.0.1"), true);
  assert.equal(verifyLoopbackListenerUid(port, uid), true);
  assert.equal(verifyLoopbackListenerUid(port, uid + 1, "127.0.0.1"), false);
  assert.equal(verifyLoopbackListenerUid(port, uid, "[::1]"), false);
});
test("0600 JSONL audit appends, redacts secrets, and rejects links or unsafe modes", (t) => {
  const { dir } = fixture(t);
  const path = join(dir, "audit.jsonl");
  const record = {
    clientId,
    redirectUri: "http://127.0.0.1:8085/secret-token",
    account,
    scopes: ["openid"],
    decision: "allow",
    reason: "ALLOW_MATCH",
    secret: "do-not-log",
    cookie: "not-an-audit-field",
  };
  appendOAuthConsentAudit(path, record);
  appendOAuthConsentAudit(path, record);
  assert.equal(lstatSync(path).mode & 0o777, 0o600);
  const contents = readFileSync(path, "utf8");
  assert.doesNotMatch(
    contents,
    /secret-token|do-not-log|owner@example|openid|cookie/,
  );
  const entries = contents.trim().split("\n").map(JSON.parse);
  assert.equal(entries.length, 2);
  assert.match(entries[0].scopeDigest, /^[a-f0-9]{64}$/);
  assert.match(entries[0].accountHash, /^[a-f0-9]{64}$/);
  assert.equal(entries[0].redirectUri, "http://127.0.0.1:8085");
  const link = join(dir, "link");
  symlinkSync(path, link);
  assert.throws(() => appendOAuthConsentAudit(link, record), /UNSAFE_FILE/);
  chmodSync(path, 0o644);
  assert.throws(() => appendOAuthConsentAudit(path, record), /UNSAFE_FILE/);
  assert.throws(
    () =>
      appendOAuthConsentAudit(join(dir, "bad.jsonl"), {
        ...record,
        scopes: "not-array",
      }),
    /INVALID_AUDIT_RECORD/,
  );
});
test("non-443 origins, trailing dots, oversized policy, path mismatch, and IPv6 loopback", async (t) => {
  const { home, dir, path } = fixture(t);
  for (const badOrigin of [
    "https://accounts.google.com:8443",
    "https://accounts.google.com.",
  ]) {
    writeFileSync(
      path,
      JSON.stringify({
        enabled: true,
        rules: [
          {
            origin: badOrigin,
            clientId,
            allowedScopes: ["openid"],
            allowedAccounts: [account],
          },
        ],
      }),
      { mode: 0o600 },
    );
    assert.deepEqual(loadOAuthConsentPolicy(path, { expectedUid: uid, home }), {
      enabled: false,
      reason: "DENY_POLICY",
    });
  }
  const wrongPath = join(dir, "other.json");
  writeFileSync(
    wrongPath,
    JSON.stringify({
      enabled: true,
      rules: [
        {
          origin: "https://accounts.google.com",
          clientId,
          allowedScopes: ["openid"],
          allowedAccounts: [account],
        },
      ],
    }),
    { mode: 0o600 },
  );
  assert.deepEqual(
    loadOAuthConsentPolicy(wrongPath, { expectedUid: uid, home }),
    { enabled: false, reason: "DENY_POLICY" },
  );
  const huge = join(dir, "oauth-auto-consent.json");
  writeFileSync(huge, " ".repeat(70000), { mode: 0o600 });
  assert.deepEqual(loadOAuthConsentPolicy(huge, { expectedUid: uid, home }), {
    enabled: false,
    reason: "DENY_POLICY",
  });
  const v6 = createServer();
  t.after(() => new Promise((done) => v6.close(done)));
  await new Promise((done, fail) =>
    v6.once("error", fail).listen(0, "::1", done),
  );
  const v6Port = v6.address().port;
  assert.equal(verifyLoopbackListenerUid(v6Port, uid, "[::1]"), true);
  assert.equal(verifyLoopbackListenerUid(v6Port, uid, "localhost"), true);
  assert.equal(verifyLoopbackListenerUid(v6Port, uid, "127.0.0.1"), false);
});
