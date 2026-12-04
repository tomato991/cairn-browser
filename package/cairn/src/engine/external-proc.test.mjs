import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  EXTERNAL_PROC_CAPABILITIES,
  ExternalProcEngine,
  ExternalProcRpcError,
} from "../../dist/src/engine/external-proc-engine.js";

function buildMockServerSource() {
  return `
import net from "node:net";
import { writeFileSync } from "node:fs";

const mode = process.argv.includes("--unix") ? "unix" : "stdio";
const sockIdx = process.argv.indexOf("--unix");
const socketPath = sockIdx >= 0 ? process.argv[sockIdx + 1] : "";
const minimalMode = process.argv.includes("--minimal");
const crashOnMethodIdx = process.argv.indexOf("--crash-on");
const crashOnMethod = crashOnMethodIdx >= 0 ? process.argv[crashOnMethodIdx + 1] : "";
const delayMethodIdx = process.argv.indexOf("--delay-on");
const delayMethod = delayMethodIdx >= 0 ? process.argv[delayMethodIdx + 1] : "";
const hugeOnIdx = process.argv.indexOf("--huge-on");
const hugeOnMethod = hugeOnIdx >= 0 ? process.argv[hugeOnIdx + 1] : "";
const pidFileIdx = process.argv.indexOf("--pid-file");
const pidFile = pidFileIdx >= 0 ? process.argv[pidFileIdx + 1] : "";

if (pidFile) {
  writeFileSync(pidFile, String(process.pid), "utf8");
}

let ctxSeq = 0;
let pageSeq = 0;
const pages = new Map();

function respond(writeFn, id, ok, payload) {
  const msg = ok
    ? { id, ok: true, result: payload }
    : { id, ok: false, error: payload };
  writeFn(JSON.stringify(msg) + "\\n");
}

function handleMessage(rawLine, writeFn) {
  let req;
  try {
    req = JSON.parse(rawLine);
  } catch {
    return;
  }
  const { id, method, params = {} } = req;

  if (crashOnMethod && method === crashOnMethod) {
    process.exit(42);
  }
  if (delayMethod && method === delayMethod) {
    setTimeout(() => {
      respond(writeFn, id, true, { delayed: true });
    }, 5000);
    return;
  }
  if (hugeOnMethod && method === hugeOnMethod) {
    respond(writeFn, id, true, { blob: "x".repeat(4096) });
    return;
  }

  switch (method) {
    case "hello":
      return respond(writeFn, id, true, {
        protocol: "cairn-ext-v1",
        name: "mock-external",
        envCheck: {
          hasSecret: Boolean(process.env.CAIRN_TEST_HOST_SECRET),
          customToken: process.env.CUSTOM_EXT_VAR ?? null,
        },
      });
    case "healthCheck":
      return respond(writeFn, id, true, {
        ok: true,
        detail: "mock external healthy",
        estimatedMemoryMb: 12,
      });
    case "createContext":
      return respond(writeFn, id, true, {
        contextId: "ext-ctx-" + (++ctxSeq),
      });
    case "closeContext":
      return respond(writeFn, id, true, { ok: true });
    case "newPage": {
      const pageId = "ext-page-" + (++pageSeq);
      const url = params.url || "about:blank";
      pages.set(pageId, { url, title: "New Page", epoch: 1, cookies: [] });
      return respond(writeFn, id, true, { pageId, url, title: "New Page" });
    }
    case "navigate": {
      const st = pages.get(params.pageId) || { url: "about:blank", title: "", epoch: 0, cookies: [] };
      st.url = params.url;
      st.title = "Title:" + params.url;
      st.epoch++;
      pages.set(params.pageId, st);
      return respond(writeFn, id, true, {
        url: st.url,
        status: 200,
        title: st.title,
        epoch: st.epoch,
        elapsedMs: 3,
      });
    }
    case "snapshot": {
      const st = pages.get(params.pageId);
      return respond(writeFn, id, true, {
        epoch: st ? st.epoch : 1,
        url: st ? st.url : "about:blank",
        title: st ? st.title : "",
        text: "Mock snapshot for " + (st ? st.url : "about:blank"),
        nodes: [
          {
            ref: 1,
            role: "button",
            name: "Submit",
            tag: "button",
            cssPath: "button#submit",
          },
        ],
        taintFlags: [],
        elapsedMs: 2,
        estimatedTokens: 20,
      });
    }
    case "act": {
      const st = pages.get(params.pageId);
      if (st) st.epoch++;
      return respond(writeFn, id, true, {
        ok: true,
        url: st ? st.url : "about:blank",
        epoch: st ? st.epoch : 1,
        detail: "acted:" + params.cmd?.kind,
        elapsedMs: 1,
      });
    }
    case "dehydrate": {
      const st = pages.get(params.pageId);
      return respond(writeFn, id, true, {
        schemaVersion: "1.0",
        sourceEngine: "external-proc",
        timestampMs: Date.now(),
        currentUrl: st ? st.url : "about:blank",
        historyStack: [{ url: st ? st.url : "about:blank", title: st ? st.title : "" }],
        viewport: { width: 1280, height: 720, deviceScaleFactor: 1, userAgent: "MockExt/1.0" },
        cookies: st ? st.cookies : [],
        storage: { version: 1, origins: [] },
        ephemeralDomDraft: { scrollPosition: { x: 0, y: 0 }, dirtyInputs: [] },
        taintManifest: [],
      });
    }
    case "hydrate": {
      const st = pages.get(params.pageId) || { url: "about:blank", title: "", epoch: 1, cookies: [] };
      st.url = params.bundle?.currentUrl || st.url;
      st.cookies = params.bundle?.cookies || [];
      pages.set(params.pageId, st);
      return respond(writeFn, id, true, { ok: true });
    }
    case "closePage":
      pages.delete(params.pageId);
      return respond(writeFn, id, true, { ok: true });

    // Optional methods
    case "url":
      if (minimalMode) {
        return respond(writeFn, id, false, { code: "METHOD_NOT_FOUND", message: "url not supported" });
      }
      return respond(writeFn, id, true, { url: pages.get(params.pageId)?.url || "about:blank" });
    case "title":
      if (minimalMode) {
        return respond(writeFn, id, false, { code: "METHOD_NOT_FOUND", message: "title not supported" });
      }
      return respond(writeFn, id, true, { title: pages.get(params.pageId)?.title || "" });
    case "evaluate":
      if (minimalMode) {
        return respond(writeFn, id, false, { code: "METHOD_NOT_FOUND", message: "evaluate not supported" });
      }
      return respond(writeFn, id, true, {
        value: {
          expr: params.expression,
          arg: params.arg ?? null,
          hostSecretLeaked: Boolean(process.env.CAIRN_TEST_HOST_SECRET),
          customEnv: process.env.CUSTOM_EXT_VAR ?? null,
        },
      });
    case "network":
      if (minimalMode) {
        return respond(writeFn, id, false, { code: "METHOD_NOT_FOUND", message: "network not supported" });
      }
      return respond(writeFn, id, true, {
        entries: [{ id: "req-1", method: "GET", url: pages.get(params.pageId)?.url || "", status: 200 }],
      });
    case "responseBody":
      if (minimalMode) {
        return respond(writeFn, id, false, { code: "METHOD_NOT_FOUND", message: "responseBody not supported" });
      }
      return respond(writeFn, id, true, { id: params.id, status: 200, text: "ok", bytes: 2 });
    case "inspectEscalation":
      if (minimalMode) {
        return respond(writeFn, id, false, { code: "METHOD_NOT_FOUND", message: "inspectEscalation not supported" });
      }
      return respond(writeFn, id, true, {
        shouldEscalate: false,
        confidence: 0.1,
        detail: "ok",
        signals: [],
        recommendedTarget: "chrome-cdp",
      });
    case "fork":
      if (minimalMode) {
        return respond(writeFn, id, false, { code: "METHOD_NOT_FOUND", message: "fork not supported" });
      }
      {
        const src = pages.get(params.pageId);
        const pageId = "ext-page-" + (++pageSeq);
        pages.set(pageId, { ...(src || { url: "about:blank", title: "", epoch: 1, cookies: [] }) });
        return respond(writeFn, id, true, { pageId, url: src?.url, title: src?.title });
      }
    case "dispose":
      if (minimalMode) {
        return respond(writeFn, id, false, { code: "METHOD_NOT_FOUND", message: "dispose not supported" });
      }
      return respond(writeFn, id, true, { ok: true });
    default:
      return respond(writeFn, id, false, { code: "METHOD_NOT_FOUND", message: "Unknown method: " + method });
  }
}

function attachStream(readable, writable) {
  let buf = "";
  readable.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    let nl;
    while ((nl = buf.indexOf("\\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) {
        handleMessage(line, (out) => writable.write(out));
      }
    }
  });
}

if (mode === "stdio") {
  attachStream(process.stdin, process.stdout);
} else {
  const server = net.createServer((socket) => {
    attachStream(socket, socket);
  });
  server.listen(socketPath);
  process.on("SIGTERM", () => {
    server.close(() => process.exit(0));
  });
}
`;
}

