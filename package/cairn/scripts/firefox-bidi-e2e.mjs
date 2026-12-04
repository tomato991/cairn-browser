#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { accessSync, constants, readdirSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FastHttpDomEngine } from "../dist/src/engine/fast-http-engine.js";
import {
  FirefoxBiDiEngine,
  getTrackedBiDiProcessCount,
} from "../dist/src/engine/firefox-bidi-engine.js";

const requireFirefox = process.argv.includes("--require-firefox");

function isExecutable(filePath) {
  try {
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function detectFirefox() {
  const override = process.env.CAIRN_FIREFOX_PATH?.trim();
  if (override) {
    return isExecutable(override)
      ? { path: override, source: "CAIRN_FIREFOX_PATH" }
      : { path: null, source: "CAIRN_FIREFOX_PATH", missingPath: override };
  }

  for (const candidate of ["/usr/bin/firefox", "/usr/local/bin/firefox"]) {
    if (isExecutable(candidate)) {
      return { path: candidate, source: candidate };
    }
  }

  try {
    const resolved = execFileSync("which", ["firefox"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (resolved && isExecutable(resolved)) {
      return { path: resolved, source: "which" };
    }
  } catch {
    // ignore
  }

  return { path: null, source: "auto-detect" };
}

function listBiDiProfileDirs() {
  try {
    return new Set(
      readdirSync(tmpdir()).filter((name) =>
        name.startsWith("cairn-bidi-profile-"),
      ),
    );
  } catch {
    return new Set();
  }
}

async function waitForProcessExit(pid, timeoutMs = 2000) {
  if (!pid) return true;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch (err) {
      if (err && err.code === "ESRCH") {
        return true;
      }
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    return Boolean(err && err.code === "ESRCH");
  }
}

const detected = detectFirefox();
if (!detected.path) {
  const skipped = {
    status: "skipped",
    reason: detected.missingPath
      ? `Firefox binary not found at CAIRN_FIREFOX_PATH=${detected.missingPath}`
      : "Firefox binary not found on system",
    requireFirefox,
    timestamp: new Date().toISOString(),
  };
  console.log(JSON.stringify(skipped, null, 2));
  process.exit(requireFirefox ? 2 : 0);
}

let firefoxVersion = "unknown";
try {
  firefoxVersion = execFileSync(detected.path, ["--version"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();
} catch {
  // ignore
}

const beforeProfileDirs = listBiDiProfileDirs();

const server = http.createServer((req, res) => {
  const url = new URL(req.url || "/", "http://127.0.0.1");
  if (url.pathname === "/app") {
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Set-Cookie": [
        "ff_http_only=ff_secret_val; Path=/; HttpOnly",
        "ff_plain=plain_val; Path=/",
      ],
    });
    res.end(`<!doctype html>
<html>
  <head><title>Cairn Firefox BiDi E2E</title></head>
  <body>
    <h1>Cairn BiDi Test</h1>
    <p id="counter">0</p>
    <button id="inc-btn" onclick="var c=document.getElementById('counter');c.textContent=String(Number(c.textContent)+1)">Increment</button>
    <label for="email-box">Email</label>
    <input id="email-box" name="email" type="text" value="" />
    <script>fetch('/api/ping').then(function(r){return r.json();}).catch(function(){});</script>
  </body>
</html>`);
    return;
  }
  if (url.pathname === "/fast-login") {
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Set-Cookie": [
        "fast_http_only=fast_secret_val; Path=/; HttpOnly",
        "fast_plain=fast_plain_val; Path=/",
      ],
    });
    res.end(`<!doctype html>
<html>
  <head><title>FastHttp Origin</title></head>
  <body>
    <h1>FastHttp Source</h1>
    <input id="draft-box" name="draft" type="text" value="initial" />
  </body>
</html>`);
    return;
  }
  if (url.pathname === "/api/ping") {
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: true, source: "ping" }));
    return;
  }
  if (url.pathname === "/whoami") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    const payload = JSON.stringify({ cookie: req.headers.cookie || "" });
    res.end(
      `<!doctype html><html><head><title>Whoami</title></head><body><pre id="cookies">${payload}</pre></body></html>`,
    );
    return;
  }
  res.writeHead(404, { "Content-Type": "text/plain" });
  res.end("not found");
});

await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = server.address().port;
const baseUrl = `http://127.0.0.1:${port}`;

const ffEngine = new FirefoxBiDiEngine({
  binaryPath: detected.path,
  headless: true,
  allowLoopback: true,
  timeoutMs: 25_000,
});
const fastEngine = new FastHttpDomEngine({ allowLoopback: true });

