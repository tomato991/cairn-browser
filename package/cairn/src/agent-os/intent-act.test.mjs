import test from "node:test";
import assert from "node:assert/strict";

import {
  resolveIntentTarget,
  dismissObstacles,
  verifyPostConditions,
  smartFill,
  actWithIntent,
} from "../../dist/src/agent-os/intent-act.js";

function createMockBridge(overrides = {}) {
  const calls = [];
  let currentUrl = overrides.url ?? "https://example.com/login";
  const bridge = {
    calls,
    async url() {
      return currentUrl;
    },
    setUrl(u) {
      currentUrl = u;
    },
    async title() {
      return overrides.title ?? "Example";
    },
    async evaluate(expr) {
      calls.push({ op: "evaluate", expr });
      if (overrides.evaluate) return overrides.evaluate(expr);
      return [];
    },
    async goto(u) {
      calls.push({ op: "goto", url: u });
      currentUrl = u;
    },
    async snapshot(opts) {
      calls.push({ op: "snapshot", opts });
      if (overrides.snapshot) return overrides.snapshot(opts);
      return "";
    },
    async click(target, opts) {
      calls.push({ op: "click", target, opts });
      if (overrides.click) return overrides.click(target, opts);
      return { ok: true };
    },
    async fill(target, value, opts) {
      calls.push({ op: "fill", target, value, opts });
      if (overrides.fill) return overrides.fill(target, value, opts);
      return { ok: true };
    },
    async selectOption(target, value, opts) {
      calls.push({ op: "selectOption", target, value, opts });
      if (overrides.selectOption)
        return overrides.selectOption(target, value, opts);
      return { ok: true };
    },
    async press(target, key, opts) {
      calls.push({ op: "press", target, key, opts });
      return { ok: true };
    },
    async waitForSettle() {
      calls.push({ op: "waitForSettle" });
    },
    async network() {
      if (overrides.network) return overrides.network();
      return { entries: [] };
    },
  };
  return bridge;
}

test("resolveIntentTarget resolves unambiguous intent and rejects ambiguous ties", async () => {
  const elements = [
    {
      index: 0,
      tag: "button",
      role: "button",
      type: "submit",
      name: "Sign in",
      label: "",
      ariaLabel: "Sign in",
      placeholder: "",
      title: "",
      id: "btn-signin",
      attrName: "",
      dataTestId: "signin-btn",
      context: "Login Form",
      isPrimary: true,
      target: "loc=css:#btn-signin",
    },
    {
      index: 1,
      tag: "button",
      role: "button",
      type: "button",
      name: "Delete",
      label: "",
      ariaLabel: "",
      placeholder: "",
      title: "",
      id: "del-1",
      attrName: "",
      dataTestId: "",
      context: "Item Alpha",
      isPrimary: false,
      target: "loc=css:#del-1",
    },
    {
      index: 2,
      tag: "button",
      role: "button",
      type: "button",
      name: "Delete",
      label: "",
      ariaLabel: "",
      placeholder: "",
      title: "",
      id: "del-2",
      attrName: "",
      dataTestId: "",
      context: "Item Beta",
      isPrimary: false,
      target: "loc=css:#del-2",
    },
  ];

  const bridge = createMockBridge({
    evaluate: () => elements,
  });

  const unique = await resolveIntentTarget(bridge, "button:Sign in");
  assert.equal(unique.resolved, true);
  assert.equal(unique.ambiguous, false);
  assert.equal(unique.target, "loc=css:#btn-signin");
  assert.ok(unique.confidence >= 0.8);

  const ambiguous = await resolveIntentTarget(bridge, "button:Delete");
  assert.equal(ambiguous.resolved, false);
  assert.equal(ambiguous.ambiguous, true);
  assert.equal(ambiguous.target, undefined);
  assert.ok(ambiguous.candidates.length >= 2);
  assert.match(ambiguous.reason || "", /Ambiguous/i);

  const disambiguatedNear = await resolveIntentTarget(bridge, {
    intent: "Delete",
    role: "button",
    near: "Item Beta",
  });
  assert.equal(disambiguatedNear.resolved, true);
  assert.equal(disambiguatedNear.target, "loc=css:#del-2");

  const disambiguatedIndex = await resolveIntentTarget(bridge, {
    intent: "Delete",
    role: "button",
    index: 1,
  });
  assert.equal(disambiguatedIndex.resolved, true);
  assert.equal(disambiguatedIndex.target, "loc=css:#del-2");
});

test("resolveIntentTarget falls back to snapshot when evaluate throws", async () => {
  const bridge = createMockBridge({
    evaluate: () => {
      throw new Error("Eval denied by strict policy");
    },
    snapshot: () =>
      '- searchbox "Search docs" [ref=14]\n- button "Continue" [ref=19]',
  });

  const res = await resolveIntentTarget(bridge, "search box");
  assert.equal(res.resolved, true);
  assert.equal(res.target, "@14");
});

