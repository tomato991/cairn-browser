import assert from "node:assert/strict";
import { test } from "node:test";
import {
  decideAction,
  escalateForTaint,
  parseCredentialRef,
  parsePolicyFile,
  redactCredentialRefs,
} from "../../dist/src/security/action-policy.js";

const O = "https://example.com";

test("balanced defaults", () => {
  for (const a of ["read", "navigate", "interact"]) {
    assert.equal(
      decideAction({ origin: O, action: a, tier: "balanced" }).decision,
      "allow",
    );
  }
  for (const a of ["submit", "download", "upload"]) {
    assert.equal(
      decideAction({ origin: O, action: a, tier: "balanced" }).decision,
      "confirm",
    );
  }
  for (const a of ["payment", "credential"]) {
    assert.equal(
      decideAction({ origin: O, action: a, tier: "balanced" }).decision,
      "deny",
    );
  }
});

test("strict defaults are most conservative", () => {
  for (const a of ["read", "navigate", "interact"]) {
    assert.equal(
      decideAction({ origin: O, action: a, tier: "strict" }).decision,
      "allow",
    );
  }
  for (const a of ["submit", "download", "upload", "payment", "credential"]) {
    assert.equal(
      decideAction({ origin: O, action: a, tier: "strict" }).decision,
      "deny",
    );
  }
});

test("open allows everything", () => {
  for (const a of ["submit", "download", "upload", "payment", "credential"]) {
    assert.equal(
      decideAction({ origin: O, action: a, tier: "open", tainted: true })
        .decision,
      "allow",
    );
  }
});

test("first matching rule wins and beats defaults", () => {
  const rules = [
    { origin: O, action: "payment", decision: "confirm", reason: "ok pay" },
    { origin: O, action: "payment", decision: "allow" },
  ];
  const r = decideAction({
    origin: O,
    action: "payment",
    tier: "balanced",
    rules,
  });
  assert.deepEqual(r, { decision: "confirm", reason: "ok pay", ruleIndex: 0 });
});

test("rule with only action applies to any origin; origin mismatch skips", () => {
  const rules = [{ action: "download", decision: "deny" }];
  assert.equal(
    decideAction({ origin: O, action: "download", tier: "balanced", rules })
      .decision,
    "deny",
  );
  const rules2 = [
    { origin: "https://other.com", action: "download", decision: "deny" },
  ];
  const r = decideAction({
    origin: O,
    action: "download",
    tier: "balanced",
    rules: rules2,
  });
  assert.equal(r.decision, "confirm");
  assert.equal(r.ruleIndex, undefined);
});

test("action mismatch skips rule", () => {
  const rules = [{ origin: O, action: "read", decision: "deny" }];
  assert.equal(
    decideAction({ origin: O, action: "interact", tier: "balanced", rules })
      .decision,
    "allow",
  );
});

test("regex rules match via parsePolicyFile", () => {
  const { rules, errors } = parsePolicyFile(
    JSON.stringify({
      rules: [
        {
          origin: "regex:^https://[a-z]+\\.bank\\.com$",
          action: "interact",
          decision: "deny",
        },
      ],
    }),
  );
  assert.deepEqual(errors, []);
  assert.equal(
    decideAction({ origin: "https://www.bank.com", action: "interact", rules })
      .decision,
    "deny",
  );
  assert.equal(
    decideAction({
      origin: "https://bank.com.evil.io",
      action: "interact",
      rules,
    }).decision,
    "allow",
  );
});

test("invalid, unsafe and malformed rules are skipped with errors", () => {
  const { rules, errors } = parsePolicyFile({
    rules: [
      { origin: "regex:(", decision: "deny" },
      { origin: "regex:(a+)+$", decision: "deny" },
      { origin: "regex:" + "a".repeat(300), decision: "deny" },
      { action: "fly", decision: "deny" },
      { action: "read", decision: "maybe" },
      "nope",
      { origin: "https://ok.com", action: "read", decision: "allow" },
    ],
  });
  assert.equal(rules.length, 1);
  assert.equal(errors.length, 6);
  assert.equal(parsePolicyFile("{bad").errors[0], "invalid JSON");
  assert.equal(parsePolicyFile({}).rules.length, 0);
});

