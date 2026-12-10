import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { EventEmitter } from "node:events";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { HOST_VERSION } from "../../dist/src/linux/host-version.js";
import { LinuxHost } from "../../dist/src/linux/host.js";
import {
  MAX_LINE_BYTES,
  ShellControlBridge,
  connectShellBridgeWithRetry,
  isQuarantinedShellTarget,
} from "../../dist/src/linux/shell-bridge.js";

const execFileAsync = promisify(execFile);
const pkgRoot = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const fastOpenBin = join(pkgRoot, "dist", "out", "bin", "cairn-fast-open");

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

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

test("ShellControlBridge 100-seed property test: random NDJSON splits, mid-4-byte UTF-8 emojis, batched lines, and >4MiB rejection", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cairn-shell-prop-"));
  const sockPath = join(dir, "shell-ctl.sock");
  let activeConn;
  let resolveConn;
  const connReady = new Promise((r) => (resolveConn = r));
  const server = createServer((conn) => {
    activeConn = conn;
    conn.on("error", () => {});
    resolveConn();
  });
  await new Promise((resolve) => server.listen(sockPath, resolve));
  const bridge = new ShellControlBridge(sockPath, { requestTimeoutMs: 5000 });

  try {
    await bridge.connect(2000);
    await connReady;
    const gotEvents = [];
    bridge.onEvent((event, data) => gotEvents.push({ event, data }));

    const emojis = ["🚀", "🧪", "🎉", "🦊", "中文"];
    for (let seed = 1; seed <= 100; seed++) {
      const rand = mulberry32(seed);
      const count = 3 + Math.floor(rand() * 5);
      const expectedEvents = [];
      const expectedTags = [];
      const lines = [];
      const reqPromises = [];

      for (let i = 0; i < count; i++) {
        const icon = emojis[(seed + i) % emojis.length];
        if (rand() < 0.45) {
          const ev = {
            event: "tabUpdated",
            data: { seed, i, label: `${icon}-ev-${seed}-${i}` },
          };
          expectedEvents.push(ev);
          lines.push(JSON.stringify(ev));
        } else {
          const tag = `${icon}-res-${seed}-${i}`;
          expectedTags.push(tag);
          const p = bridge.ping();
          reqPromises.push(p);
          lines.push(JSON.stringify({ tag }));
        }
      }

      // Re-index RPC replies to match actual outgoing request IDs deterministically
      // by querying a single ping per seed batch or reading the incoming lines.
      const rpcCount = expectedTags.length;
      const incomingIds = [];
      if (rpcCount > 0) {
        await new Promise((resolve) => {
          let buf = "";
          const onData = (chunk) => {
            buf += chunk.toString("utf8");
            let idx;
            while ((idx = buf.indexOf("\n")) >= 0) {
              const line = buf.slice(0, idx).trim();
              buf = buf.slice(idx + 1);
              if (!line) continue;
              incomingIds.push(JSON.parse(line).id);
              if (incomingIds.length === rpcCount) {
                activeConn.off("data", onData);
                resolve();
              }
            }
          };
          activeConn.on("data", onData);
        });
      }

      let rpcIdx = 0;
      const frameLines = [];
      let evIdx = 0;
      for (const raw of lines) {
        const parsed = JSON.parse(raw);
        if (parsed.event) {
          frameLines.push(raw);
          evIdx++;
        } else {
          frameLines.push(
            JSON.stringify({
              id: incomingIds[rpcIdx],
              ok: true,
              result: { tag: expectedTags[rpcIdx] },
            }),
          );
          rpcIdx++;
        }
      }
      assert.equal(evIdx, expectedEvents.length);

      const payload = Buffer.from(frameLines.join("\n") + "\n", "utf8");
      const chunks = [];
      let pos = 0;
      const mode = seed % 3;
      while (pos < payload.length) {
        let step;
        if (mode === 0) {
          // 1-byte splits guarantee mid-4-byte UTF-8 boundary slicing
          step = 1;
        } else if (mode === 1) {
          // Force cuts right inside multi-byte UTF-8 sequences when present
          step = 1 + Math.floor(rand() * 5);
        } else {
          // Mixed batched multi-line and tiny splits
          step = 1 + Math.floor(rand() * 48);
        }
        chunks.push(
          payload.subarray(pos, Math.min(payload.length, pos + step)),
        );
        pos += step;
      }

      gotEvents.length = 0;
      for (let c = 0; c < chunks.length; c++) {
        activeConn.write(chunks[c]);
        if (c % 17 === 0) await new Promise((r) => setImmediate(r));
      }

      const results = await Promise.all(reqPromises);
      assert.deepEqual(
        results.map((r) => r.tag),
        expectedTags,
      );
      await new Promise((r) => setImmediate(r));
      assert.deepEqual(gotEvents, expectedEvents);
    }

    // Oversized > 4 MiB line rejection (both with and without trailing newline)
    const pendingErr = bridge.ping();
    activeConn.write(Buffer.alloc(MAX_LINE_BYTES + 1, 0x78));
    await assert.rejects(pendingErr, /Line > 4194304B|disconnected/i);
    assert.equal(bridge.isConnected(), false);
  } finally {
    bridge.close();
    activeConn?.destroy();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
});

