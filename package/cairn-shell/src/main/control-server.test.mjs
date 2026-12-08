import assert from "node:assert/strict";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { ControlRpcError, ControlServer } from "../../dist/lib/control-server.mjs";

const cleanupTasks = [];

afterEach(async () => {
  while (cleanupTasks.length > 0) {
    const fn = cleanupTasks.pop();
    if (fn) await fn();
  }
});

function createNdjsonClient(sockPath) {
  return new Promise((resolve, reject) => {
    const socket = connect(sockPath);
    let buffer = "";
    const responses = new Map();
    const events = [];

    socket.setEncoding("utf8");
    socket.once("error", reject);
    socket.once("connect", () => {
      resolve({
        call(id, method, params = {}) {
          return new Promise((res, rej) => {
            responses.set(id, { res, rej });
            socket.write(`${JSON.stringify({ id, method, params })}\n`);
          });
        },
        sendRaw(raw) {
          socket.write(raw);
        },
        events,
        nextEvent(timeoutMs = 1000) {
          if (events.length > 0) return Promise.resolve(events.shift());
          return new Promise((res, rej) => {
            const timer = setTimeout(() => rej(new Error("Timed out waiting for event")), timeoutMs);
            const check = setInterval(() => {
              if (events.length > 0) {
                clearTimeout(timer);
                clearInterval(check);
                res(events.shift());
              }
            }, 10);
          });
        },
        close() {
          socket.destroy();
        },
      });
    });

    socket.on("data", (chunk) => {
      buffer += chunk;
      let idx = buffer.indexOf("\n");
      while (idx !== -1) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (line) {
          const msg = JSON.parse(line);
          if ("id" in msg && msg.id !== null && responses.has(msg.id)) {
            const pending = responses.get(msg.id);
            responses.delete(msg.id);
            pending.res(msg);
          } else if ("event" in msg) {
            events.push(msg);
          } else if (responses.has("__raw_error__")) {
            const pending = responses.get("__raw_error__");
            responses.delete("__raw_error__");
            pending.res(msg);
          }
        }
        idx = buffer.indexOf("\n");
      }
    });
  });
}

function makeStubHandlers() {
  return {
    ping: () => ({
      ok: true,
      pid: process.pid,
      electronVersion: "45.5.0",
      chromeVersion: "156.0.8078.109",
      protocolVersion: 1,
    }),
    getState: () => ({ activeTabId: "t1", tabs: [], spaces: [] }),
    createTab: (p) => ({
      tabId: "t1",
      correlationId: "c1",
      windowId: 1,
      partition: p.isolation === "ephemeral" ? `ephemeral:${p.spaceId}` : "persist:cairn-default",
    }),
    bindTarget: (p) => {
      if (!p.targetId) throw new ControlRpcError("INVALID_PARAMS", "missing targetId");
      return { ok: true };
    },
    closeTab: () => ({ closed: true, remainingTabs: 0 }),
    activateTab: () => ({ activated: true }),
    focusWindow: () => ({ focused: true }),
    newWindow: () => ({
      tabId: "t2",
      correlationId: "c2",
      windowId: 2,
      partition: "persist:cairn-default",
    }),
    setTheme: () => ({ applied: true, elapsedMs: 1.2 }),
    setSpaceState: () => ({ ok: true }),
    setHandOff: () => ({ ok: true }),
    closeSpace: () => ({ closedTabs: 1 }),
    openOverlay: () => ({ ok: true }),
  };
}

test("ControlServer enforces 0600 socket permissions, NDJSON RPC dispatch, errors, and push events", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cairn-shell-ctl-"));
  const sockPath = join(dir, "shell-ctl.sock");
  const server = new ControlServer(sockPath, makeStubHandlers());

  cleanupTasks.push(async () => {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  });

  await server.start();
  const sockStat = await stat(sockPath);
  assert.equal(sockStat.mode & 0o777, 0o600);

  const client = await createNdjsonClient(sockPath);
  cleanupTasks.push(() => client.close());

  const pingRes = await client.call(1, "ping");
  assert.equal(pingRes.ok, true);
  assert.equal(pingRes.result.protocolVersion, 1);

  const tabRes = await client.call(2, "createTab", { spaceId: "s1", isolation: "ephemeral" });
  assert.equal(tabRes.ok, true);
  assert.equal(tabRes.result.partition, "ephemeral:s1");

  const errRes = await client.call(3, "bindTarget", { tabId: "t1" });
  assert.equal(errRes.ok, false);
  assert.equal(errRes.error.code, "INVALID_PARAMS");

  const unknownRes = await client.call(4, "doesNotExist");
  assert.equal(unknownRes.ok, false);
  assert.equal(unknownRes.error.code, "METHOD_NOT_FOUND");

  server.emitEvent("themeChangedByUser", { theme: "amber", resolved: "amber" });
  const push = await client.nextEvent();
  assert.equal(push.event, "themeChangedByUser");
  assert.deepEqual(push.data, { theme: "amber", resolved: "amber" });
});

test("ControlServer handles fragmented NDJSON chunks across multiple requests", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cairn-shell-ctl-frag-"));
  const sockPath = join(dir, "shell-ctl.sock");
  const server = new ControlServer(sockPath, makeStubHandlers());

  cleanupTasks.push(async () => {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  });

  await server.start();
  const socket = connect(sockPath);
  cleanupTasks.push(() => socket.destroy());

  await new Promise((resolve) => socket.once("connect", resolve));

  const received = [];
  socket.setEncoding("utf8");
  socket.on("data", (chunk) => {
    for (const line of chunk.split("\n").filter(Boolean)) {
      received.push(JSON.parse(line));
    }
  });

  const frame1 = JSON.stringify({ id: 10, method: "ping", params: {} });
  const frame2 = JSON.stringify({ id: 11, method: "focusWindow", params: {} });
  socket.write(frame1.slice(0, 12));
  await new Promise((r) => setTimeout(r, 15));
  socket.write(`${frame1.slice(12)}\n${frame2}\n`);

  await new Promise((r) => setTimeout(r, 50));
  assert.equal(received.length, 2);
  assert.equal(received[0].id, 10);
  assert.equal(received[0].ok, true);
  assert.equal(received[1].id, 11);
  assert.equal(received[1].result.focused, true);
});
