import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  AGENT_OVERLAY_TOKENS,
  sanitizeOverlayTimelineEntry,
} from "../../dist/lib/types.mjs";
import { ControlServer } from "../../dist/lib/control-server.mjs";
import {
  AgentOverlayStateMachine,
  AGENT_OVERLAY_TOKENS as HOST_TOKENS,
} from "../../../cairn/dist/src/linux/agent-overlay.js";

const testDir = dirname(fileURLToPath(import.meta.url));
const pkgRoot = dirname(dirname(testDir));

async function loadTabViewManager() {
  let esbuild;
  for (const p of [
    resolve(pkgRoot, "..", "cairn", "node_modules", "esbuild", "lib", "main.js"),
    resolve(pkgRoot, "node_modules", "esbuild", "lib", "main.js"),
  ]) {
    if (existsSync(p)) {
      esbuild = await import(pathToFileURL(p).href);
      break;
    }
  }
  esbuild ??= await import("esbuild");
  const dir = mkdtempSync(join(tmpdir(), "cairn-tv-bundle-"));
  const stubFile = join(dir, "electron-stub.mjs");
  writeFileSync(
    stubFile,
    "export const session = { fromPartition: () => ({}) }; export class WebContentsView {} export const clipboard = { writeText() {} }; export const Menu = { buildFromTemplate: () => ({ popup() {} }) };\n",
    "utf8",
  );
  const outFile = join(dir, "tab-views.mjs");
  await esbuild.build({
    entryPoints: [resolve(testDir, "tab-views.ts")],
    outfile: outFile,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    alias: { electron: stubFile },
    logLevel: "silent",
  });
  const mod = await import(pathToFileURL(outFile).href);
  rmSync(dir, { recursive: true, force: true });
  return mod;
}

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

  const badKind = sanitizeOverlayTimelineEntry({
    seq: -5,
    tsMs: Number.NaN,
    kind: "bogus",
    phase: "invalid",
    targetType: "bearer_secret_123",
    resultCode: "ok",
    durationMs: -3,
  });
  assert.equal(badKind.seq, 0);
  assert.equal(badKind.kind, "none");
  assert.equal(badKind.phase, "dispatch");
  assert.equal(badKind.targetType, "redacted");
  assert.equal(badKind.durationMs, 0);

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

