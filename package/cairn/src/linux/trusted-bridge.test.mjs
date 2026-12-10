import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  TrustedChromeBridge,
  probeDevToolsActivePort,
  resolveTrustedChromeProfileDir,
} from "../../dist/src/linux/trusted-bridge.js";

function createMockWebSocketClass(behavior) {
  const instances = [];
  class MockWebSocket {
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this.sent = [];
      this.listeners = new Map();
      instances.push(this);
      behavior.onConstruct?.(this);
    }
    addEventListener(type, listener) {
      let set = this.listeners.get(type);
      if (!set) {
        set = new Set();
        this.listeners.set(type, set);
      }
      set.add(listener);
    }
    removeEventListener(type, listener) {
      this.listeners.get(type)?.delete(listener);
    }
    emit(type, event = {}) {
      for (const listener of [...(this.listeners.get(type) ?? [])]) {
        listener(event);
      }
    }
    open() {
      this.readyState = 1;
      this.emit("open", {});
    }
    serverMessage(payload) {
      this.emit("message", {
        data: typeof payload === "string" ? payload : JSON.stringify(payload),
      });
    }
    send(data) {
      this.sent.push(JSON.parse(data));
      behavior.onSend?.(this, JSON.parse(data));
    }
    close() {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.emit("close", {});
    }
  }
  return { MockWebSocket, instances };
}

function encodeWsTextFrame(text) {
  const payload = Buffer.from(text, "utf8");
  if (payload.length < 126) {
    return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
  }
  const header = Buffer.alloc(4);
  header[0] = 0x81;
  header[1] = 126;
  header.writeUInt16BE(payload.length, 2);
  return Buffer.concat([header, payload]);
}

function decodeWsFrames(buffer) {
  const messages = [];
  let offset = 0;
  while (offset + 2 <= buffer.length) {
    const opcode = buffer[offset] & 0x0f;
    const masked = (buffer[offset + 1] & 0x80) !== 0;
    let length = buffer[offset + 1] & 0x7f;
    let cursor = offset + 2;
    if (length === 126) {
      if (cursor + 2 > buffer.length) break;
      length = buffer.readUInt16BE(cursor);
      cursor += 2;
    }
    const maskLen = masked ? 4 : 0;
    if (cursor + maskLen + length > buffer.length) break;
    const mask = masked ? buffer.subarray(cursor, cursor + 4) : null;
    cursor += maskLen;
    const data = Buffer.from(buffer.subarray(cursor, cursor + length));
    if (mask) {
      for (let i = 0; i < data.length; i++) data[i] ^= mask[i % 4];
    }
    if (opcode === 0x1) {
      messages.push(data.toString("utf8"));
    }
    offset = cursor + length;
  }
  return { messages, remaining: buffer.subarray(offset) };
}

