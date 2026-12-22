import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { test } from "node:test";
import {
  ACTION_CAPTION_MAP,
  AGENT_OVERLAY_TOKENS,
  AgentOverlayStateMachine,
  CursorCoalescer,
  OVERLAY_PROTOCOL_VERSION,
  buildAgentOverlayFallbackScript,
  buildAgentOverlaySetHiddenScript,
  buildAgentOverlayTeardownScript,
  inferActionKind,
  mapFramePointToRootCss,
  redactTokenText,
  runWithCleanOverlayCapture,
} from "../../dist/src/linux/agent-overlay.js";

test("overlayProtocol v1 rejects 1000 out-of-order, duplicate, and stale-epoch hints", () => {
  const machine = new AgentOverlayStateMachine({ backend: "page_fallback" });
  const { granted, snapshot } = machine.grantLease(1, {
    title: "Test task",
    ownership: "user",
    state: "acting",
  });
  assert.equal(granted, true);
  assert.equal(snapshot.overlayProtocol, OVERLAY_PROTOCOL_VERSION);
  assert.equal(snapshot.controls.includes("pause"), true);

  const ok = machine.applyHint({
    spaceId: 1,
    leaseEpoch: snapshot.epoch,
    seq: 500,
    stateHint: "acting",
    action: {
      kind: "click",
      phase: "dispatch",
      point: { space: "root_viewport_css", x: 120, y: 240 },
    },
  });
  assert.equal(ok.accepted, true);
  assert.equal(ok.snapshot.caption, ACTION_CAPTION_MAP.click);

  let acceptedBad = 0;
  for (let i = 0; i < 1000; i++) {
    const res = machine.applyHint({
      spaceId: 1,
      leaseEpoch: i % 3 === 0 ? snapshot.epoch - 1 : snapshot.epoch,
      seq: i % 2 === 0 ? 500 : 499 - (i % 200),
      stateHint: "acting",
      action: {
        kind: "click",
        phase: "dispatch",
        point: { space: "root_viewport_css", x: 10, y: 20 },
      },
    });
    if (res.accepted) acceptedBad++;
  }
  assert.equal(acceptedBad, 0);
});

test("1000 forged, replayed, expired, or cross-space capability nonces are rejected", () => {
  let nowMs = 1_000_000;
  const machine = new AgentOverlayStateMachine({ now: () => nowMs });
  const lease = machine.grantLease(1, {
    ownership: "user",
    state: "acting",
  }).snapshot;
  const issued = machine.issueControlNonce(1, {
    command: "pause",
    ttlMs: 30_000,
  });

  // First valid use succeeds.
  const first = machine.controlTask({
    spaceId: 1,
    leaseEpoch: lease.epoch,
    requestId: "req-valid-1",
    command: "pause",
    capabilityNonce: issued.nonce,
  });
  assert.equal(first.ok, true);
  assert.equal(first.state.state, "paused");

  let acceptedBad = 0;
  for (let i = 0; i < 1000; i++) {
    const mode = i % 4;
    if (mode === 2) nowMs += 100;
    const targetSpace = mode === 3 ? 2 : 1;
    const nonce =
      mode === 0
        ? issued.nonce
        : mode === 1
          ? `forged_${String(i).padStart(25, "a")}`
          : issued.nonce;
    const res = machine.controlTask({
      spaceId: targetSpace,
      leaseEpoch: lease.epoch,
      requestId: `bad-${i}`,
      command: mode === 1 ? "stop" : "pause",
      capabilityNonce: nonce,
    });
    if (res.ok) acceptedBad++;
  }
  assert.equal(acceptedBad, 0);

  // Expired nonce check
  const expiring = machine.issueControlNonce(1, {
    command: "resume",
    ttlMs: 500,
  });
  nowMs += 600;
  const expiredRes = machine.controlTask({
    spaceId: 1,
    leaseEpoch: lease.epoch,
    requestId: "expired-1",
    command: "resume",
    capabilityNonce: expiring.nonce,
  });
  assert.equal(expiredRes.ok, false);
  assert.equal(expiredRes.status, "rejected_expired_nonce");
});

