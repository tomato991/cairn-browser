import test from "node:test";
import assert from "node:assert/strict";

import {
  SpaceActionHistory,
  diagnosePage,
} from "../../dist/src/agent-os/diagnose.js";

function createDiagnoseBridge(overrides = {}) {
  return {
    async url() {
      return overrides.url ?? "https://app.example.com/form";
    },
    async title() {
      return overrides.title ?? "App Form";
    },
    async evaluate(expr) {
      if (expr.includes("hasCaptchaElement")) {
        return (
          overrides.signals ?? {
            bodyText: "Normal page content",
            iframeSrcs: [],
            hasCaptchaElement: false,
            hasPasswordField: false,
            hasOtpInput: false,
            hasCardInput: false,
            validationErrors: [],
            invalidFieldNames: [],
          }
        );
      }
      if (expr.includes("cookie") && expr.includes("backdrop")) {
        return overrides.obstacles ?? [];
      }
      return [];
    },
    async goto() {},
    async snapshot() {
      return "";
    },
    async click() {
      return { ok: true };
    },
    async fill() {
      return { ok: true };
    },
    async network() {
      return { entries: overrides.networkEntries ?? [] };
    },
  };
}

test("SpaceActionHistory enforces ring buffer cap of 50 per space and supports clear", () => {
  const history = new SpaceActionHistory();
  for (let i = 0; i < 65; i += 1) {
    history.record("space-a", {
      ts: i,
      action: "click",
      target: `#b${i}`,
      url: "https://example.com",
      ok: true,
      durationMs: 10,
    });
  }
  history.record("space-b", {
    ts: 1,
    action: "goto",
    url: "https://other.com",
    ok: true,
    durationMs: 20,
  });

  const recA = history.recent("space-a");
  assert.equal(recA.length, 50);
  assert.equal(recA[0].ts, 15);
  assert.equal(recA[49].ts, 64);

  assert.equal(history.recent("space-b").length, 1);
  history.clear("space-a");
  assert.equal(history.recent("space-a").length, 0);
});