let tempDir = "";
let mockServerPath = "";

test.before(async () => {
  tempDir = await mkdtemp(join(tmpdir(), "cairn-ext-proc-test-"));
  mockServerPath = join(tempDir, "mock-ext-server.mjs");
  await writeFile(mockServerPath, buildMockServerSource(), "utf8");
});

test.after(async () => {
  if (tempDir) {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("ExternalProcEngine over stdio: full SPI lifecycle, env isolation, and PID cleanup", async () => {
  process.env.CAIRN_TEST_HOST_SECRET = "must-not-leak";
  const pidFile = join(tempDir, "stdio.pid");

  const engine = new ExternalProcEngine({
    displayName: "Mock Stdio Ext",
    transport: {
      mode: "stdio",
      command: process.execPath,
      args: [mockServerPath, "--pid-file", pidFile],
      env: { CUSTOM_EXT_VAR: "allowed-value" },
    },
  });

  try {
    assert.equal(engine.kind, "external-proc");
    assert.equal(EXTERNAL_PROC_CAPABILITIES.processIsolated, true);
    assert.equal(engine.capabilities.processIsolated, true);

    const health = await engine.healthCheck();
    assert.equal(health.ok, true);
    assert.equal(health.estimatedMemoryMb, 12);

    const ctx = await engine.createContext("stdio-ctx");
    const page = await ctx.newPage("https://example.test/start");
    assert.equal(await page.url(), "https://example.test/start");

    const nav = await page.navigate("https://example.test/dashboard");
    assert.equal(nav.engine, "external-proc");
    assert.equal(nav.status, 200);
    assert.equal(await page.title(), "Title:https://example.test/dashboard");

    const snap = await page.snapshot();
    assert.equal(snap.engine, "external-proc");
    assert.equal(snap.nodes.length, 1);

    const actRes = await page.act({ kind: "click", target: "@1" });
    assert.equal(actRes.ok, true);
    assert.equal(actRes.engine, "external-proc");

    const evalRes = await page.evaluate("window.location.href", { ok: 1 });
    assert.equal(evalRes.hostSecretLeaked, false);
    assert.equal(evalRes.customEnv, "allowed-value");

    const netRes = await page.network();
    assert.equal(netRes.entries.length, 1);

    const bodyRes = await page.responseBody("req-1");
    assert.equal(bodyRes.text, "ok");

    const esc = await page.inspectEscalation();
    assert.equal(esc.shouldEscalate, false);

    const bundle = await page.dehydrate();
    assert.equal(bundle.sourceEngine, "external-proc");
    assert.equal(bundle.currentUrl, "https://example.test/dashboard");

    const forked = await page.fork();
    assert.equal(await forked.url(), "https://example.test/dashboard");
    assert.equal((await ctx.listPages()).length, 2);

    await forked.close();
    await page.close();
    assert.equal((await ctx.listPages()).length, 0);
    await ctx.close();
  } finally {
    delete process.env.CAIRN_TEST_HOST_SECRET;
    await engine.dispose();
  }

  // Verify child process was terminated on dispose()
  const { readFile } = await import("node:fs/promises");
  const childPid = parseInt((await readFile(pidFile, "utf8")).trim(), 10);
  await new Promise((r) => setTimeout(r, 80));
  assert.throws(() => process.kill(childPid, 0), /ESRCH/);
});

test("ExternalProcEngine over unix socket (daemon command + graceful METHOD_NOT_FOUND degradation)", async () => {
  const socketPath = join(tempDir, "ext-minimal.sock");
  const engine = new ExternalProcEngine({
    transport: {
      mode: "unix",
      socketPath,
      command: process.execPath,
      args: [mockServerPath, "--unix", socketPath, "--minimal"],
    },
    startupTimeoutMs: 5000,
  });

  try {
    const health = await engine.healthCheck();
    assert.equal(health.ok, true);

    const ctx = await engine.createContext("unix-ctx");
    const page = await ctx.newPage("https://unix.test/init");
    await page.navigate("https://unix.test/next");

    // Optional methods return METHOD_NOT_FOUND on --minimal server -> graceful degradation
    assert.equal(await page.url(), "https://unix.test/next");
    assert.equal(await page.title(), "Title:https://unix.test/next");
    assert.equal(await page.evaluate("1+1"), undefined);
    assert.deepEqual(await page.network(), { entries: [] });
    assert.deepEqual(await page.responseBody("r1"), {
      id: "r1",
      bytes: 0,
      truncated: false,
    });
    const esc = await page.inspectEscalation();
    assert.equal(esc.shouldEscalate, false);

    // fork() gracefully degrades to dehydrate() + importBundle()
    const forked = await page.fork();
    assert.equal(await forked.url(), "https://unix.test/next");

    await ctx.close();
  } finally {
    await engine.dispose();
  }
});

test("ExternalProcEngine: crash rejects in-flight RPC immediately & respects maxRestarts bound", async () => {
  const engine = new ExternalProcEngine({
    transport: {
      mode: "stdio",
      command: process.execPath,
      args: [mockServerPath, "--crash-on", "act"],
    },
    rpcTimeoutMs: 5000,
    maxRestarts: 1,
  });

  try {
    const ctx = await engine.createContext("crash-ctx");
    const page = await ctx.newPage("https://crash.test/");

    // Trigger immediate crash mid-RPC; must reject well before 5000ms rpcTimeoutMs
    const t0 = Date.now();
    await assert.rejects(
      () => page.act({ kind: "click", target: "@1" }),
      (err) =>
        err instanceof ExternalProcRpcError &&
        (err.code === "PROCESS_EXITED" || err.code === "TRANSPORT_CLOSED"),
    );
    assert.ok(
      Date.now() - t0 < 2000,
      "Crash should reject immediately, not wait for rpcTimeoutMs",
    );

    // 1st restart allowed (maxRestarts: 1)
    const health1 = await engine.healthCheck();
    assert.equal(health1.ok, true);
    assert.equal(engine.restartCount, 1);

    // Crash a 2nd time
    const ctx2 = await engine.createContext("crash-ctx-2");
    const page2 = await ctx2.newPage("https://crash.test/2");
    await assert.rejects(
      () => page2.act({ kind: "click", target: "@1" }),
      (err) => err instanceof ExternalProcRpcError,
    );

    // 2nd restart exceeds maxRestarts (1) -> healthCheck reports ok: false
    const health2 = await engine.healthCheck();
    assert.equal(health2.ok, false);
    assert.match(health2.detail ?? "", /maxRestarts/i);
  } finally {
    await engine.dispose();
  }
});

test("ExternalProcEngine: rpcTimeoutMs and maxLineBytes enforcement", async () => {
  // 1. Timeout test
  const timeoutEngine = new ExternalProcEngine({
    transport: {
      mode: "stdio",
      command: process.execPath,
      args: [mockServerPath, "--delay-on", "snapshot"],
    },
    rpcTimeoutMs: 120,
    maxRestarts: 0,
  });
  try {
    const ctx = await timeoutEngine.createContext("to-ctx");
    const page = await ctx.newPage();
    await assert.rejects(
      () => page.snapshot(),
      (err) =>
        err instanceof ExternalProcRpcError && err.code === "RPC_TIMEOUT",
    );
  } finally {
    await timeoutEngine.dispose();
  }

  // 2. maxLineBytes inbound & outbound test
  const lineLimitEngine = new ExternalProcEngine({
    transport: {
      mode: "stdio",
      command: process.execPath,
      args: [mockServerPath, "--huge-on", "snapshot"],
    },
    maxLineBytes: 512,
    maxRestarts: 0,
  });
  try {
    const ctx = await lineLimitEngine.createContext("line-ctx");
    const page = await ctx.newPage();

    // Outbound over maxLineBytes
    await assert.rejects(
      () => page.navigate("https://example.test/" + "a".repeat(600)),
      (err) =>
        err instanceof ExternalProcRpcError && err.code === "LINE_TOO_LARGE",
    );

    // Inbound over maxLineBytes
    await assert.rejects(
      () => page.snapshot(),
      (err) =>
        err instanceof ExternalProcRpcError && err.code === "LINE_TOO_LARGE",
    );
  } finally {
    await lineLimitEngine.dispose();
  }
});

test("ExternalProcEngine over pre-bound unix socket (no command spawn)", async () => {
  const socketPath = join(tempDir, "prebound.sock");
  const server = net.createServer((socket) => {
    let buf = "";
    socket.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const req = JSON.parse(line);
        if (req.method === "hello") {
          socket.write(
            JSON.stringify({
              id: req.id,
              ok: true,
              result: { protocol: "cairn-ext-v1" },
            }) + "\n",
          );
        } else if (req.method === "healthCheck") {
          socket.write(
            JSON.stringify({
              id: req.id,
              ok: true,
              result: { ok: true, detail: "prebound" },
            }) + "\n",
          );
        } else {
          socket.write(
            JSON.stringify({
              id: req.id,
              ok: false,
              error: { code: "METHOD_NOT_FOUND", message: "na" },
            }) + "\n",
          );
        }
      }
    });
  });

  await new Promise((resolve) => server.listen(socketPath, resolve));
  const engine = new ExternalProcEngine({
    transport: { mode: "unix", socketPath },
  });
  try {
    const h = await engine.healthCheck();
    assert.equal(h.ok, true);
    assert.equal(h.detail, "prebound");
  } finally {
    await engine.dispose();
    await new Promise((resolve) => server.close(resolve));
  }
});