test("20 rounds Borrowed Dock stop/takeover preserve user tabs and block reconnect reclaim", () => {
  const machine = new AgentOverlayStateMachine();
  let closedUserTabs = 0;
  for (let round = 0; round < 20; round++) {
    const granted = machine.grantLease(1, {
      ownership: "user",
      state: "acting",
    });
    assert.equal(granted.granted, true);
    const takeOver = machine.controlTask(
      {
        spaceId: 1,
        leaseEpoch: granted.snapshot.epoch,
        requestId: `to-${round}`,
        command: "takeover",
      },
      { trustedDirect: true },
    );
    assert.equal(takeOver.ok, true);
    assert.equal(takeOver.revokeLease, true);
    assert.equal(machine.canDispatchAgentInput(1), false);

    // Reconnect must never steal user lease back.
    const reconnect = machine.grantLease(1, {
      ownership: "user",
      isReconnect: true,
    });
    assert.equal(reconnect.granted, false);

    const stopRes = machine.controlTask(
      {
        spaceId: 1,
        leaseEpoch: takeOver.state.epoch,
        requestId: `stop-${round}`,
        command: "stop",
      },
      { trustedDirect: true },
    );
    assert.equal(stopRes.ok, true);
    assert.equal(stopRes.releaseClaim, true);
    assert.equal(stopRes.closeTargetsAllowed, false);
    if (stopRes.closeTargetsAllowed) closedUserTabs++;
  }
  assert.equal(closedUserTabs, 0);

  // Stopping with pending actions reports `stopping` before `stopped`.
  const lease = machine.grantLease(2, {
    ownership: "agent",
    state: "acting",
  }).snapshot;
  machine.setPendingActionCount(2, 2);
  const stopping = machine.controlTask(
    {
      spaceId: 2,
      leaseEpoch: lease.epoch,
      requestId: "stop-inflight",
      command: "stop",
    },
    { trustedDirect: true },
  );
  assert.equal(stopping.state.state, "stopping");
  assert.equal(stopping.state.pendingActionCount, 2);
  const stopped = machine.setPendingActionCount(2, 0);
  assert.equal(stopped.state, "stopped");
});

test("100 nested iframe/zoom coordinate mappings stay within <= 2 DIP", () => {
  for (let i = 0; i < 100; i++) {
    const childZoom = [1, 1.25, 1.5, 2][i % 4];
    const rootZoom = [1, 1.25, 2][(i >> 2) % 3];
    const fx = (i * 7) % 300;
    const fy = (i * 5) % 200;
    const lx = (i * 11) % 400;
    const ly = (i * 13) % 300;
    const mapped = mapFramePointToRootCss({
      x: lx,
      y: ly,
      frameOffsetX: fx,
      frameOffsetY: fy,
      childZoom,
      rootZoom,
      viewportWidth: 1440,
      viewportHeight: 900,
    });
    const expectedX = Math.min(
      1440,
      Math.max(0, fx + (lx * childZoom) / rootZoom),
    );
    const expectedY = Math.min(
      900,
      Math.max(0, fy + (ly * childZoom) / rootZoom),
    );
    assert.ok(Math.abs(mapped.x - expectedX) <= 2);
    assert.ok(Math.abs(mapped.y - expectedY) <= 2);
  }
});

test("clean overlay capture fails closed with CAPTURE_OVERLAY_UNVERIFIED and restores on success", async () => {
  const order = [];
  const data = await runWithCleanOverlayCapture({
    overlayActive: true,
    hideAndVerify: async () => {
      order.push("hide");
      return { verified: true };
    },
    capture: async () => {
      order.push("capture");
      return "png-bytes";
    },
    restore: async () => {
      order.push("restore");
    },
  });
  assert.equal(data, "png-bytes");
  assert.deepEqual(order, ["hide", "capture", "restore"]);

  await assert.rejects(
    runWithCleanOverlayCapture({
      overlayActive: true,
      hideAndVerify: async () => ({ verified: false }),
      capture: async () => "polluted",
      restore: async () => {},
    }),
    { error_code: "CAPTURE_OVERLAY_UNVERIFIED" },
  );
});