test("history keeps FIFO tails across wraps without shifting the head", () => {
  for (const capacity of [0, 3.8, 50]) {
    const history = new SpaceActionHistory(capacity);
    const cap = Math.max(1, Math.floor(capacity));
    const reference = [];
    const limits = [undefined, -1, 0, 1, 2.5, cap, Infinity, NaN];
    for (let ts = 0; ts < 2048; ts++) {
      const step = { ts, action: "click" };
      history.record("", step);
      reference.push({ ...step });
      step.ts = -1;
      const limit = limits[ts % limits.length];
      const tail = reference.slice(-cap);
      assert.deepEqual(
        history.recent("default", limit),
        limit >= 0 ? tail.slice(Math.max(0, tail.length - limit)) : tail,
      );
    }
    history.recent("").length = 0;
    assert.deepEqual(history.recent(""), reference.slice(-cap));
    history.clear("");
    history.record("", { ts: 1 });
    assert.deepEqual(history.recent(""), [{ ts: 1 }]);
  }
  assert.doesNotMatch(
    SpaceActionHistory.prototype.record.toString(),
    /\.(?:shift\s*\(|splice\s*\(\s*0\b)/,
  );
});

test("diagnosePage detects stuck loops from consecutive failures and repeated same-URL calls", async () => {
  const history = new SpaceActionHistory();
  const url = "https://app.example.com/form";
  history.record("sp1", {
    ts: 100,
    action: "click",
    target: "loc=css:#save",
    url,
    ok: false,
    error: "Timeout",
    durationMs: 500,
  });
  history.record("sp1", {
    ts: 200,
    action: "click",
    target: "loc=css:#save",
    url,
    ok: false,
    error: "Timeout",
    durationMs: 500,
  });

  const bridge = createDiagnoseBridge({ url });
  const res1 = await diagnosePage(bridge, { spaceKey: "sp1", history });
  assert.equal(res1.status, "stuck");
  assert.equal(res1.loopDetected, true);
  assert.match(res1.loopSummary || "", /2 consecutive failed/);
  assert.ok(res1.recommendedNextCalls.length >= 1);

  const history2 = new SpaceActionHistory();
  for (let i = 0; i < 3; i += 1) {
    history2.record("sp2", {
      ts: i,
      action: "click",
      target: "loc=css:#next",
      url,
      ok: true,
      durationMs: 50,
    });
  }
  const res2 = await diagnosePage(bridge, {
    spaceKey: "sp2",
    history: history2,
  });
  assert.equal(res2.status, "stuck");
  assert.equal(res2.loopDetected, true);
  assert.match(res2.loopSummary || "", /3 repeated/);
});

test("diagnosePage detects CAPTCHA and MFA human gates and recommends handoff without bypass", async () => {
  const captchaBridge = createDiagnoseBridge({
    signals: {
      bodyText: "Please verify you are human to access this page.",
      iframeSrcs: ["https://challenges.cloudflare.com/turnstile/v0/api.js"],
      hasCaptchaElement: true,
      hasPasswordField: false,
      hasOtpInput: false,
      hasCardInput: false,
      validationErrors: [],
      invalidFieldNames: [],
    },
  });

  const res = await diagnosePage(captchaBridge, { spaceKey: "work-1" });
  assert.equal(res.status, "human_gate");
  assert.equal(res.humanGate?.detected, true);
  assert.equal(res.humanGate?.kind, "captcha");
  assert.equal(res.humanGate?.recommendedAction, "handoff");
  assert.equal(res.recommendedNextCalls[0].tool, "task_space");
  assert.equal(res.recommendedNextCalls[0].arguments.action, "handoff");
  assert.equal(
    JSON.stringify(res.recommendedNextCalls).toLowerCase().includes("bypass"),
    false,
  );

  const mfaBridge = createDiagnoseBridge({
    signals: {
      bodyText:
        "Enter the 6-digit verification code from your authenticator app.",
      iframeSrcs: [],
      hasCaptchaElement: false,
      hasPasswordField: false,
      hasOtpInput: true,
      hasCardInput: false,
      validationErrors: [],
      invalidFieldNames: [],
    },
  });
  const mfaRes = await diagnosePage(mfaBridge, { spaceKey: "work-2" });
  assert.equal(mfaRes.status, "human_gate");
  assert.equal(mfaRes.humanGate?.kind, "mfa");
  assert.equal(mfaRes.humanGate?.recommendedAction, "handoff");
});

test("diagnosePage detects obstacles, form validation errors, and network 4xx/5xx errors", async () => {
  const blockedBridge = createDiagnoseBridge({
    obstacles: [
      {
        id: "cookie-1",
        kind: "cookie_banner",
        label: "Cookie Preferences",
        text: "We use cookies. Accept all.",
        dismissTarget: "loc=css:#accept",
        dismissLabel: "Accept",
        confidence: 0.9,
      },
    ],
  });
  const blockedRes = await diagnosePage(blockedBridge);
  assert.equal(blockedRes.status, "blocked");
  assert.equal(blockedRes.recommendedNextCalls[0].tool, "diagnose");
  assert.equal(
    blockedRes.recommendedNextCalls[0].arguments.action,
    "clear_obstacles",
  );

  const degradedBridge = createDiagnoseBridge({
    signals: {
      bodyText: "Please fix errors below",
      iframeSrcs: [],
      hasCaptchaElement: false,
      hasPasswordField: false,
      hasOtpInput: false,
      hasCardInput: false,
      validationErrors: ["email: Invalid email format"],
      invalidFieldNames: ["email"],
    },
    networkEntries: [
      {
        id: "req1",
        method: "POST",
        url: "https://app.example.com/api/submit",
        status: 502,
      },
    ],
  });
  const degRes = await diagnosePage(degradedBridge);
  assert.equal(degRes.status, "degraded");
  assert.equal(degRes.validationErrors.length, 1);
  assert.equal(degRes.networkErrors.length, 1);
  assert.ok(degRes.recommendedNextCalls.some((c) => c.tool === "fill_form"));

  const authBridge = createDiagnoseBridge({
    networkEntries: [
      {
        id: "req2",
        method: "GET",
        url: "https://app.example.com/api/me",
        status: 401,
      },
    ],
  });
  const authRes = await diagnosePage(authBridge);
  assert.equal(authRes.status, "blocked");
  assert.ok(
    authRes.recommendedNextCalls.some(
      (c) => c.tool === "task_space" && c.arguments.action === "handoff",
    ),
  );
});