test("ShellControlBridge rejects oversized >4MiB frame terminated by newline", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cairn-shell-maxline-"));
  const sockPath = join(dir, "shell-ctl.sock");
  let activeConn;
  let resolveConn;
  const connReady = new Promise((r) => (resolveConn = r));
  const server = createServer((conn) => {
    activeConn = conn;
    conn.on("error", () => {});
    resolveConn();
  });
  await new Promise((resolve) => server.listen(sockPath, resolve));
  const bridge = new ShellControlBridge(sockPath, { requestTimeoutMs: 2000 });
  try {
    await bridge.connect(2000);
    await connReady;
    const pending = bridge.ping();
    const oversized = Buffer.alloc(MAX_LINE_BYTES + 2, 0x61);
    oversized[oversized.length - 1] = 0x0a;
    activeConn.write(oversized);
    await assert.rejects(pending, /Line > 4194304B|disconnected/i);
    assert.equal(bridge.isConnected(), false);
  } finally {
    bridge.close();
    activeConn?.destroy();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
});

test("LinuxHost native shell CDP correlation wakes instantaneously on event without Target.getTargets polling", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cairn-corr-wakeup-"));
  const sockPath = join(dir, "shell-ctl.sock");
  let tabSeq = 0;
  let cdpBridge;
  const targets = [];
  let correlating = false;
  let corrPolls = 0;
  let preEmitOnCreate = false;
  let dropEvents = false;

  const server = createServer((conn) => {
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
        const req = JSON.parse(line);
        if (req.method === "bindTarget") {
          correlating = false;
        }
        if (req.method === "createTab") {
          correlating = true;
          const n = ++tabSeq;
          const tabId = `t-${n}`;
          const correlationId = `corr-${n}`;
          const info = {
            targetId: `tgt-${n}`,
            type: "page",
            url: `about:blank#__cairn_corr=${correlationId}`,
            browserContextId: "electron-ctx",
          };
          const reply = () => {
            if (!conn.destroyed) {
              conn.write(
                JSON.stringify({
                  id: req.id,
                  ok: true,
                  result: {
                    tabId,
                    correlationId,
                    windowId: 1,
                    partition: "persist:cairn-default",
                  },
                }) + "\n",
              );
            }
          };
          if (dropEvents) {
            targets.push(info);
            reply();
          } else if (preEmitOnCreate) {
            targets.push(info);
            cdpBridge.onEvent?.({
              method: "Target.targetCreated",
              params: { targetInfo: info },
            });
            setTimeout(reply, 5);
          } else {
            reply();
            setImmediate(() => {
              targets.push(info);
              cdpBridge.onEvent?.({
                method: "Target.targetCreated",
                params: { targetInfo: info },
              });
            });
          }
          continue;
        }
        if (!conn.destroyed) {
          conn.write(
            JSON.stringify({ id: req.id, ok: true, result: { ok: true } }) +
              "\n",
          );
        }
      }
    });
  });
  await new Promise((resolve) => server.listen(sockPath, resolve));

  let seq = 0;
  cdpBridge = {
    onEvent: undefined,
    async call(method) {
      if (method === "Browser.getVersion") {
        return { product: "Chrome/156.0.0.0", userAgent: "Mozilla/5.0" };
      }
      if (method === "Target.getTargets") {
        if (correlating) corrPolls++;
        return { targetInfos: targets };
      }
      if (method === "Target.attachToTarget") {
        return { sessionId: `sess-${++seq}` };
      }
      return {};
    },
  };
  const chrome = {
    headless: false,
    binary: "/opt/cairn/shell/electron",
    shellMode: "native",
    shellSockPath: sockPath,
    bridge: cdpBridge,
    process: new EventEmitter(),
    async close() {},
  };
  const host = new LinuxHost(chrome, dir);
  const sock = Object.assign(new EventEmitter(), {
    destroyed: false,
    write: () => true,
  });
  const client = host.add(sock);
  const callHost = (method, spaceId = null, args = []) =>
    host.enqueue(client, { method, spaceId, args });

  try {
    await host.bootstrap();

    // 1. Event arrives after createTab reply: 0 Target.getTargets polls, <50ms
    const t0 = performance.now();
    const r1 = await callHost("openWindow", null, [
      { url: "https://example.com/1" },
    ]);
    const dt1 = performance.now() - t0;
    assert.equal(r1.targetId, "tgt-1");
    assert.equal(corrPolls, 0);
    assert.ok(dt1 < 80, `expected fast event correlation, took ${dt1}ms`);

    // 2. Pre-arrival race: event arrives before createTab reply: 0 polls
    preEmitOnCreate = true;
    const space = (await callHost("listTaskSpaces", null, [])).taskSpaces[0];
    const r2 = await callHost("createTab", space.id, ["https://example.com/2"]);
    assert.equal(r2.targetId, "tgt-2");
    assert.equal(corrPolls, 0);

    // 3. Dropped-event fallback: single Target.getTargets safety check at ~120ms
    preEmitOnCreate = false;
    dropEvents = true;
    const r3 = await callHost("createTab", space.id, ["https://example.com/3"]);
    assert.equal(r3.targetId, "tgt-3");
    assert.equal(corrPolls, 1);
  } finally {
    host.closeShellBridge();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
});