test("unsafe RegExp passed directly never matches", () => {
  const rules = [{ origin: /(a+)+$/, decision: "deny" }];
  assert.equal(
    decideAction({ origin: "a".repeat(40) + "!", action: "read", rules })
      .decision,
    "allow",
  );
});

test("long origin is truncated and does not hang", () => {
  const rules = [{ origin: /^https:\/\/x\.com/, decision: "deny" }];
  const origin = "https://x.com" + "a".repeat(1_000_000);
  assert.equal(
    decideAction({ origin, action: "read", rules }).decision,
    "deny",
  );
});

test("parseCredentialRef accepts valid refs", () => {
  assert.deepEqual(parseCredentialRef("{{cred:github.password}}"), {
    service: "github",
    field: "password",
  });
  assert.deepEqual(parseCredentialRef("{{cred:my-svc.v2.api_key}}"), {
    service: "my-svc.v2",
    field: "api_key",
  });
});

test("parseCredentialRef rejects invalid refs", () => {
  for (const v of [
    "{{cred:github}}",
    "{{cred:.field}}",
    "{{cred:svc.}}",
    "{{cred:a b.c}}",
    "{{cred:a.c}} ",
    " {{cred:a.c}}",
    "{{cred:a/b.c}}",
    "{{CRED:a.c}}",
    "{{cred:a.c}}}",
    "cred:a.c",
    "",
    null,
    42,
  ]) {
    assert.equal(parseCredentialRef(v), null, String(v));
  }
});

test("parseCredentialRef enforces 64-char limit", () => {
  const ok = "a".repeat(64);
  assert.deepEqual(parseCredentialRef(`{{cred:${ok}.${ok}}}`), {
    service: ok,
    field: ok,
  });
  assert.equal(parseCredentialRef(`{{cred:${ok}a.x}}`), null);
  assert.equal(parseCredentialRef(`{{cred:x.${ok}a}}`), null);
  assert.equal(parseCredentialRef(`{{cred:${"a".repeat(5000)}.x}}`), null);
});

test("redactCredentialRefs masks only valid refs", () => {
  const long = "a".repeat(70);
  const text = `u={{cred:gh.user}} p={{cred:gh.pass}} bad={{cred:nodot}} big={{cred:${long}.x}} plain {{x}}`;
  assert.equal(
    redactCredentialRefs(text),
    `u={{cred:***}} p={{cred:***}} bad={{cred:nodot}} big={{cred:${long}.x}} plain {{x}}`,
  );
});

test("escalateForTaint", () => {
  const base = {
    fromOrigin: "https://a.com",
    toOrigin: "https://b.com",
    tainted: true,
  };
  for (const a of ["navigate", "submit", "upload"]) {
    assert.equal(escalateForTaint({ ...base, action: a }), "confirm");
    assert.equal(
      escalateForTaint({ ...base, action: a, tainted: false }),
      "allow",
    );
    assert.equal(
      escalateForTaint({ ...base, action: a, toOrigin: base.fromOrigin }),
      "allow",
    );
  }
  assert.equal(escalateForTaint({ ...base, action: "read" }), "allow");
  assert.equal(escalateForTaint({ ...base, action: "download" }), "allow");
});

test("tainted raises default allow to confirm but not explicit rules", () => {
  assert.equal(
    decideAction({
      origin: O,
      action: "navigate",
      tier: "balanced",
      tainted: true,
    }).decision,
    "confirm",
  );
  assert.equal(
    decideAction({ origin: O, action: "read", tier: "balanced", tainted: true })
      .decision,
    "allow",
  );
  const rules = [{ origin: O, decision: "allow" }];
  assert.equal(
    decideAction({
      origin: O,
      action: "navigate",
      tier: "balanced",
      tainted: true,
      rules,
    }).decision,
    "allow",
  );
});

test("unknown action or tier fails closed", () => {
  assert.equal(
    decideAction({ origin: O, action: "teleport" }).decision,
    "deny",
  );
  assert.equal(
    decideAction({ origin: O, action: "read", tier: "yolo" }).decision,
    "deny",
  );
});