test("dismissObstacles dismisses safe overlays up to maxDismiss and refuses payment/CAPTCHA/delete dialogs", async () => {
  const obstacles = [
    {
      id: "cookie-banner",
      kind: "cookie_banner",
      label: "We use cookies to improve your experience",
      text: "We use cookies to improve your experience. Accept all cookies.",
      dismissTarget: "loc=css:#accept-cookies",
      dismissLabel: "Accept all",
      confidence: 0.95,
    },
    {
      id: "newsletter-modal",
      kind: "newsletter_modal",
      label: "Join our weekly newsletter",
      text: "Join our weekly newsletter for updates.",
      dismissTarget: "loc=css:#close-news",
      dismissLabel: "No thanks",
      confidence: 0.85,
    },
    {
      id: "payment-modal",
      kind: "promo_modal",
      label: "Complete your payment",
      text: "Enter your credit card and CVV to confirm purchase now.",
      dismissTarget: "loc=css:#close-pay",
      dismissLabel: "Close",
      confidence: 0.8,
    },
    {
      id: "captcha-modal",
      kind: "backdrop_overlay",
      label: "Security check",
      text: "Please verify you are human to continue (reCAPTCHA).",
      dismissTarget: "loc=css:#close-cap",
      dismissLabel: "Dismiss",
      confidence: 0.9,
    },
    {
      id: "extra-promo",
      kind: "promo_modal",
      label: "Spring sale 20% off",
      text: "Spring sale 20% off today only.",
      dismissTarget: "loc=css:#close-sale",
      dismissLabel: "Dismiss",
      confidence: 0.8,
    },
  ];

  const bridge = createMockBridge({
    evaluate: (expr) => {
      if (expr.includes("cookie") && expr.includes("backdrop")) {
        return obstacles;
      }
      return [];
    },
  });

  const res = await dismissObstacles(bridge, { maxDismiss: 2, settleMs: 0 });
  assert.equal(res.detected.length, 5);
  assert.deepEqual(res.dismissed, ["Accept all", "No thanks"]);
  assert.equal(res.skipped.length, 3);
  assert.match(res.skipped[0].reason, /Safety gate/i);
  assert.match(res.skipped[1].reason, /Safety gate/i);
  assert.match(res.skipped[2].reason, /maxDismiss/i);

  const clickTargets = bridge.calls
    .filter((c) => c.op === "click")
    .map((c) => c.target);
  assert.deepEqual(clickTargets, [
    "loc=css:#accept-cookies",
    "loc=css:#close-news",
  ]);
});

test("smartFill fuzzy-matches fields, handles select/checkbox, redacts credentials, and submits with policy action", async () => {
  let submitted = false;
  const formProbe = {
    fields: [
      {
        formId: "signup",
        submitTarget: "loc=css:#submit-btn",
        submitLabel: "Create account",
        name: "given_name",
        id: "fname",
        label: "First Name",
        ariaLabel: "",
        placeholder: "",
        autocomplete: "given-name",
        type: "text",
        tagName: "input",
        required: true,
        sensitive: false,
        target: "loc=css:#fname",
      },
      {
        formId: "signup",
        submitTarget: "loc=css:#submit-btn",
        name: "user_mail",
        id: "email",
        label: "E-mail",
        ariaLabel: "",
        placeholder: "you@company.com",
        autocomplete: "email",
        type: "email",
        tagName: "input",
        required: true,
        sensitive: false,
        target: "loc=css:#email",
      },
      {
        formId: "signup",
        submitTarget: "loc=css:#submit-btn",
        name: "pw",
        id: "pw",
        label: "Password",
        ariaLabel: "",
        placeholder: "",
        autocomplete: "new-password",
        type: "password",
        tagName: "input",
        required: true,
        sensitive: true,
        target: "loc=css:#pw",
      },
      {
        formId: "signup",
        submitTarget: "loc=css:#submit-btn",
        name: "country",
        id: "country",
        label: "Country",
        ariaLabel: "",
        placeholder: "",
        autocomplete: "country",
        type: "select",
        tagName: "select",
        required: false,
        options: ["US", "CA", "DE"],
        sensitive: false,
        target: "loc=css:#country",
      },
      {
        formId: "signup",
        submitTarget: "loc=css:#submit-btn",
        name: "tos",
        id: "tos",
        label: "I agree to terms",
        ariaLabel: "",
        placeholder: "",
        autocomplete: "",
        type: "checkbox",
        tagName: "input",
        required: true,
        checked: false,
        sensitive: false,
        target: "loc=css:#tos",
      },
    ],
    validationErrors: [],
  };

  const bridge = createMockBridge({
    evaluate: (expr) => {
      if (expr.includes("validationMessage") && expr.includes("controls")) {
        return formProbe;
      }
      if (expr.includes("validationMessage")) {
        return [];
      }
      if (expr.includes("document.body ? (document.body.innerText")) {
        return submitted ? "Welcome aboard" : "";
      }
      return [];
    },
    click: (target, opts) => {
      if (target === "loc=css:#submit-btn" && opts?.action === "submit") {
        submitted = true;
        bridge.setUrl("https://example.com/welcome");
      }
      return { ok: true };
    },
  });

  const res = await smartFill(bridge, {
    autoDismiss: false,
    data: {
      firstName: "Ada",
      email: "ada@example.com",
      password: "{{cred:example.password}}",
      country: "CA",
      agree: true,
    },
    submit: true,
    verify: { urlIncludes: "/welcome", textAppears: "Welcome aboard" },
  });

  assert.equal(res.ok, true);
  assert.equal(res.submitted, true);
  assert.deepEqual(res.unmatchedKeys, []);
  assert.equal(res.verify?.passed, true);

  const pwResult = res.filled.find((f) => f.key === "password");
  assert.equal(pwResult?.redacted, true);
  assert.equal(
    JSON.stringify(res).includes("{{cred:example.password}}"),
    false,
  );

  const submitClick = bridge.calls.find(
    (c) => c.op === "click" && c.target === "loc=css:#submit-btn",
  );
  assert.deepEqual(submitClick?.opts, { action: "submit" });

  const selectCall = bridge.calls.find((c) => c.op === "selectOption");
  assert.equal(selectCall?.value, "CA");
});