test("TabViewManager validates overlay RPCs, blocks stale mutation, ensures idempotent controlTask, and wires ControlServer", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { createConnection } = await import("node:net");

  const { TabViewManager } = await loadTabViewManager();
  assert.equal(typeof TabViewManager, "function", "TabViewManager should be inspectable from dist/main.cjs");
  let emitCount = 0;
  const tm = new TabViewManager({
    windowManager: { getActiveWindowId: () => 1, getWindowIdForWebContents: () => 1 },
    persistence: { isBookmarked: () => false },
    downloads: {},
    getHomeUrl: () => "about:blank",
    getUserAgent: () => "Cairn",
    emitState: () => { emitCount += 1; },
    emitEvent: () => {},
  });

  // Invalid params do not create spaces or emit state
  const bad = tm.setAgentOverlay({
    spaceId: "ghost-space",
    epoch: 1,
    seq: 1,
    state: "handoff",
    authority: "agent",
  });
  assert.equal(bad.ok, false);
  assert.equal(bad.reason, "invalid_params");
  assert.equal(tm.getSpacesSummary().some((s) => s.spaceId === "ghost-space"), false);
  assert.equal(emitCount, 0);

  // Initial valid Borrowed Dock overlay
  const first = tm.setAgentOverlay({
    spaceId: "dock-1",
    epoch: 2,
    seq: 1,
    state: "acting",
    authority: "agent",
    ownership: "user",
    risk: "login",
    title: "Original Dock",
    pendingActionCount: 0,
    timelineEntry: {
      seq: 1,
      tsMs: 1000,
      kind: "navigate",
      phase: "success",
      targetType: "page",
      resultCode: "ok",
      durationMs: 42,
    },
  });
  assert.equal(first.ok, true);

  // Stale epoch and out-of-order seq must NOT mutate title or emitState
  const emitsBefore = emitCount;
  const stale = tm.setAgentOverlay({
    spaceId: "dock-1",
    epoch: 1,
    seq: 99,
    state: "planning",
    authority: "agent",
    title: "Hijacked Name",
  });
  assert.equal(stale.ok, false);
  assert.equal(stale.reason, "stale_epoch");
  const dup = tm.setAgentOverlay({
    spaceId: "dock-1",
    epoch: 2,
    seq: 1,
    state: "planning",
    authority: "agent",
    title: "Hijacked Dup",
  });
  assert.equal(dup.ok, false);
  assert.equal(dup.reason, "out_of_order_seq");
  assert.equal(tm.getSpacesSummary().find((s) => s.spaceId === "dock-1")?.name, "Original Dock");
  assert.equal(emitCount, emitsBefore);

  // Reject invalid controlTask command and stale epoch
  assert.equal(tm.controlTask({ spaceId: "dock-1", leaseEpoch: 2, requestId: "bad-1", command: "nuke" }).ok, false);
  assert.equal(tm.controlTask({ spaceId: "dock-1", leaseEpoch: 1, requestId: "bad-2", command: "pause" }).status, "rejected_stale_epoch");

  // Takeover clears risk, advances epoch, and retrying requestId is idempotent
  const took = tm.controlTask({ spaceId: "dock-1", leaseEpoch: 2, requestId: "req-takeover", command: "takeover" });
  assert.equal(took.ok, true);
  assert.equal(took.state.state, "waiting_user");
  assert.equal(took.state.authority, "user");
  assert.equal(took.state.risk, "none");
  assert.equal(took.state.epoch, 3);
  const retry = tm.controlTask({ spaceId: "dock-1", leaseEpoch: 2, requestId: "req-takeover", command: "takeover" });
  assert.equal(retry.ok, true);
  assert.equal(retry.state.epoch, 3);

  // Stop on Borrowed Dock releases claim and forbids closing user tabs
  const stopped = tm.controlTask({ spaceId: "dock-1", leaseEpoch: 3, requestId: "req-stop", command: "stop" });
  assert.equal(stopped.ok, true);
  assert.equal(stopped.releaseClaim, true);
  assert.equal(stopped.closeTargetsAllowed, false);
  assert.equal(stopped.state.state, "stopped");
  assert.equal(stopped.state.pendingActionCount, 0);

  // ControlServer routes setAgentOverlay and controlTask over Unix socket
  const dir = mkdtempSync(join(tmpdir(), "cairn-ov-rpc-"));
  const sockPath = join(dir, "ctrl.sock");
  const server = new ControlServer(sockPath, {
    ping: () => ({ ok: true, pid: process.pid, electronVersion: "0", chromeVersion: "0", protocolVersion: 1 }),
    getState: () => ({}),
    createTab: () => ({}),
    bindTarget: () => ({ ok: true }),
    closeTab: () => ({ closed: false, remainingTabs: 0 }),
    activateTab: () => ({ activated: false }),
    focusWindow: () => ({ focused: false }),
    newWindow: () => ({}),
    setTheme: () => ({ applied: true, elapsedMs: 0 }),
    setSpaceState: () => ({ ok: true }),
    setHandOff: () => ({ ok: true }),
    closeSpace: () => ({ closedTabs: 0 }),
    openOverlay: () => ({ ok: true }),
    setAgentOverlay: (p) => tm.setAgentOverlay(p),
    controlTask: (p) => tm.controlTask(p),
  });
  try {
    await server.start();
    const rpc = (id, method, params) =>
      new Promise((resolve, reject) => {
        const sock = createConnection(sockPath, () => {
          sock.write(`${JSON.stringify({ id, method, params })}\n`);
        });
        let buf = "";
        sock.on("data", (d) => {
          buf += d.toString("utf8");
          const nl = buf.indexOf("\n");
          if (nl !== -1) {
            sock.end();
            resolve(JSON.parse(buf.slice(0, nl)));
          }
        });
        sock.on("error", reject);
      });
    const res = await rpc(1, "setAgentOverlay", {
      spaceId: "dock-1",
      epoch: 5,
      seq: 1,
      state: "planning",
      authority: "agent",
    });
    assert.equal(res.ok, true);
    assert.equal(res.result.ok, true);
    assert.equal(res.result.state.state, "planning");
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