test("cairn-fast-open handles cairn theme <choice> fast-path and falls back cleanly", async () => {
  const work = await mkdtemp(join(tmpdir(), "cairn-fast-theme-"));
  const fallbackScript = join(work, "fallback.mjs");
  await writeFile(
    fallbackScript,
    'process.stdout.write("FB:" + JSON.stringify(process.argv.slice(2)) + "\\n");\n',
    "utf8",
  );
  const hostDir = join(work, "state", "7a07dcbada7a");
  await mkdir(hostDir, { recursive: true, mode: 0o700 });
  await chmod(hostDir, 0o700);
  const sockPath = join(hostDir, "host.sock");

  let nextRestarted = false;
  const received = [];
  const server = createServer((conn) => {
    let buf = "";
    conn.setEncoding("utf8");
    conn.on("data", (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const msg = JSON.parse(buf.slice(0, idx));
        buf = buf.slice(idx + 1);
        received.push(msg);
        if (msg.method === "hello") {
          conn.write(
            JSON.stringify({
              id: msg.id,
              result: {
                instanceId: "mock-theme",
                hostVersion: HOST_VERSION,
                headless: false,
              },
            }) + "\n",
          );
        } else if (msg.method === "setTheme") {
          const mode = msg.args[0];
          const resolved = mode === "system" ? "dark" : mode;
          conn.write(
            JSON.stringify({
              id: msg.id,
              result: { mode, resolved, restarted: nextRestarted },
            }) + "\n",
          );
        }
      }
    });
  });
  await new Promise((resolve) => server.listen(sockPath, resolve));

  const env = {
    PATH: process.env.PATH ?? "",
    DISPLAY: ":99",
    CAIRN_LINUX_STATE_DIR: join(work, "state"),
    CAIRN_NODE_BIN: process.execPath,
    CAIRN_CLI_JS: fallbackScript,
  };

  try {
    const res1 = await execFileAsync(fastOpenBin, ["theme", "aurora"], { env });
    assert.equal(res1.stderr, "");
    assert.equal(res1.stdout, "theme: aurora (resolved aurora)\n");
    assert.equal(received[1].method, "setTheme");
    assert.deepEqual(received[1].args, ["aurora"]);

    nextRestarted = true;
    const res2 = await execFileAsync(fastOpenBin, ["theme", "system"], { env });
    assert.equal(res2.stdout, "theme: system (resolved dark, restarted)\n");

    const fbNoArg = await execFileAsync(fastOpenBin, ["theme"], { env });
    assert.equal(fbNoArg.stdout, 'FB:["theme"]\n');

    const fbInvalid = await execFileAsync(fastOpenBin, ["theme", "sepia"], {
      env,
    });
    assert.equal(fbInvalid.stdout, 'FB:["theme","sepia"]\n');

    const fbExtra = await execFileAsync(
      fastOpenBin,
      ["theme", "dark", "--extra"],
      { env },
    );
    assert.equal(fbExtra.stdout, 'FB:["theme","dark","--extra"]\n');

    const fbEnv = await execFileAsync(fastOpenBin, ["theme", "dark"], {
      env: { ...env, CAIRN_THEME: "light" },
    });
    assert.equal(fbEnv.stdout, 'FB:["theme","dark"]\n');
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    await rm(work, { recursive: true, force: true });
  }
});