let spawnedPid;
try {
  const health = await ffEngine.healthCheck();
  assert.equal(health.ok, true, `healthCheck failed: ${health.detail}`);
  spawnedPid = ffEngine.spawnedPid;
  assert.ok(typeof spawnedPid === "number" && spawnedPid > 0);

  const ctx1 = await ffEngine.createContext("ff-e2e-main");
  const page1 = await ctx1.newPage(`${baseUrl}/app`);

  const snap1 = await page1.snapshot({ includeTaint: true });
  assert.equal(snap1.engine, "firefox-bidi");
  assert.equal(snap1.title, "Cairn Firefox BiDi E2E");
  assert.ok(snap1.nodes.length >= 2);

  const clickRes = await page1.act({ kind: "click", target: "#inc-btn" });
  assert.equal(clickRes.ok, true);
  const fillRes = await page1.act({
    kind: "fill",
    target: "#email-box",
    value: "bidi@cairn.dev",
  });
  assert.equal(fillRes.ok, true);

  const evalState = await page1.evaluate((suffix) => {
    window.localStorage.setItem("ff_ls_token", `ls_${suffix}`);
    return {
      counter: document.getElementById("counter")?.textContent,
      email: document.getElementById("email-box")?.value,
    };
  }, "verified");
  assert.equal(evalState.counter, "1");
  assert.equal(evalState.email, "bidi@cairn.dev");

  const net = await page1.network();
  assert.ok(net.entries.length >= 1);
  const body = await page1.responseBody(net.entries[0].id);
  assert.equal(body.id, net.entries[0].id);

  // Bidirectional migration 1: FirefoxBiDiEngine -> FastHttpDomEngine
  const ffBundle = await page1.dehydrate();
  assert.equal(ffBundle.sourceEngine, "firefox-bidi");
  const ffHttpOnly = ffBundle.cookies.find((c) => c.name === "ff_http_only");
  assert.ok(ffHttpOnly, "Expected ff_http_only cookie in Firefox bundle");
  assert.equal(ffHttpOnly.httpOnly, true);

  const fastCtx = await fastEngine.createContext("from-firefox");
  const fastPage = await fastCtx.importBundle(ffBundle);
  await fastPage.navigate(`${baseUrl}/whoami`);
  const fastSnap = await fastPage.snapshot({ mode: "text" });
  assert.match(fastSnap.text, /ff_http_only=ff_secret_val/);

  // Bidirectional migration 2: FastHttpDomEngine -> FirefoxBiDiEngine
  const fastCtx2 = await fastEngine.createContext("to-firefox");
  const fastPage2 = await fastCtx2.newPage(`${baseUrl}/fast-login`);
  const fastBundle = await fastPage2.dehydrate();
  const fastHttpOnly = fastBundle.cookies.find(
    (c) => c.name === "fast_http_only",
  );
  assert.ok(fastHttpOnly, "Expected fast_http_only cookie in FastHttp bundle");
  assert.equal(fastHttpOnly.httpOnly, true);

  const ctx2 = await ffEngine.createContext("from-fast-http");
  const page2 = await ctx2.importBundle(fastBundle);
  await page2.navigate(`${baseUrl}/whoami`);
  const whoamiText = await page2.evaluate("document.body.innerText");
  assert.match(whoamiText, /fast_http_only=fast_secret_val/);

  await ctx1.close();
  await ctx2.close();
  await fastCtx.close();
  await fastCtx2.close();
} finally {
  await ffEngine.dispose().catch(() => {});
  await fastEngine.dispose().catch(() => {});
  await new Promise((resolve) => server.close(resolve));
}

assert.equal(
  getTrackedBiDiProcessCount(),
  0,
  "Tracked BiDi processes must be 0 after dispose",
);
const exited = await waitForProcessExit(spawnedPid, 2000);
assert.equal(exited, true, `Firefox PID ${spawnedPid} still alive`);

const afterProfileDirs = listBiDiProfileDirs();
const leftoverTempDirs = Array.from(afterProfileDirs).filter(
  (dir) => !beforeProfileDirs.has(dir),
);
assert.equal(
  leftoverTempDirs.length,
  0,
  `Leftover Firefox temp profile dirs: ${leftoverTempDirs.join(", ")}`,
);

console.log(
  JSON.stringify(
    {
      status: "passed",
      firefoxPath: detected.path,
      firefoxVersion,
      spawnedPid,
      trackedProcesses: getTrackedBiDiProcessCount(),
      zombiePids: 0,
      leftoverTempDirs: leftoverTempDirs.length,
      checks: {
        navigate: true,
        snapshot: true,
        act: true,
        evaluate: true,
        network: true,
        firefoxToFastHttpHttpOnly: true,
        fastHttpToFirefoxHttpOnly: true,
      },
    },
    null,
    2,
  ),
);