test("smartFill reports validationErrors and fails ok when form invalid", async () => {
  const bridge = createMockBridge({
    evaluate: (expr) => {
      if (expr.includes("validationMessage") && expr.includes("controls")) {
        return {
          fields: [
            {
              formId: "f1",
              submitTarget: "loc=css:#go",
              name: "email",
              id: "email",
              label: "Email",
              ariaLabel: "",
              placeholder: "",
              autocomplete: "email",
              type: "email",
              tagName: "input",
              required: true,
              sensitive: false,
              target: "loc=css:#email",
            },
          ],
          validationErrors: [],
        };
      }
      if (expr.includes("validationMessage")) {
        return ["email: Please enter a valid email address"];
      }
      return [];
    },
  });

  const res = await smartFill(bridge, {
    autoDismiss: false,
    data: { email: "bad-email" },
    submit: true,
  });
  assert.equal(res.ok, false);
  assert.deepEqual(res.validationErrors, [
    "email: Please enter a valid email address",
  ]);
});

test("actWithIntent refuses ambiguous click, retries once when obscured by obstacle, and verifies post-conditions", async () => {
  let obstacleCleared = false;
  let domText = "Please click Submit";
  let elementGoneState = false;

  const elements = [
    {
      index: 0,
      tag: "button",
      role: "button",
      type: "submit",
      name: "Submit Order",
      label: "",
      ariaLabel: "",
      placeholder: "",
      title: "",
      id: "submit-order",
      attrName: "",
      dataTestId: "",
      context: "Main",
      isPrimary: true,
      target: "loc=css:#submit-order",
    },
  ];

  const bridge = createMockBridge({
    evaluate: (expr) => {
      if (expr.includes("cookie") && expr.includes("backdrop")) {
        return obstacleCleared
          ? []
          : [
              {
                id: "cookie-1",
                kind: "cookie_banner",
                label: "Cookie Notice",
                text: "Accept cookies",
                dismissTarget: "loc=css:#accept-cookie",
                dismissLabel: "Accept",
                confidence: 0.9,
              },
            ];
      }
      if (expr.includes("querySelectorAll") && expr.includes("menuitem")) {
        return elements;
      }
      if (expr.includes("document.querySelector")) {
        return elementGoneState;
      }
      if (expr.includes("document.body ?")) {
        return domText;
      }
      return [];
    },
    click: (target) => {
      if (target === "loc=css:#accept-cookie") {
        obstacleCleared = true;
        return { ok: true };
      }
      if (target === "loc=css:#submit-order" && !obstacleCleared) {
        const err = new Error(
          "Element cannot receive input; obscured by overlay",
        );
        err.details = { blockedBy: { role: "dialog", name: "Cookie Notice" } };
        throw err;
      }
      if (target === "loc=css:#submit-order" && obstacleCleared) {
        bridge.setUrl("https://example.com/done");
        domText = "Order confirmed";
        elementGoneState = true;
        return { ok: true };
      }
      return { ok: true };
    },
    network: async () => ({
      entries: [
        {
          id: "1",
          method: "POST",
          url: "https://example.com/api/orders",
          status: 201,
        },
      ],
    }),
  });

  const res = await actWithIntent(bridge, {
    kind: "click",
    intent: "button:Submit Order",
    verify: {
      urlChanged: true,
      urlIncludes: "/done",
      textAppears: "Order confirmed",
      textGone: "Please click Submit",
      elementGone: "loc=css:#spinner",
      networkMatches: "/api/orders",
    },
  });

  assert.equal(res.ok, true);
  assert.deepEqual(res.dismissedObstacles, ["Accept"]);
  assert.equal(res.verify?.passed, true);
  assert.equal(res.verify?.checks.length, 6);
});

test("verifyPostConditions supports domChanged and polling timeout", async () => {
  let count = 0;
  const bridge = createMockBridge({
    evaluate: () => {
      count += 1;
      return count >= 2 ? "Updated DOM|20" : "Initial DOM|10";
    },
  });

  const res = await verifyPostConditions(
    bridge,
    { domChanged: true, timeoutMs: 250 },
    { url: "https://example.com/login", snapshotHash: "Initial DOM|10" },
  );
  assert.equal(res.passed, true);
});