test("LinuxHost openInSystemChrome launches un-instrumented system browser for auth handoff and preserves default behavior", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cairn-host-auth-handoff-"));
  const binDir = join(dir, "bin");
  await mkdir(binDir, { recursive: true });
  const fakeBrowser = join(binDir, "fake-system-browser");
  const argsLog = join(dir, "browser-args.log");
  await writeFile(
    fakeBrowser,
    `#!/usr/bin/env bash\nprintf '%s\\n' "$*" > ${JSON.stringify(argsLog)}\n`,
    { mode: 0o755 },
  );

  const sockPath = join(dir, "shell-ctl.sock");
  let activeConn;
  let resolveConn;
  const connReady = new Promise((resolve) => {
    resolveConn = resolve;
  });
  const server = createServer((conn) => {
    activeConn = conn;
    resolveConn(conn);
    let buf = "";
    conn.setEncoding("utf8");
    conn.on("data", (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const req = JSON.parse(buf.slice(0, idx));
        buf = buf.slice(idx + 1);
        if (req.method === "ping") {
          conn.write(
            JSON.stringify({ id: req.id, ok: true, result: { ok: true } }) +
              "\n",
          );
        } else if (req.method === "getState") {
          conn.write(
            JSON.stringify({
              id: req.id,
              ok: true,
              result: { spaces: [], tabs: [] },
            }) + "\n",
          );
        } else {
          conn.write(
            JSON.stringify({ id: req.id, ok: true, result: { ok: true } }) +
              "\n",
          );
        }
      }
    });
  });
  await new Promise((resolve) => server.listen(sockPath, resolve));

  const prevOverride = process.env.CAIRN_SYSTEM_BROWSER_BIN;
  process.env.CAIRN_SYSTEM_BROWSER_BIN = fakeBrowser;

  const chrome = {
    headless: false,
    binary: "/opt/cairn/shell/electron",
    shellMode: "native",
    shellSockPath: sockPath,
    bridge: {
      onEvent: undefined,
      async call(method) {
        if (method === "Browser.getVersion") {
          return { product: "Chrome/156.0.0.0", userAgent: "Mozilla/5.0" };
        }
        if (method === "Target.getTargets") {
          return { targetInfos: [] };
        }
        return {};
      },
    },
    process: new EventEmitter(),
    async close() {},
  };
  const host = new LinuxHost(chrome, dir);

  try {
    await Promise.all([host.bootstrap(), connReady]);
    assert.ok(activeConn);

    // 1. Default openInSystemChrome without mode and non-rejected URL does NOT hijack to CAIRN_SYSTEM_BROWSER_BIN
    activeConn.write(
      JSON.stringify({
        event: "openInSystemChrome",
        data: { url: "https://example.com/normal" },
      }) + "\n",
    );
    await new Promise((r) => setTimeout(r, 80));
    const { readFile } = await import("node:fs/promises");
    await assert.rejects(readFile(argsLog, "utf8"), /ENOENT/);

    // 2. Auth handoff with mode: "system-browser" resolves continue URL and launches ONLY [cleanUrl]
    const rejected =
      "https://accounts.google.com/v3/signin/rejected?continue=https%3A%2F%2Fstitch.google.com%2Floop%2Fwaitlist&flowEntry=ServiceLogin&rhlk=le&rrk=46";
    activeConn.write(
      JSON.stringify({
        event: "openInSystemChrome",
        data: { url: rejected, mode: "system-browser" },
      }) + "\n",
    );

    let recorded = "";
    for (let i = 0; i < 40; i += 1) {
      try {
        recorded = (await readFile(argsLog, "utf8")).trim();
        if (recorded) break;
      } catch {}
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(recorded, "https://stitch.google.com/loop/waitlist");
    assert.equal(recorded.includes("--remote-debugging-pipe"), false);
    assert.equal(recorded.includes("--test-type"), false);
    assert.equal(recorded.includes("--user-data-dir"), false);
  } finally {
    if (prevOverride === undefined) delete process.env.CAIRN_SYSTEM_BROWSER_BIN;
    else process.env.CAIRN_SYSTEM_BROWSER_BIN = prevOverride;
    host.closeShellBridge();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
});
