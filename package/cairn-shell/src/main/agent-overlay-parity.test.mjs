import assert from "node:assert/strict";
import test from "node:test";
import {
  AGENT_OVERLAY_TOKENS,
  sanitizeOverlayTimelineEntry,
} from "../../dist/lib/types.mjs";
import {
  AgentOverlayStateMachine,
  AGENT_OVERLAY_TOKENS as HOST_TOKENS,
} from "../../../cairn/dist/src/linux/agent-overlay.js";

test("cairn-shell overlayProtocol v1 tokens, redaction, and state sequence stay aligned with host", () => {
  assert.equal(AGENT_OVERLAY_TOKENS.capsuleHeightDip, HOST_TOKENS.capsule.heightDip);
  assert.equal(AGENT_OVERLAY_TOKENS.capsuleMaxWidthDip, HOST_TOKENS.capsule.maxWidthDip);
  assert.equal(AGENT_OVERLAY_TOKENS.capsuleRadiusDip, HOST_TOKENS.capsule.radiusDip);
  assert.equal(AGENT_OVERLAY_TOKENS.orbSizeDip, HOST_TOKENS.orb.sizeDip);
  assert.equal(AGENT_OVERLAY_TOKENS.maxTimelineEntries, HOST_TOKENS.orb.maxTimelineEntries);

  const redacted = sanitizeOverlayTimelineEntry({
    seq: 1,
    tsMs: 1000,
    kind: "type",
    phase: "success",
    targetType: "password_input",
    resultCode: "api_token_ok",
    durationMs: 12.6,
  });
  assert.equal(redacted.targetType, "redacted");
  assert.equal(redacted.resultCode, "redacted");
  assert.equal(redacted.durationMs, 13);

  const machine = new AgentOverlayStateMachine({ backend: "electron_shell" });
  const seq = [];
  machine.onChange((s) => seq.push(s.state));
  const ep1 = machine.grantLease(1, { ownership: "user", title: "Dock" }).snapshot.epoch;
  machine.applyHint({
    spaceId: 1,
    leaseEpoch: ep1,
    seq: 1,
    stateHint: "acting",
    action: { kind: "navigate", phase: "dispatch" },
  });
  machine.controlTask(
    { spaceId: 1, leaseEpoch: ep1, requestId: "p1", command: "pause" },
    { trustedDirect: true },
  );
  const ep2 = machine.controlTask(
    { spaceId: 1, leaseEpoch: ep1, requestId: "r1", command: "resume" },
    { trustedDirect: true },
  ).state.epoch;
  const ep3 = machine.controlTask(
    { spaceId: 1, leaseEpoch: ep2, requestId: "t1", command: "takeover" },
    { trustedDirect: true },
  ).state.epoch;
  const stopped = machine.controlTask(
    { spaceId: 1, leaseEpoch: ep3, requestId: "s1", command: "stop" },
    { trustedDirect: true },
  );
  assert.equal(stopped.releaseClaim, true);
  assert.equal(stopped.closeTargetsAllowed, false);
  assert.deepEqual(seq, [
    "planning",
    "acting",
    "paused",
    "planning",
    "waiting_user",
    "stopped",
  ]);
});