test("fallback overlay script is display-only, redacts secrets, and coalesces cursor at <=30Hz", () => {
  assert.equal(inferActionKind("type password field"), "planning");
  assert.equal(inferActionKind("click submit button"), "click");
  assert.equal(redactTokenText("bearer_secret_123"), "redacted");
  assert.equal(AGENT_OVERLAY_TOKENS.capsule.heightDip, 54);
  assert.equal(AGENT_OVERLAY_TOKENS.orb.sizeDip, 34);

  const machine = new AgentOverlayStateMachine();
  const snap = machine.grantLease(1, {
    title: "Demo",
    state: "acting",
  }).snapshot;
  const script = buildAgentOverlayFallbackScript(snap);
  assert.ok(script.includes("attachShadow"));
  assert.ok(script.includes("PAGE_ONLY_FALLBACK"));
  assert.ok(script.includes("pointer-events:none"));
  assert.ok(script.includes("prefers-reduced-motion"));
  assert.equal(script.includes("<button"), false);
  assert.ok(
    buildAgentOverlaySetHiddenScript(true).includes("data-cairn-hidden"),
  );
  assert.ok(
    buildAgentOverlayTeardownScript().includes("__cairnAgentOverlayHost"),
  );

  const sent = [];
  let t = 0;
  const coalescer = new CursorCoalescer(
    (h) => sent.push(h),
    33,
    () => t,
  );
  for (let i = 1; i <= 10; i++) {
    t += 5;
    coalescer.push({ spaceId: 1, leaseEpoch: 2, seq: i });
  }
  coalescer.flush(1);
  assert.ok(
    sent.length <= 3,
    `expected coalesced <=3 sends, got ${sent.length}`,
  );
  assert.equal(sent.at(-1).seq, 10);
  coalescer.dispose();
});

test("10k action hints and 100 takeover transitions satisfy enqueue and control latency budgets", () => {
  const machine = new AgentOverlayStateMachine();
  let epoch = machine.grantLease(1, { state: "acting" }).snapshot.epoch;
  const enqueueMs = [];
  for (let i = 1; i <= 10_000; i++) {
    const t0 = performance.now();
    machine.applyHint({
      spaceId: 1,
      leaseEpoch: epoch,
      seq: i,
      stateHint: "acting",
      action: {
        kind: i % 2 === 0 ? "click" : "scroll",
        phase: "dispatch",
        point: { space: "root_viewport_css", x: i % 800, y: i % 600 },
      },
    });
    enqueueMs.push(performance.now() - t0);
  }
  enqueueMs.sort((a, b) => a - b);
  const p99Enqueue = enqueueMs[Math.floor(enqueueMs.length * 0.99)];
  assert.ok(p99Enqueue <= 0.1, `enqueue P99 too high: ${p99Enqueue}ms`);

  const controlMs = [];
  for (let i = 0; i < 100; i++) {
    const t0 = performance.now();
    const to = machine.controlTask(
      {
        spaceId: 1,
        leaseEpoch: epoch,
        requestId: `perf-to-${i}`,
        command: "takeover",
      },
      { trustedDirect: true },
    );
    epoch = to.state.epoch;
    const rs = machine.controlTask(
      {
        spaceId: 1,
        leaseEpoch: epoch,
        requestId: `perf-rs-${i}`,
        command: "resume",
      },
      { trustedDirect: true },
    );
    epoch = rs.state.epoch;
    controlMs.push(performance.now() - t0);
  }
  controlMs.sort((a, b) => a - b);
  const p95Control = controlMs[Math.floor(controlMs.length * 0.95)];
  assert.ok(p95Control <= 50, `control P95 too high: ${p95Control}ms`);
});
