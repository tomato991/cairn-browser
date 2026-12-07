import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  ShellControlBridge,
  connectShellBridgeWithRetry,
  isQuarantinedShellTarget,
} from "../../dist/src/linux/shell-bridge.js";

test("isQuarantinedShellTarget quarantines cairn-ui:// and devtools:// case-insensitively", () => {
  assert.equal(isQuarantinedShellTarget("cairn-ui://shell/topbar.html"), true);
  assert.equal(
    isQuarantinedShellTarget("  CAIRN-UI://shell/overlay.html  "),
    true,
  );
  assert.equal(
    isQuarantinedShellTarget("devtools://devtools/bundled/inspector.html"),
    true,
  );
  assert.equal(isQuarantinedShellTarget("  DevTools://bundled/app  "), true);

  assert.equal(isQuarantinedShellTarget("https://example.com/"), false);
  assert.equal(isQuarantinedShellTarget("file:///opt/cairn/home.html"), false);
  assert.equal(isQuarantinedShellTarget("about:blank"), false);
  assert.equal(isQuarantinedShellTarget(""), false);
  assert.equal(isQuarantinedShellTarget(undefined), false);
});

test("ShellControlBridge handles NDJSON RPC roundtrips, push events, errors, timeouts, and disconnects", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cairn-shell-bridge-"));
  const sockPath = join(dir, "shell-ctl.sock");
  const received = [];
  let activeConn;
  let hangNext = false;

  const server = createServer((conn) => {
    activeConn = conn;
    conn.on("error", () => {});
    conn.setEncoding("utf8");
    let buf = "";
    conn.on("data", (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        received.push(msg);
        if (hangNext) {
          hangNext = false;
          continue;
        }
        if (msg.method === "openOverlay" && msg.params?.kind === "bad") {
          conn.write(
            JSON.stringify({
              id: msg.id,
              ok: false,
              error: { code: "E_INVALID", message: "invalid overlay" },
            }) + "\n",
          );
          continue;
        }
        if (msg.method === "ping") {
          conn.write(
            JSON.stringify({
              id: msg.id,
              ok: true,
              result: {
                ok: true,
                pid: 4242,
                electronVersion: "45.5.0",
                chromeVersion: "156.0.8078.109",
                protocolVersion: 1,
              },
            }) + "\n",
          );
          continue;
        }
        if (msg.method === "createTab") {
          conn.write(
            JSON.stringify({
              id: msg.id,
              ok: true,
              result: {
                tabId: "t-1",
                correlationId: "corr-1",
                windowId: 1,
                partition: "persist:cairn-default",
              },
            }) + "\n",
          );
          continue;
        }
        if (msg.method === "setTheme") {
          conn.write(
            JSON.stringify({
              id: msg.id,
              ok: true,
              result: { applied: true, elapsedMs: 3 },
            }) + "\n",
          );
          continue;
        }
        conn.write(
          JSON.stringify({ id: msg.id, ok: true, result: { ok: true } }) + "\n",
        );
      }
    });
  });

  await new Promise((resolve) => server.listen(sockPath, resolve));
  const bridge = new ShellControlBridge(sockPath, { requestTimeoutMs: 80 });

  try {
    assert.equal(bridge.isConnected(), false);
    await assert.rejects(bridge.ping(), /not connected/);

    await bridge.connect(2000);
    assert.equal(bridge.isConnected(), true);

    const pingRes = await bridge.ping();
    assert.equal(pingRes.protocolVersion, 1);
    assert.equal(pingRes.pid, 4242);

    const tab = await bridge.createTab({
      url: "https://example.com",
      spaceId: "1",
      spaceName: "Cairn",
      isolation: "shared",
      activate: true,
    });
    assert.equal(tab.tabId, "t-1");
    assert.equal(tab.correlationId, "corr-1");

    await bridge.bindTarget({ tabId: "t-1", targetId: "tgt-1" });
    await bridge.activateTab({ tabId: "t-1", targetId: "tgt-1" });
    await bridge.focusWindow({ windowId: 1, startupId: "sid-1" });
    await bridge.newWindow({ spaceId: "1", url: "https://example.org" });
    const themeRes = await bridge.setTheme({
      theme: "aurora",
      resolved: "aurora",
    });
    assert.equal(themeRes.applied, true);
    await bridge.setSpaceState({
      spaceId: "1",
      name: "Cairn",
      status: "acting",
    });
    await bridge.setHandOff({
      spaceId: "1",
      active: true,
      reason: "2fa",
      targetId: "tgt-1",
    });
    await bridge.closeTab({ tabId: "t-1" });
    await bridge.closeSpace({ spaceId: "1" });
    await bridge.getState();

    await assert.rejects(
      bridge.openOverlay({ kind: "bad" }),
      (err) => err.code === "E_INVALID" && /invalid overlay/.test(err.message),
    );

    // Push events across split chunks
    const events = [];
    const unsubscribe = bridge.onEvent((event, data) => {
      events.push({ event, data });
    });
    const payload =
      JSON.stringify({
        event: "themeChangedByUser",
        data: { theme: "amber", resolved: "amber" },
      }) +
      "\n" +
      JSON.stringify({
        event: "openInSystemChrome",
        data: { url: "https://example.com" },
      }) +
      "\n";
    activeConn.write(payload.slice(0, 20));
    activeConn.write(payload.slice(20));
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.deepEqual(events, [
      {
        event: "themeChangedByUser",
        data: { theme: "amber", resolved: "amber" },
      },
      {
        event: "openInSystemChrome",
        data: { url: "https://example.com" },
      },
    ]);
    unsubscribe();

    // Per-request timeout
    hangNext = true;
    await assert.rejects(bridge.ping(), /timed out/);

    // Disconnect rejects pending request cleanly
    hangNext = true;
    const pending = bridge.ping();
    setTimeout(() => activeConn.destroy(), 10);
    await assert.rejects(pending, /disconnected|closed/i);
    assert.equal(bridge.isConnected(), false);
  } finally {
    bridge.close();
    await new Promise((resolve) => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
});

test("connectShellBridgeWithRetry waits for delayed shell-ctl.sock bind", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cairn-shell-retry-"));
  const sockPath = join(dir, "shell-ctl.sock");
  const server = createServer((conn) => conn.end());
  setTimeout(() => {
    server.listen(sockPath);
  }, 120);

  let bridge;
  try {
    bridge = await connectShellBridgeWithRetry(sockPath, 2000);
    assert.equal(bridge.isConnected(), true);
  } finally {
    bridge?.close();
    await new Promise((resolve) => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
});
