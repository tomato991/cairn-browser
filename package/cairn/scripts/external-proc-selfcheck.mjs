#!/usr/bin/env node
/**
 * Self-check for `cairn-ext-v1` external process reference template over both
 * stdio NDJSON and `--socket <unix_path>` transports:
 *   - Full CairnEngine SPI lifecycle (healthCheck -> context -> page -> navigate
 *     -> snapshot -> act -> evaluate -> network -> responseBody -> inspectEscalation
 *     -> dehydrate -> fork -> hydrate -> close -> dispose)
 *   - Sanitized environment isolation verification (host secrets never leak)
 *   - Clean teardown verification (0 zombie PIDs, socket cleanup)
 */

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EXTERNAL_PROC_PROTOCOL,
  ExternalProcEngine,
} from "../dist/src/engine/external-proc-engine.js";

const templatePath = new URL("./external-proc-template.mjs", import.meta.url)
  .pathname;

async function waitForPidExit(pid, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch (err) {
      if (err && err.code === "ESRCH") {
        return true;
      }
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    return Boolean(err && err.code === "ESRCH");
  }
}

async function runLifecycle(label, engine, baseUrl, pidFile, expectedTag) {
  let pid;
  try {
    const health = await engine.healthCheck();
    assert.equal(health.ok, true, `${label}: healthCheck failed`);

    pid = Number.parseInt((await readFile(pidFile, "utf8")).trim(), 10);
    assert.ok(Number.isInteger(pid) && pid > 0, `${label}: invalid PID`);

    const ctx = await engine.createContext(`${label}-ctx`);
    const page = await ctx.newPage(`${baseUrl}/page`);
    assert.equal(await page.url(), `${baseUrl}/page`);
    assert.equal(await page.title(), "ExternalProc Selfcheck");

    const snap1 = await page.snapshot({ mode: "interactive" });
    assert.equal(snap1.engine, "external-proc");
    assert.ok(snap1.nodes.some((n) => n.id === "go-btn"));

    const fillRes = await page.act({
      kind: "fill",
      target: "#name-box",
      value: "CairnAgent",
    });
    assert.equal(fillRes.ok, true);

    const clickRes = await page.act({ kind: "click", target: "#go-btn" });
    assert.equal(clickRes.ok, true);

    const snap2 = await page.snapshot({ sinceEpoch: snap1.epoch });
    assert.ok(snap2.delta);

    const envSnap = await page.evaluate("__env_snapshot__");
    assert.equal(envSnap.protocol, EXTERNAL_PROC_PROTOCOL);
    assert.equal(envSnap.env.CAIRN_EXT_TEMPLATE_TAG, expectedTag);
    assert.equal(
      envSnap.keys.includes("CAIRN_HOST_SECRET_CANARY"),
      false,
      `${label}: host secret leaked into external process env`,
    );

    const net = await page.network();
    assert.equal(net.entries.length, 1);
    const body = await page.responseBody(net.entries[0].id);
    assert.match(body.text ?? "", /ExternalProc Reference/);

    const esc = await page.inspectEscalation();
    assert.equal(esc.shouldEscalate, false);

    const bundle = await page.dehydrate();
    assert.equal(bundle.sourceEngine, "external-proc");
    assert.ok(
      bundle.cookies.some(
        (c) => c.name === "ext_http_only" && c.httpOnly === true,
      ),
    );
    assert.equal(bundle.ephemeralDomDraft.dirtyInputs.length, 1);

    const forked = await page.fork();
    assert.equal(await forked.url(), `${baseUrl}/page`);
    await forked.hydrate({ ...bundle, currentUrl: `${baseUrl}/next` });
    assert.equal(await forked.url(), `${baseUrl}/next`);

    await forked.close();
    await page.close();
    await ctx.close();
  } finally {
    await engine.dispose();
  }

  const exited = await waitForPidExit(pid, 2000);
  assert.equal(exited, true, `${label}: child PID ${pid} did not exit`);
  return { pid, exited };
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url || "/", "http://127.0.0.1");
  if (url.pathname === "/page") {
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Set-Cookie": ["ext_http_only=ext_secret; Path=/; HttpOnly"],
    });
    res.end(`<!doctype html>
<html>
  <head><title>ExternalProc Selfcheck</title></head>
  <body>
    <h1>ExternalProc Reference</h1>
    <button id="go-btn">Go</button>
    <input id="name-box" name="name" type="text" value="" />
  </body>
</html>`);
    return;
  }
  if (url.pathname === "/next") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(
      "<html><head><title>Next Page</title></head><body>next</body></html>",
    );
    return;
  }
  res.writeHead(404);
  res.end("not found");
});

await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const baseUrl = `http://127.0.0.1:${server.address().port}`;
const workDir = await mkdtemp(join(tmpdir(), "cairn-ext-selfcheck-"));

const previousCanary = process.env.CAIRN_HOST_SECRET_CANARY;
process.env.CAIRN_HOST_SECRET_CANARY = "must_not_leak_to_external_proc";

try {
  const stdioPidFile = join(workDir, "stdio.pid");
  const stdioEngine = new ExternalProcEngine({
    displayName: "Template Stdio",
    transport: {
      mode: "stdio",
      command: process.execPath,
      args: [templatePath, "--stdio", "--pid-file", stdioPidFile],
      env: { CAIRN_EXT_TEMPLATE_TAG: "stdio-isolated" },
    },
    startupTimeoutMs: 5000,
    rpcTimeoutMs: 5000,
  });
  const stdioRes = await runLifecycle(
    "stdio",
    stdioEngine,
    baseUrl,
    stdioPidFile,
    "stdio-isolated",
  );

  const socketPath = join(workDir, "ext-template.sock");
  const unixPidFile = join(workDir, "unix.pid");
  const unixEngine = new ExternalProcEngine({
    displayName: "Template Unix Socket",
    transport: {
      mode: "unix",
      socketPath,
      command: process.execPath,
      args: [templatePath, "--socket", socketPath, "--pid-file", unixPidFile],
      env: { CAIRN_EXT_TEMPLATE_TAG: "unix-isolated" },
    },
    startupTimeoutMs: 5000,
    rpcTimeoutMs: 5000,
  });
  const unixRes = await runLifecycle(
    "unix-socket",
    unixEngine,
    baseUrl,
    unixPidFile,
    "unix-isolated",
  );
  assert.equal(
    existsSync(socketPath),
    false,
    `Unix socket ${socketPath} was not cleaned up`,
  );

  console.log(
    JSON.stringify(
      {
        status: "passed",
        protocol: EXTERNAL_PROC_PROTOCOL,
        stdio: { pid: stdioRes.pid, exited: stdioRes.exited, ok: true },
        unixSocket: {
          pid: unixRes.pid,
          exited: unixRes.exited,
          socketCleaned: true,
          ok: true,
        },
        envIsolationVerified: true,
        zombiePids: 0,
      },
      null,
      2,
    ),
  );
} finally {
  if (previousCanary === undefined) {
    delete process.env.CAIRN_HOST_SECRET_CANARY;
  } else {
    process.env.CAIRN_HOST_SECRET_CANARY = previousCanary;
  }
  await new Promise((resolve) => server.close(resolve));
  await rm(workDir, { recursive: true, force: true });
}
