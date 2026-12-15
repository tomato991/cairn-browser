import assert from "node:assert/strict";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { inspectOAuthConsentHandoff } from "../../dist/src/agent-os/oauth-auto-consent.js";
const origin = "https://accounts.google.com";
const account = "owner@example.test";
const clientId = "fixture.apps.googleusercontent.com";
const redirectUri = "http://127.0.0.1:8085/callback";
const choose = "/o/oauth2/auth/oauthchooseaccount";
const consent = "/signin/oauth/v2/consentsummary";
const url = (pathname, override = {}) =>
  origin +
  pathname +
  "?" +
  new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    scope: "openid",
    state: "fixture-state-not-for-audit",
    ...override,
  });
const node = (role, name, properties = []) => ({
  ignored: false,
  role: { value: role },
  name: { value: name },
  properties,
});
const button = (name) => node("button", name);
const summary = [node("StaticText", account), button("Allow")];
const methods = ["Page.getNavigationHistory", "Accessibility.getFullAXTree"];
function fixture(t) {
  const home = mkdtempSync(join(realpathSync(tmpdir()), "cairn-o2-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const directory = join(home, ".cairn");
  mkdirSync(directory, { mode: 0o700 });
  const path = join(directory, "oauth-consent-audit.jsonl");
  writeFileSync(
    join(directory, "oauth-auto-consent.json"),
    JSON.stringify({
      enabled: true,
      rules: [
        {
          origin,
          clientId,
          allowedAccounts: [account],
          allowedScopes: ["openid"],
        },
      ],
    }),
    { mode: 0o600 },
  );
  return {
    path,
    audits: () => readFileSync(path, "utf8").trim().split("\n").map(JSON.parse),
    async run(nodes, address, update = {}, next = address) {
      const seen = [];
      let readings = 0;
      const result = await inspectOAuthConsentHandoff(
        async (method) => {
          seen.push(method);
          if (method === methods[1]) return { nodes };
          const currentUrl = readings++ ? next : address;
          return {
            currentIndex: 1,
            entries: [
              { id: 1, url: "https://evil.example/" },
              { id: 2, url: currentUrl },
            ],
          };
        },
        {
          home,
          account,
          tainted: false,
          dedicatedSpace: true,
          dependencies: {
            verifyLoopbackListenerUid(port, uid, host) {
              return (
                port === 8085 &&
                uid === process.getuid() &&
                host === "127.0.0.1"
              );
            },
          },
          ...update,
        },
      );
      assert.ok(
        seen.every((method) => methods.includes(method)),
        "Read-only CDP whitelist",
      );
      assert.doesNotMatch(
        JSON.stringify(result),
        /owner@example\.test|fixture-state|https?:/,
      );
      return { ...result, seen };
    },
  };
}
test("each verified OAuth screen hands off and never drives input", async (t) => {
  const f = fixture(t);
  for (const [phase, pathname, nodes] of [
    ["account", choose, [button("Owner OWNER@EXAMPLE.TEST")]],
    ["consent", consent, summary],
  ]) {
    const result = await f.run(nodes, url(pathname));
    assert.deepEqual(result, {
      status: "handoff",
      reason: "HANDOFF_HUMAN_GATE",
      phase,
      seen: [methods[0], methods[1], methods[0]],
    });
  }
  assert.equal(lstatSync(f.path).mode & 0o777, 0o600);
  for (const record of f.audits()) {
    assert.equal(record.decision, "handoff");
    assert.equal(record.redirectUri, "http://127.0.0.1:8085");
    assert.match(record.accountHash, /^[a-f0-9]{64}$/);
    assert.match(record.scopeDigest, /^[a-f0-9]{64}$/);
    assert.doesNotMatch(JSON.stringify(record), /fixture-state/);
  }
});
test("unknown, multiple, disabled, and partial email controls never qualify", async (t) => {
  const f = fixture(t);
  for (const [pathname, nodes] of [
    [consent, [...summary, button("Continue")]],
    [consent, [button("Allow")]],
    [
      consent,
      [
        summary[0],
        node("button", "Allow", [{ name: "disabled", value: { value: true } }]),
      ],
    ],
    [choose, [button("not-" + account)]],
  ]) {
    assert.equal(
      (await f.run(nodes, url(pathname))).reason,
      "AMBIGUOUS_CONTROL",
    );
  }
  assert.equal(f.audits().length, 4);
});
test("fuzz human-gate signals, query policy violations, and navigation races", async (t) => {
  const f = fixture(t);
  const address = url(consent);
  const gates =
    "Password|2-Step verification|Verification code|Passkey|WebAuthn|CAPTCHA".split(
      "|",
    );
  const invalid = [
    [url(consent, { scope: "openid admin" }), "DENY_SCOPE"],
    [url(consent, { redirect_uri: "https://evil.example/" }), "DENY_REDIRECT"],
    [address.replace(origin, "https://evil.example"), "DENY_ORIGIN_PATH"],
    [url(consent, { client_id: "unknown" }), "DENY_CLIENT"],
  ];
  let seed = 0x7a11;
  for (let i = 0; i < 256; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    if (seed & 1) {
      const gate = gates[(seed >>> 9) % gates.length];
      const result = await f.run([...summary, node("textbox", gate)], address);
      assert.equal(result.reason, "HANDOFF_HUMAN_GATE");
    } else {
      const [invalidUrl, reason] = invalid[(seed >>> 8) % invalid.length];
      const result = await f.run(summary, invalidUrl);
      assert.equal(result.reason, reason);
    }
  }
  assert.equal(
    (await f.run([...summary, node("dialog", "Unexpected")], address)).reason,
    "HANDOFF_HUMAN_GATE",
  );
  assert.equal(
    (await f.run(summary, address, {}, "https://evil.example/")).reason,
    "UNVERIFIED_NAVIGATION_OR_AX",
  );
  assert.equal(
    (await f.run(summary, address, { account: "other@example.test" })).reason,
    "DENY_ACCOUNT",
  );
  for (const update of [{ tainted: true }, { dedicatedSpace: false }]) {
    assert.deepEqual(await f.run(summary, address, update), {
      status: "denied",
      reason: "DENY_TAINTED_SPACE",
      seen: [],
    });
  }
  assert.equal(f.audits().length, 261);
});
test("unsafe or unavailable audit denies even an otherwise eligible screen", async (t) => {
  const f = fixture(t);
  writeFileSync(f.path, "", { mode: 0o644 });
  const { status, reason } = await f.run(summary, url(consent));
  assert.deepEqual(
    { status, reason },
    { status: "denied", reason: "AUDIT_UNAVAILABLE" },
  );
});
