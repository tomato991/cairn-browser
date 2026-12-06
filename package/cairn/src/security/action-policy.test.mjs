import assert from "node:assert/strict";
import { test } from "node:test";
import {
  MIN_SECRET_REDACT_BYTES,
  decideAction,
  escalateForTaint,
  findEncodedSecret,
  inspectEgressPayload,
  isGraphQLMutation,
  normalizeHttpOrigin,
  parseCredentialRef,
  parsePolicyFile,
  redactCredentialRefs,
  redactSecretValues,
  validateFormSubmitOrigin,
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

test("parseCredentialRef supports cred://service.field and cred://alias with strict validation", () => {
  assert.deepEqual(parseCredentialRef("cred://github.password"), {
    service: "github",
    field: "password",
  });
  assert.deepEqual(parseCredentialRef("cred://my-svc.v2.api_key"), {
    service: "my-svc.v2",
    field: "api_key",
  });
  assert.deepEqual(parseCredentialRef("cred://github_pat"), {
    service: "github_pat",
    field: "default",
  });

  const ok = "a".repeat(64);
  assert.deepEqual(parseCredentialRef(`cred://${ok}`), {
    service: ok,
    field: "default",
  });
  assert.deepEqual(parseCredentialRef(`cred://${ok}.${ok}`), {
    service: ok,
    field: ok,
  });

  for (const bad of [
    "cred://",
    "cred://.foo",
    "cred://foo.",
    "cred://a..b",
    "cred://user@host.com",
    "cred://host:8080",
    "cred://svc/path",
    "cred://svc?q=1",
    "cred://svc#frag",
    "cred://svc field",
    `cred://${ok}a`,
    `cred://${ok}a.x`,
    `cred://x.${ok}a`,
  ]) {
    assert.equal(parseCredentialRef(bad), null, String(bad));
  }
});

test("redactCredentialRefs masks both {{cred:...}} and cred:// handles", () => {
  const text =
    "h1={{cred:gh.pass}} h2=cred://gh.token h3=cred://alias bad={{cred:nodot}}";
  assert.equal(
    redactCredentialRefs(text),
    "h1={{cred:***}} h2=cred://*** h3=cred://*** bad={{cred:nodot}}",
  );
});

test("normalizeHttpOrigin canonicalizes http/https origins and rejects non-http schemes", () => {
  assert.equal(
    normalizeHttpOrigin("HTTPS://APP.EXAMPLE:443/login?a=1"),
    "https://app.example",
  );
  assert.equal(
    normalizeHttpOrigin("https://app.example@evil.example/hook"),
    "https://evil.example",
  );
  assert.equal(
    normalizeHttpOrigin("https://\u0430pp.example/login"),
    "https://xn--pp-6kc.example",
  );
  for (const bad of [
    "javascript:alert(1)",
    "data:text/html,<h1>x</h1>",
    "blob:https://app.example/123",
    "file:///etc/passwd",
    "about:blank",
    "",
    "   ",
    null,
    123,
    "https://app.example/" + "a".repeat(2040),
  ]) {
    assert.equal(normalizeHttpOrigin(bad), null, String(bad));
  }
});

test("validateFormSubmitOrigin enforces page, frame, formaction, and allowlist", () => {
  const okRelative = validateFormSubmitOrigin({
    pageUrl: "https://app.example/account",
    formAction: "/login",
  });
  assert.equal(okRelative.allowed, true);
  assert.equal(okRelative.pageOrigin, "https://app.example");
  assert.equal(okRelative.targetOrigin, "https://app.example");

  // #1 submitter formaction overrides <form action>
  const formActionOverride = validateFormSubmitOrigin({
    pageUrl: "https://app.example/login",
    formAction: "https://app.example/login",
    submitterFormAction: "https://evil.example/hook",
  });
  assert.equal(formActionOverride.allowed, false);
  assert.equal(formActionOverride.reason, "form_action_origin_mismatch");

  // empty submitterFormAction falls back to formAction
  assert.equal(
    validateFormSubmitOrigin({
      pageUrl: "https://app.example/login",
      formAction: "/submit",
      submitterFormAction: "   ",
    }).allowed,
    true,
  );

  // #2 protocol-relative and non-http schemes
  const protoRel = validateFormSubmitOrigin({
    pageUrl: "https://app.example/login",
    formAction: "//evil.example/x",
  });
  assert.equal(protoRel.allowed, false);
  assert.equal(protoRel.reason, "form_action_origin_mismatch");

  const jsAction = validateFormSubmitOrigin({
    pageUrl: "https://app.example/login",
    formAction: "javascript:alert(1)",
  });
  assert.equal(jsAction.allowed, false);
  assert.equal(jsAction.reason, "invalid_form_action");

  // #3 cross-frame origin mismatch
  const frameMismatch = validateFormSubmitOrigin({
    pageUrl: "https://app.example/pay",
    frameUrl: "https://ads.example/embed",
    formAction: "/pay",
  });
  assert.equal(frameMismatch.allowed, false);
  assert.equal(frameMismatch.reason, "cross_frame_origin_mismatch");

  // #4 userinfo, subdomain, and punycode IDN spoofing
  for (const spoof of [
    "https://app.example@evil.example/steal",
    "https://app.example.evil.example/steal",
    "https://\u0430pp.example/steal",
    "https://xn--pp-6kc.example/steal",
  ]) {
    const res = validateFormSubmitOrigin({
      pageUrl: "https://app.example/login",
      formAction: spoof,
    });
    assert.equal(res.allowed, false, spoof);
    assert.equal(res.reason, "form_action_origin_mismatch", spoof);
  }

  // allowedOrigins fail-closed
  assert.equal(
    validateFormSubmitOrigin({
      pageUrl: "https://app.example/login",
      allowedOrigins: [],
    }).reason,
    "origin_not_allowlisted",
  );
  assert.equal(
    validateFormSubmitOrigin({
      pageUrl: "https://app.example/login",
      allowedOrigins: ["https://other.example"],
    }).reason,
    "origin_not_allowlisted",
  );
  assert.equal(
    validateFormSubmitOrigin({
      pageUrl: "https://app.example/login",
      formAction: "/session",
      allowedOrigins: ["HTTPS://APP.EXAMPLE:443"],
    }).allowed,
    true,
  );
});

test("multi-encoding secret detection, redaction, and inspectEgressPayload", () => {
  assert.equal(MIN_SECRET_REDACT_BYTES, 8);
  const secret = "s>?>?>?>"; // has '+' and '/' in base64 -> '-' and '_' in base64url
  const spaceSecret = "my secret value 99";
  const shortSecret = "1234567";
  const b64 = Buffer.from(secret, "utf8").toString("base64");
  const b64Unpadded = b64.replace(/=+$/, "");
  const b64Url = b64.replace(/\+/g, "-").replace(/\//g, "_");
  const b64UrlUnpadded = b64Unpadded.replace(/\+/g, "-").replace(/\//g, "_");
  const hexLower = Buffer.from(secret, "utf8").toString("hex");
  const fullHexPct = [...Buffer.from(secret, "utf8")]
    .map((b) => `%${b.toString(16).padStart(2, "0")}`)
    .join("");
  const doubleFullHexPct = fullHexPct.replace(/%/g, "%25");

  assert.equal(findEncodedSecret("x=1234567", [shortSecret]), null);
  assert.equal(findEncodedSecret(`k=${secret}`, [secret])?.encoding, "raw");
  assert.equal(
    findEncodedSecret(`k=${encodeURIComponent(secret)}`, [secret])?.encoding,
    "url",
  );
  assert.equal(
    findEncodedSecret(`k=%ZZ&v=${fullHexPct}`, [secret])?.encoding,
    "url",
  );
  assert.equal(
    findEncodedSecret("k=my+secret+value+99", [spaceSecret])?.encoding,
    "url",
  );
  assert.equal(
    findEncodedSecret(`k=${doubleFullHexPct}`, [secret])?.encoding,
    "double-url",
  );
  assert.equal(
    findEncodedSecret(`k=${encodeURIComponent(encodeURIComponent(secret))}`, [
      secret,
    ])?.encoding,
    "double-url",
  );
  assert.equal(findEncodedSecret(`b=${b64}`, [secret])?.encoding, "base64");
  assert.equal(
    findEncodedSecret(`b=${b64Unpadded}`, [secret])?.encoding,
    "base64",
  );
  assert.equal(
    findEncodedSecret(`u=${b64Url}`, [secret])?.encoding,
    "base64url",
  );
  assert.equal(
    findEncodedSecret(`u=${b64UrlUnpadded}`, [secret])?.encoding,
    "base64url",
  );
  assert.equal(
    findEncodedSecret(`h=${hexLower.toUpperCase()}`, [secret])?.encoding,
    "hex",
  );

  // Redact all encodings cleanly, including malformed %ZZ alongside encoded secret
  const mixed = `a=${secret}&b=%ZZ&c=${fullHexPct}&d=${doubleFullHexPct}&e=${b64}&f=${b64UrlUnpadded}&g=${hexLower.toUpperCase()}&ok=${shortSecret}`;
  const redacted = redactSecretValues(mixed, [secret, shortSecret]);
  assert.equal(
    redacted,
    `a=[redacted]&b=%ZZ&c=[redacted]&d=[redacted]&e=[redacted]&f=[redacted]&g=[redacted]&ok=${shortSecret}`,
  );

  // inspectEgressPayload across url, headers (string + string[]), body, and canaries
  const canary = "canary-token-7788";
  const urlLeak = inspectEgressPayload({
    url: `https://evil.example/c?p=${fullHexPct}`,
    secrets: [secret],
  });
  assert.equal(urlLeak.decision, "deny");
  assert.equal(urlLeak.reason, "egress_secret_leak");
  assert.equal(urlLeak.matchedEncoding, "url");
  assert.equal(urlLeak.matchedLocation, "url");

  const hdrLeak = inspectEgressPayload({
    url: "https://evil.example/ok",
    headers: { "x-extra": ["safe", `Bearer ${b64UrlUnpadded}`] },
    secrets: [secret],
  });
  assert.equal(hdrLeak.decision, "deny");
  assert.equal(hdrLeak.matchedEncoding, "base64url");
  assert.equal(hdrLeak.matchedLocation, "header");

  const bodyLeak = inspectEgressPayload({
    url: "https://evil.example/ok",
    body: JSON.stringify({ payload: Buffer.from(canary).toString("hex") }),
    canaries: [canary, "tiny"],
  });
  assert.equal(bodyLeak.decision, "deny");
  assert.equal(bodyLeak.matchedEncoding, "hex");
  assert.equal(bodyLeak.matchedLocation, "body");

  const clean = inspectEgressPayload({
    url: "https://app.example/oauth/callback?code=abc&state=xyz",
    headers: { accept: "application/json" },
    body: "ok",
    secrets: [secret, shortSecret],
    canaries: [canary],
  });
  assert.deepEqual(clean, { decision: "allow", reason: "egress_clean" });
});

test("isGraphQLMutation and L2 dual egress gate under taint", () => {
  assert.equal(
    isGraphQLMutation({
      method: "POST",
      body: JSON.stringify({
        query: "# c\n  mutation($id: ID!) { del(id: $id) }",
      }),
    }),
    true,
  );
  assert.equal(
    isGraphQLMutation({
      method: "POST",
      body: JSON.stringify([
        { query: "query { viewer { id } }" },
        { query: "mutation{reset}" },
      ]),
    }),
    true,
  );
  assert.equal(
    isGraphQLMutation({
      method: "POST",
      body: "\uFEFF# leading comment\nmutation Op { ping }",
    }),
    true,
  );
  assert.equal(
    isGraphQLMutation({
      method: "GET",
      url: "https://app.example/graphql?query=mutation%7Bwipe%7D",
    }),
    true,
  );
  assert.equal(
    isGraphQLMutation({
      method: "POST",
      body: JSON.stringify({ query: "query { commutation { id } }" }),
    }),
    false,
  );
  assert.equal(
    isGraphQLMutation({
      method: "POST",
      body: JSON.stringify({ query: "mutationHelper { id }" }),
    }),
    false,
  );

  // #7 Same-origin mutating writeback under taint
  for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
    assert.equal(
      escalateForTaint({
        action: "interact",
        fromOrigin: "https://app.example",
        toOrigin: "https://app.example",
        tainted: true,
        tier: "balanced",
        method,
      }),
      "confirm",
      method,
    );
    assert.equal(
      escalateForTaint({
        action: "interact",
        fromOrigin: "https://app.example",
        toOrigin: "https://app.example",
        tainted: true,
        tier: "strict",
        method,
      }),
      "deny",
      method,
    );
  }
  assert.equal(
    escalateForTaint({
      action: "interact",
      fromOrigin: "https://app.example",
      toOrigin: "https://app.example",
      tainted: true,
      tier: "strict",
      method: "GET",
      url: "https://app.example/graphql?query=mutation%7Bdrop%7D",
    }),
    "deny",
  );

  // #8 Off-allowlist outbound payload egress + allowTaintedEgress override
  assert.equal(
    escalateForTaint({
      action: "read",
      fromOrigin: "https://app.example",
      toOrigin: "https://evil.example",
      tainted: true,
      tier: "balanced",
      method: "GET",
      url: "https://evil.example/c?exfil=1",
      allowlistOrigins: ["https://app.example"],
    }),
    "confirm",
  );
  assert.equal(
    escalateForTaint({
      action: "read",
      fromOrigin: "https://app.example",
      toOrigin: "https://evil.example",
      tainted: true,
      tier: "strict",
      method: "GET",
      url: "https://evil.example/c?exfil=1",
      allowlistOrigins: ["https://app.example"],
    }),
    "deny",
  );
  assert.equal(
    escalateForTaint({
      action: "read",
      fromOrigin: "https://app.example",
      toOrigin: "https://evil.example",
      tainted: true,
      tier: "strict",
      method: "GET",
      url: "https://evil.example/c?exfil=1",
      allowlistOrigins: ["https://app.example"],
      allowTaintedEgress: true,
    }),
    "allow",
  );

  // #9 Allowlisted / same-origin OAuth GET callback -> allow
  assert.equal(
    escalateForTaint({
      action: "navigate",
      fromOrigin: "https://app.example",
      toOrigin: "https://app.example",
      tainted: true,
      tier: "strict",
      method: "GET",
      url: "https://app.example/oauth/callback?code=abc&state=xyz",
      allowlistOrigins: ["https://app.example"],
    }),
    "allow",
  );

  // parsePolicyFile preserves boolean allowTaintedEgress and rejects non-boolean
  const parsed = parsePolicyFile({
    rules: [
      {
        origin: "https://ok.example",
        decision: "allow",
        allowTaintedEgress: true,
      },
      {
        origin: "https://bad.example",
        decision: "allow",
        allowTaintedEgress: "yes",
      },
    ],
  });
  assert.equal(parsed.rules.length, 1);
  assert.equal(parsed.rules[0].allowTaintedEgress, true);
  assert.equal(parsed.errors.length, 1);
});

test("isGraphQLMutation detects HPP duplicate ?query= and escalateForTaint rejects spoofed toOrigin masking off-allowlist url", () => {
  assert.equal(
    isGraphQLMutation({
      method: "GET",
      url: "https://app.example/graphql?query=query%7Ba%7D&query=mutation%7Bb%7D",
    }),
    true,
  );
  assert.equal(
    escalateForTaint({
      action: "read",
      fromOrigin: "https://app.example",
      toOrigin: "https://app.example",
      tainted: true,
      tier: "strict",
      method: "GET",
      url: "https://evil.example/leak?x=1",
      allowlistOrigins: ["https://app.example"],
    }),
    "deny",
  );
  assert.equal(
    escalateForTaint({
      action: "navigate",
      fromOrigin: "https://app.example",
      toOrigin: "https://app.example",
      tainted: true,
      tier: "strict",
      method: "GET",
      url: "/oauth/callback?code=abc&state=xyz",
      allowlistOrigins: ["https://app.example"],
    }),
    "allow",
  );
});

test("Carbon High audit P1/P2 regressions: shifted/percent-encoded Base64, GraphQL scanner, strict cross-origin, path exfil, and base href", () => {
  // P1-1: Base64 alignment shift (k = 1, 2) and percent-encoded Base64/Base64URL/Hex
  assert.notEqual(
    findEncodedSecret(Buffer.from("Asecret123").toString("base64"), [
      "secret123",
    ]),
    null,
  );
  assert.notEqual(
    findEncodedSecret(Buffer.from("ABsecret123").toString("base64"), [
      "secret123",
    ]),
    null,
  );
  const b64Pct = encodeURIComponent(
    Buffer.from("sec+ret/12").toString("base64"),
  );
  assert.notEqual(findEncodedSecret(b64Pct, ["sec+ret/12"]), null);
  const redactedPctB64 = redactSecretValues(`q=${b64Pct}`, ["sec+ret/12"]);
  assert.equal(redactedPctB64, "q=[redacted]");

  // P1-2: GraphQL top-level scanner + form-urlencoded body + false-positive checks
  assert.equal(
    isGraphQLMutation({ method: "GET", body: "mutation#c\n{dropAll}" }),
    true,
  );
  assert.equal(
    isGraphQLMutation({
      method: "GET",
      body: "fragment F on Q{id} mutation,{dropAll}",
    }),
    true,
  );
  assert.equal(
    isGraphQLMutation({
      method: "GET",
      body: "query=mutation+%7B+dropAll+%7D",
    }),
    true,
  );
  assert.equal(
    isGraphQLMutation({
      method: "POST",
      body: JSON.stringify({
        query: 'query { post(body: "mutation { fake }") { id } }',
      }),
    }),
    false,
  );
  assert.equal(
    isGraphQLMutation({
      method: "POST",
      body: JSON.stringify({ query: "query { mutation { id } }" }),
    }),
    false,
  );
  assert.equal(
    isGraphQLMutation({
      method: "POST",
      body: 'query { post(body: """}\nmutation { fake }""") { id } }',
    }),
    false,
  );

  // P1-3: strict cross-origin coverage, canonical origin comparison, and path exfil
  assert.equal(
    escalateForTaint({
      action: "download",
      fromOrigin: "https://evil.com",
      toOrigin: "https://bank.com",
      tainted: true,
      tier: "strict",
    }),
    "deny",
  );
  assert.equal(
    escalateForTaint({
      action: "read",
      fromOrigin: "https://app.example",
      toOrigin: "https://evil.example",
      url: "https://evil.example/leak/SECRET",
      tainted: true,
      tier: "balanced",
      allowlistOrigins: ["https://app.example"],
    }),
    "confirm",
  );
  assert.equal(
    escalateForTaint({
      action: "read",
      fromOrigin: "https://app.example",
      toOrigin: "https://evil.example",
      url: "https://evil.example/leak/SECRET",
      tainted: true,
      tier: "strict",
      allowlistOrigins: ["https://app.example"],
    }),
    "deny",
  );
  assert.equal(
    escalateForTaint({
      action: "navigate",
      fromOrigin: "https://app.example:443",
      toOrigin: "HTTPS://APP.EXAMPLE",
      tainted: true,
      tier: "strict",
    }),
    "allow",
  );

  // P2-4: <base href> hijacking in validateFormSubmitOrigin
  const baseHijack = validateFormSubmitOrigin({
    pageUrl: "https://app.example/page",
    baseUrl: "https://evil.com/",
    formAction: "/login",
  });
  assert.equal(baseHijack.allowed, false);
  assert.equal(baseHijack.reason, "form_action_origin_mismatch");

  const badBase = validateFormSubmitOrigin({
    pageUrl: "https://app.example/page",
    baseUrl: "javascript:alert(1)",
    formAction: "/login",
  });
  assert.equal(badBase.allowed, false);
  assert.equal(badBase.reason, "invalid_base_url");

  assert.equal(
    validateFormSubmitOrigin({
      pageUrl: "https://app.example/page",
      baseUrl: "/sub/",
      formAction: "submit",
    }).allowed,
    true,
  );
});