test("resolveTrustedChromeProfileDir resolves Mode 1 dedicated and Mode 2 system browser paths", async () => {
  const home = await mkdtemp(join(tmpdir(), "cairn-trusted-home-"));
  try {
    assert.equal(
      resolveTrustedChromeProfileDir("dedicated", undefined, home),
      join(home, ".local", "share", "cairn", "trusted-chrome"),
    );
    assert.equal(
      resolveTrustedChromeProfileDir("system", "chrome", home),
      join(home, ".config", "google-chrome"),
    );
    assert.equal(
      resolveTrustedChromeProfileDir("system", "brave", home),
      join(home, ".config", "BraveSoftware", "Brave-Browser"),
    );
    assert.equal(
      resolveTrustedChromeProfileDir("system", "edge", home),
      join(home, ".config", "microsoft-edge"),
    );
    assert.equal(
      resolveTrustedChromeProfileDir("system", "chromium", home),
      join(home, ".config", "chromium"),
    );

    const braveDir = join(home, ".config", "BraveSoftware", "Brave-Browser");
    await mkdir(braveDir, { recursive: true });
    await writeFile(
      join(braveDir, "DevToolsActivePort"),
      "9333\n/devtools/browser/brave-id\n",
    );
    assert.equal(
      resolveTrustedChromeProfileDir("system", undefined, home),
      braveDir,
    );
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("probeDevToolsActivePort validates port, wsPath, hostname, liveness, and Chromium proc identity", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cairn-devtools-probe-"));
  try {
    await assert.rejects(
      probeDevToolsActivePort(dir, { hostname: "workstation" }),
      (err) => err.code === "E_DEVTOOLS_PORT_MISSING",
    );

    await writeFile(
      join(dir, "DevToolsActivePort"),
      "9222\n/devtools/browser/uuid-123\n",
    );
    await assert.rejects(
      probeDevToolsActivePort(dir, { hostname: "workstation" }),
      (err) => err.code === "E_SINGLETON_STALE",
    );

    await symlink("otherhost-4242", join(dir, "SingletonLock"));
    await assert.rejects(
      probeDevToolsActivePort(dir, { hostname: "workstation" }),
      (err) => err.code === "E_SINGLETON_HOST_MISMATCH",
    );

    await rm(join(dir, "SingletonLock"));
    await symlink("workstation-4242", join(dir, "SingletonLock"));
    await assert.rejects(
      probeDevToolsActivePort(dir, {
        hostname: "workstation",
        kill: () => {
          throw Object.assign(new Error("no such process"), { code: "ESRCH" });
        },
      }),
      (err) => err.code === "E_SINGLETON_STALE",
    );
    await assert.rejects(
      probeDevToolsActivePort(dir, {
        hostname: "workstation",
        kill: () => {
          throw Object.assign(new Error("not permitted"), { code: "EPERM" });
        },
      }),
      (err) => err.code === "E_SINGLETON_STALE" && /EPERM/.test(err.message),
    );
    await assert.rejects(
      probeDevToolsActivePort(dir, {
        hostname: "workstation",
        kill: () => {},
        readProc: async () => ({
          cmdline: "/usr/bin/python3",
          comm: "python3",
        }),
      }),
      (err) => err.code === "E_SINGLETON_STALE",
    );

    // Real current Node PID must also be rejected as non-Chromium recycled PID.
    await rm(join(dir, "SingletonLock"));
    await symlink(`workstation-${process.pid}`, join(dir, "SingletonLock"));
    await assert.rejects(
      probeDevToolsActivePort(dir, { hostname: "workstation" }),
      (err) => err.code === "E_SINGLETON_STALE",
    );

    const probed = await probeDevToolsActivePort(dir, {
      hostname: "workstation",
      kill: () => {},
      readProc: async () => ({
        cmdline: "/opt/google/chrome/chrome --user-data-dir=/tmp/p",
        comm: "chrome",
      }),
    });
    assert.deepEqual(probed, {
      port: 9222,
      wsPath: "/devtools/browser/uuid-123",
      wsUrl: "ws://127.0.0.1:9222/devtools/browser/uuid-123",
      pid: process.pid,
      hostname: "workstation",
    });

    await writeFile(join(dir, "DevToolsActivePort"), "70000\n/bad/path\n");
    await assert.rejects(
      probeDevToolsActivePort(dir, {
        hostname: "workstation",
        kill: () => {},
        readProc: async () => ({ comm: "chrome" }),
      }),
      (err) => err.code === "E_DEVTOOLS_PORT_MISSING",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("TrustedChromeBridge uses single-flight connect lock and demultiplexes concurrent calls", async () => {
  const { MockWebSocket, instances } = createMockWebSocketClass({
    onConstruct(ws) {
      setTimeout(() => ws.open(), 10);
    },
    onSend(ws, msg) {
      if (msg.method === "Browser.getVersion") {
        setTimeout(() => {
          ws.serverMessage({
            id: msg.id,
            result: { product: "Chrome/158.0.8127.36", protocolVersion: "1.3" },
          });
        }, 10);
      } else if (msg.method === "Target.createTarget") {
        // Respond intentionally later than second call to verify id demux.
        setTimeout(() => {
          ws.serverMessage({ id: msg.id, result: { targetId: "t-1" } });
        }, 15);
      } else if (msg.method === "Browser.getHistogram") {
        ws.serverMessage({ id: msg.id, result: { histogram: { name: "ok" } } });
      }
    },
  });

  const bridge = new TrustedChromeBridge({
    wsUrl: "ws://127.0.0.1:9222/devtools/browser/test",
    WebSocketImpl: MockWebSocket,
    handshakeTimeoutMs: 500,
  });

  const [v1, v2, created, hist] = await Promise.all([
    bridge.connect(),
    bridge.connect(),
    bridge.call("Target.createTarget", { url: "https://example.com" }),
    bridge.call("Browser.getHistogram", { name: "test" }),
  ]);

  assert.equal(instances.length, 1);
  assert.equal(
    instances[0].sent.filter((m) => m.method === "Browser.getVersion").length,
    1,
  );
  assert.equal(v1.product, "Chrome/158.0.8127.36");
  assert.equal(v2.product, "Chrome/158.0.8127.36");
  assert.deepEqual(created, { targetId: "t-1" });
  assert.deepEqual(hist, { histogram: { name: "ok" } });
  assert.deepEqual(bridge.getManagedTargetIds(), ["t-1"]);

  bridge.close();
});

test("TrustedChromeBridge enforces Dual-Lock Target Allowlist and Cookie Blocklist", async () => {
  const { MockWebSocket, instances } = createMockWebSocketClass({
    onConstruct(ws) {
      queueMicrotask(() => ws.open());
    },
    onSend(ws, msg) {
      if (msg.method === "Browser.getVersion") {
        ws.serverMessage({ id: msg.id, result: { product: "Chrome/158" } });
      } else if (msg.method === "Target.createTarget") {
        ws.serverMessage({ id: msg.id, result: { targetId: "t-managed" } });
      } else if (msg.method === "Target.attachToTarget") {
        ws.serverMessage({
          id: msg.id,
          result: { sessionId: `sess-${msg.params.targetId}` },
        });
      } else if (msg.method === "Target.getTargets") {
        ws.serverMessage({
          id: msg.id,
          result: {
            targetInfos: [
              { targetId: "t-managed", type: "page", title: "Work" },
              { targetId: "t-personal", type: "page", title: "Bank" },
              { targetId: "t-popup", type: "page", title: "OAuth" },
            ],
          },
        });
      } else {
        ws.serverMessage({ id: msg.id, result: { ok: true } });
      }
    },
  });

  const bridge = new TrustedChromeBridge({
    wsUrl: "ws://127.0.0.1:9222/devtools/browser/dual-lock",
    WebSocketImpl: MockWebSocket,
  });

  const events = [];
  bridge.onEvent = (ev) => events.push(ev);

  await bridge.call("Target.createTarget", {
    url: "https://gemini.google.com",
  });

  // Lock 1: unowned target attach/close/activate and unknown sessionId fail.
  await assert.rejects(
    bridge.call("Target.attachToTarget", {
      targetId: "t-personal",
      flatten: true,
    }),
    (err) => err.code === "E_TARGET_OUT_OF_SCOPE",
  );
  await assert.rejects(
    bridge.call("Target.closeTarget", { targetId: "t-personal" }),
    (err) => err.code === "E_TARGET_OUT_OF_SCOPE",
  );
  await assert.rejects(
    bridge.call("Target.activateTarget", { targetId: "t-personal" }),
    (err) => err.code === "E_TARGET_OUT_OF_SCOPE",
  );
  await assert.rejects(
    bridge.call("Runtime.evaluate", { expression: "1" }, "sess-unknown"),
    (err) => err.code === "E_TARGET_OUT_OF_SCOPE",
  );
  await assert.rejects(
    bridge.call("Target.attachToBrowserTarget", {}),
    (err) => err.code === "E_CDP_METHOD_BLOCKED",
  );
  await assert.rejects(
    bridge.call("Browser.close", {}),
    (err) => err.code === "E_CDP_METHOD_BLOCKED",
  );

  // Owned target attach + session call succeed.
  const { sessionId } = await bridge.call("Target.attachToTarget", {
    targetId: "t-managed",
    flatten: true,
  });
  assert.equal(sessionId, "sess-t-managed");
  await bridge.call("Runtime.evaluate", { expression: "1+1" }, sessionId);

  // Child popup opened by managed target is auto-authorized.
  instances[0].serverMessage({
    method: "Target.targetCreated",
    params: {
      targetInfo: {
        targetId: "t-popup",
        openerId: "t-managed",
        type: "page",
      },
    },
  });
  const targets = await bridge.call("Target.getTargets");
  assert.deepEqual(
    targets.targetInfos.map((info) => info.targetId),
    ["t-managed", "t-popup"],
  );

  // Destroyed target is pruned along with its session binding.
  instances[0].serverMessage({
    method: "Target.targetDestroyed",
    params: { targetId: "t-managed" },
  });
  await assert.rejects(
    bridge.call("Runtime.evaluate", { expression: "1" }, sessionId),
    (err) => err.code === "E_TARGET_OUT_OF_SCOPE",
  );

  // Explicit authorizeTarget permits attaching to an authorized target.
  bridge.authorizeTarget("t-optin");
  const optinAttach = await bridge.call("Target.attachToTarget", {
    targetId: "t-optin",
  });
  assert.equal(optinAttach.sessionId, "sess-t-optin");

  // Lock 2: All 10 credential/cookie methods are hard-blocked by default.
  const blockedCookieMethods = [
    "Network.getCookies",
    "Network.getAllCookies",
    "Storage.getCookies",
    "Network.setCookie",
    "Network.setCookies",
    "Storage.setCookies",
    "Network.clearBrowserCookies",
    "Network.deleteCookies",
    "Storage.clearDataForOrigin",
    "DOMStorage.getDOMStorageItems",
  ];
  const sentBeforeCookies = instances[0].sent.length;
  for (const method of blockedCookieMethods) {
    await assert.rejects(
      bridge.call(method, {}),
      (err) => err.code === "E_CDP_METHOD_BLOCKED",
    );
  }
  assert.equal(instances[0].sent.length, sentBeforeCookies);

  // Lock 2: ExtraInfo events scrub Cookie / Set-Cookie case-insensitively.
  instances[0].serverMessage({
    method: "Network.requestWillBeSentExtraInfo",
    params: {
      requestId: "r-1",
      headers: {
        Cookie: "SID=secret",
        cookie: "HSID=secret2",
        "X-Safe": "1",
      },
      headersText: "GET / HTTP/1.1\r\nCookie: SID=secret\r\nX-Safe: 1\r\n",
    },
  });
  instances[0].serverMessage({
    method: "Network.responseReceivedExtraInfo",
    params: {
      requestId: "r-1",
      headers: {
        "Set-Cookie": "SID=next; HttpOnly",
        "set-cookie": "LSID=next2",
        "Content-Type": "application/json",
      },
    },
  });
  const reqExtra = events.find(
    (e) => e.method === "Network.requestWillBeSentExtraInfo",
  );
  const resExtra = events.find(
    (e) => e.method === "Network.responseReceivedExtraInfo",
  );
  assert.deepEqual(reqExtra.params.headers, { "X-Safe": "1" });
  assert.equal(/cookie/i.test(reqExtra.params.headersText), false);
  assert.deepEqual(resExtra.params.headers, {
    "Content-Type": "application/json",
  });

  bridge.close();
});

test("TrustedChromeBridge works end-to-end with Node built-in WebSocket over loopback", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cairn-ws-e2e-"));
  const sockets = new Set();
  const server = createServer();
  server.on("upgrade", (req, socket) => {
    const key = req.headers["sec-websocket-key"];
    const accept = createHash("sha1")
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");
    socket.write(
      [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Accept: ${accept}`,
        "",
        "",
      ].join("\r\n"),
    );
    sockets.add(socket);
    let buf = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const decoded = decodeWsFrames(buf);
      buf = decoded.remaining;
      for (const raw of decoded.messages) {
        const msg = JSON.parse(raw);
        if (msg.method === "Browser.getVersion") {
          socket.write(
            encodeWsTextFrame(
              JSON.stringify({
                id: msg.id,
                result: { product: "Chrome/158.0.8127.36" },
              }),
            ),
          );
        } else if (msg.method === "Target.createTarget") {
          socket.write(
            encodeWsTextFrame(
              JSON.stringify({
                id: msg.id,
                result: { targetId: "live-target-1" },
              }),
            ),
          );
        }
      }
    });
    socket.on("close", () => sockets.delete(socket));
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  try {
    await writeFile(
      join(dir, "DevToolsActivePort"),
      `${port}\n/devtools/browser/live-e2e\n`,
    );
    await symlink(`testhost-${process.pid}`, join(dir, "SingletonLock"));

    const bridge = new TrustedChromeBridge({
      profileDir: dir,
      hostname: "testhost",
      kill: () => {},
      readProc: async () => ({
        cmdline: "/opt/google/chrome/chrome",
        comm: "chrome",
      }),
      handshakeTimeoutMs: 2000,
    });

    const version = await bridge.connect();
    assert.equal(version.product, "Chrome/158.0.8127.36");
    const created = await bridge.call("Target.createTarget", {
      url: "https://example.com",
    });
    assert.equal(created.targetId, "live-target-1");

    let closeError;
    bridge.onClose = (err) => {
      closeError = err;
    };
    const pending = bridge.call("Target.getTargets");
    for (const sock of sockets) sock.destroy();
    await assert.rejects(pending, /closed/i);
    assert.ok(closeError);
  } finally {
    for (const sock of sockets) sock.destroy();
    await new Promise((resolve) => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
});
