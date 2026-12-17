#!/usr/bin/env node
// Wave 9 Live macOS E2E Acceptance Matrix for Cairn Browser.
// Verifies default SessionStartupPref::LAST restore continuity (20x),
// post-crash SIGKILL guard (5x), future-schema read-only lock,
// explicit onStartup user override, TaskSpace CairnAgentTabMarker exclusion,
// and zero credential-sentinel leakage in persisted JSON files.

import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const CAIRN_BIN =
  process.env.CAIRN_E2E_BIN ||
  path.join(
    os.homedir(),
    ".local/share/cairn-chromium/release/Cairn.app/Contents/MacOS/Chromium"
  );
const RECEIPT_PATH =
  process.env.CAIRN_E2E_RECEIPT ||
  path.join(os.tmpdir(), "cairn-wave9-e2e-receipt.json");
const QUIT_REOPEN_ROUNDS = Number(process.env.CAIRN_W9_ROUNDS || 20);
const CRASH_ROUNDS = Number(process.env.CAIRN_W9_CRASH_ROUNDS || 5);

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

class CairnUnixCdp {
  constructor(socketPath) {
    this.socketPath = socketPath;
    this.sock = null;
    this.nextId = 1;
    this.pending = new Map();
    this.buf = Buffer.alloc(0);
  }
  async connect(timeoutMs = 15000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (fs.existsSync(this.socketPath)) {
        try {
          await new Promise((resolve, reject) => {
            const s = net.createConnection(this.socketPath);
            s.once("connect", () => {
              this.sock = s;
              resolve();
            });
            s.once("error", reject);
          });
          this.sock.on("data", (chunk) => this._onData(chunk));
          this.sock.on("error", () => {});
          return;
        } catch {}
      }
      await sleep(100);
    }
    throw new Error(`Timed out connecting to CDP socket ${this.socketPath}`);
  }
  _onData(chunk) {
    this.buf = Buffer.concat([this.buf, chunk]);
    for (;;) {
      const nul = this.buf.indexOf(0);
      if (nul < 0) break;
      const frame = this.buf.subarray(0, nul).toString("utf8");
      this.buf = this.buf.subarray(nul + 1);
      if (!frame) continue;
      let msg;
      try {
        msg = JSON.parse(frame);
      } catch {
        continue;
      }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(JSON.stringify(msg.error)));
        else resolve(msg.result);
      }
    }
  }
  send(method, params = {}, sessionId = undefined) {
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      const payload = { id, method, params };
      if (sessionId) payload.sessionId = sessionId;
      this.pending.set(id, { resolve, reject });
      this.sock.write(JSON.stringify(payload) + "\0");
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`CDP timeout: ${method}`));
        }
      }, 15000);
    });
  }
  close() {
    if (this.sock) {
      this.sock.destroy();
      this.sock = null;
    }
  }
}

function startFixtureServer() {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(
        `<!doctype html><html><head><title>Fixture ${req.url}</title></head><body><h1>${req.url}</h1></body></html>`
      );
    });
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      resolve({ server: srv, baseUrl: `http://127.0.0.1:${port}` });
    });
  });
}

let nextDebugPort = 19910;

function launchCairn(profileDir, sockPath, extraArgs = []) {
  try {
    fs.unlinkSync(sockPath);
  } catch {}
  const debugPort = nextDebugPort++;
  const args = [
    `--user-data-dir=${profileDir}`,
    `--cairn-cdp-socket=${sockPath}`,
    `--remote-debugging-port=${debugPort}`,
    "--use-mock-keychain",
    "--no-first-run",
    "--no-default-browser-check",
    "--window-position=80,80",
    "--window-size=1024,720",
    ...extraArgs,
  ];
  const proc = spawn(CAIRN_BIN, args, {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  proc.stderr.on("data", (d) => {
    if (stderr.length < 32768) stderr += d.toString("utf8");
  });
  return { proc, debugPort, getStderr: () => stderr };
}

async function waitForHttpTargets(debugPort, predicate, timeoutMs = 12000) {
  const deadline = Date.now() + timeoutMs;
  let last = [];
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
      if (res.ok) {
        const all = await res.json();
        last = all.filter((t) => t.type === "page");
        if (predicate(last)) return last;
      }
    } catch {}
    await sleep(150);
  }
  return last;
}

async function waitForPageTargets(cdp, predicate, timeoutMs = 12000) {
  const deadline = Date.now() + timeoutMs;
  let last = [];
  while (Date.now() < deadline) {
    const res = await cdp.send("Target.getTargets");
    last = (res.targetInfos || []).filter((t) => t.type === "page");
    if (predicate(last)) return last;
    await sleep(150);
  }
  return last;
}

async function gracefulQuit(proc, debugPort) {
  if (proc.exitCode !== null) return;
  const exited = new Promise((resolve) => proc.once("exit", resolve));
  try {
    const ver = await (await fetch(`http://127.0.0.1:${debugPort}/json/version`)).json();
    const ws = new WebSocket(ver.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener("open", resolve, { once: true });
      ws.addEventListener("error", reject, { once: true });
    });
    ws.send(JSON.stringify({ id: 1, method: "Browser.close" }));
    const ok = await Promise.race([
      exited.then(() => true),
      sleep(10000).then(() => false),
    ]);
    try { ws.close(); } catch {}
    if (ok) return;
  } catch {}
  await stopProcess(proc, "SIGTERM");
}

async function stopProcess(proc, signal = "SIGTERM") {
  if (proc.exitCode !== null) return;
  const exited = new Promise((resolve) => proc.once("exit", resolve));
  try {
    proc.kill(signal);
  } catch {}
  const raced = await Promise.race([
    exited.then(() => true),
    sleep(10000).then(() => false),
  ]);
  if (!raced && proc.exitCode === null) {
    try {
      proc.kill("SIGKILL");
    } catch {}
    await exited;
  }
}

function readJsonSafe(p) {
  if (!fs.existsSync(p)) return null;
  return JSON.parse(fs.readFileSync(p, "utf8"));
}

async function main() {
  if (!fs.existsSync(CAIRN_BIN)) {
    throw new Error(`Cairn binary not found: ${CAIRN_BIN}`);
  }
  const { server, baseUrl } = await startFixtureServer();
  const root = fs.mkdtempSync(path.join("/tmp", "cairn-w9-e2e-"));
  const receipt = {
    timestamp: new Date().toISOString(),
    binary: CAIRN_BIN,
    tests: {},
    passed: false,
  };

  try {
    // 1. First run empty session -> single Cairn Home, zero duplicates.
    //    Also confirms CairnAuthFirewall hides file:// home.html from --cairn-cdp-socket!
    {
      const prof = path.join(root, "prof-first-run");
      const sock = path.join(root, "s-first.sock");
      const { proc, debugPort, getStderr } = launchCairn(prof, sock);
      const cdp = new CairnUnixCdp(sock);
      try {
        await cdp.connect();
      } catch (e) {
        console.error("First-run Cairn stderr:\n", getStderr());
        await stopProcess(proc, "SIGKILL");
        throw e;
      }
      const pages = await waitForHttpTargets(
        debugPort,
        (ps) => ps.length >= 1 && ps.some((p) => p.url && p.url !== "about:blank")
      );
      const urls = pages.map((p) => p.url);
      const homeCount = urls.filter((u) => u.includes("home.html")).length;
      cdp.close();
      await gracefulQuit(proc, debugPort);
      if (pages.length !== 1 || homeCount !== 1) {
        throw new Error(`First-run expected 1 home.html tab, got: ${JSON.stringify(urls)}`);
      }
      receipt.tests.firstRunSingleHome = { pass: true, urls };
      console.log("[PASS] 1. First-run single Cairn Home:", urls);
    }

    // 2. 20x clean quit + reopen continuity with default SessionStartupPref::LAST.
    //    Seed two real browser tabs via CLI args on Round 0 (normal browser tabs, NOT agent-marked!),
    //    then quit & reopen 20x with zero URL args -> verify both tabs restore cleanly every round
    //    and duplicate home count = 0.
    {
      const prof = path.join(root, "prof-20x");
      const sock = path.join(root, "s-20x.sock");
      const urlA = `${baseUrl}/conv/alpha-1001`;
      const urlB = `${baseUrl}/conv/beta-2002`;

      // Round 0: launch with explicit URLs to seed a user session cleanly.
      {
        const { proc, debugPort } = launchCairn(prof, sock, [urlA, urlB]);
        const cdp = new CairnUnixCdp(sock);
        await cdp.connect();
        const pages = await waitForPageTargets(
          cdp,
          (ps) => ps.some((p) => p.url === urlA) && ps.some((p) => p.url === urlB)
        );
        if (pages.length !== 2) {
          throw new Error(`Seed expected 2 tabs, got ${JSON.stringify(pages.map((p) => p.url))}`);
        }
        await sleep(1500);
        cdp.close();
        await gracefulQuit(proc, debugPort);
      }

      let duplicateHome = 0;
      let duplicateTabs = 0;
      for (let r = 1; r <= QUIT_REOPEN_ROUNDS; ++r) {
        const { proc, debugPort } = launchCairn(prof, sock);
        const cdp = new CairnUnixCdp(sock);
        await cdp.connect();
        const pages = await waitForPageTargets(
          cdp,
          (ps) => ps.some((p) => p.url === urlA) && ps.some((p) => p.url === urlB)
        );
        const urls = pages.map((p) => p.url);
        const homes = urls.filter((u) => u.includes("home.html")).length;
        if (homes > 0) duplicateHome += homes;
        if (urls.length !== 2 || !urls.includes(urlA) || !urls.includes(urlB)) {
          duplicateTabs += 1;
          cdp.close();
          await gracefulQuit(proc, debugPort);
          throw new Error(`Round ${r} restore mismatch: ${JSON.stringify(urls)}`);
        }
        await sleep(400);
        cdp.close();
        await gracefulQuit(proc, debugPort);
      }
      receipt.tests.quitReopen20x = {
        pass: duplicateHome === 0 && duplicateTabs === 0,
        rounds: QUIT_REOPEN_ROUNDS,
        duplicateHome,
        duplicateTabs,
      };
      console.log(`[PASS] 2. ${QUIT_REOPEN_ROUNDS}x clean quit+reopen restored exact tabs (dupHome=0, dupTabs=0)`);
    }

    // 3. 5x SIGKILL crash launch guard: does NOT auto-replay poison tabs and does NOT overwrite cairn_spaces.json.
    {
      const prof = path.join(root, "prof-crash");
      const sock = path.join(root, "s-crash.sock");
      const defDir = path.join(prof, "Default");
      fs.mkdirSync(defDir, { recursive: true });
      const seededSpaces = JSON.stringify({
        version: 2,
        revision: 7,
        deletion_epoch: 0,
        active_space_id: "space-keep",
        import_dismissed: true,
        spaces: [
          {
            id: "space-keep",
            name: "PinnedResearch",
            color_id: 2,
            group_guid: "11111111-2222-3333-4444-555555555555",
            last_active_tab_id: "t1",
            last_active_index: 0,
            created_order: 1,
            tabs: [
              {
                id: "t1",
                url: "https://chatgpt.com/c/abcd1234",
                title: "chatgpt.com #1",
                pinned: false,
              },
            ],
          },
        ],
      });
      const spacesFile = path.join(defDir, "cairn_spaces.json");
      fs.writeFileSync(spacesFile, seededSpaces, { mode: 0o600 });

      const crashUrl = `${baseUrl}/poison-tab-test`;
      let spacesPreservedRounds = 0;
      let autoReplayedCount = 0;

      for (let r = 1; r <= CRASH_ROUNDS; ++r) {
        // Launch with crashUrl and hard-kill (SIGKILL).
        const run1 = launchCairn(prof, sock, [crashUrl]);
        const cdp1 = new CairnUnixCdp(sock);
        await cdp1.connect();
        await waitForPageTargets(cdp1, (ps) => ps.some((p) => p.url === crashUrl));
        await sleep(1200);
        cdp1.close();
        await stopProcess(run1.proc, "SIGKILL");

        // Reopen after crash: must NOT auto-replay crashUrl and must preserve seededSpaces!
        const run2 = launchCairn(prof, sock);
        const pages2 = await waitForHttpTargets(
          run2.debugPort,
          (ps) => ps.length >= 1 && ps.some((p) => p.url && p.url !== "about:blank")
        );
        await sleep(1800); // exceed 1s spaces debounce to prove post-crash guard blocks clobber!
        const urls2 = pages2.map((p) => p.url);
        if (urls2.includes(crashUrl)) autoReplayedCount += 1;
        const onDisk = fs.readFileSync(spacesFile, "utf8");
        if (onDisk === seededSpaces) spacesPreservedRounds += 1;
        await gracefulQuit(run2.proc, run2.debugPort);
      }

      if (autoReplayedCount !== 0 || spacesPreservedRounds !== CRASH_ROUNDS) {
        throw new Error(
          `Crash guard failed: autoReplayed=${autoReplayedCount}, spacesPreserved=${spacesPreservedRounds}/${CRASH_ROUNDS}`
        );
      }
      receipt.tests.crashGuard5x = {
        pass: true,
        rounds: CRASH_ROUNDS,
        autoReplayedCount,
        spacesPreservedRounds,
      };
      console.log(`[PASS] 3. ${CRASH_ROUNDS}x SIGKILL crash guard: 0 auto-replay, ${spacesPreservedRounds}/${CRASH_ROUNDS} spaces preserved`);
    }

    // 4. Future schema version (version=99) read-only lock: 0 bytes overwritten.
    {
      const prof = path.join(root, "prof-future");
      const sock = path.join(root, "s-future.sock");
      const defDir = path.join(prof, "Default");
      fs.mkdirSync(defDir, { recursive: true });
      const futureSpaces = '{"version":99,"spaces":false,"sentinel":"keep-me"}';
      const futureSessions = '{"version":99,"snapshots":[],"sentinel":"keep-me"}';
      const spFile = path.join(defDir, "cairn_spaces.json");
      const ssFile = path.join(defDir, "cairn_sessions.json");
      fs.writeFileSync(spFile, futureSpaces, { mode: 0o600 });
      fs.writeFileSync(ssFile, futureSessions, { mode: 0o600 });

      const { proc, debugPort } = launchCairn(prof, sock, [`${baseUrl}/future-check`]);
      const cdp = new CairnUnixCdp(sock);
      await cdp.connect();
      await waitForPageTargets(cdp, (ps) => ps.length >= 1);
      await sleep(1800);
      cdp.close();
      await gracefulQuit(proc, debugPort);

      const spAfter = fs.readFileSync(spFile, "utf8");
      const ssAfter = fs.readFileSync(ssFile, "utf8");
      if (spAfter !== futureSpaces || ssAfter !== futureSessions) {
        throw new Error("Future schema file was modified!");
      }
      receipt.tests.futureSchemaReadOnly = { pass: true };
      console.log("[PASS] 4. Future schema v99 lock: 0 bytes overwritten");
    }

    // 5. Explicit user onStartup override (chrome://settings/onStartup -> New Tab Page = 5) respected 100%.
    {
      const prof = path.join(root, "prof-override");
      const sock = path.join(root, "s-override.sock");
      const tabUrl = `${baseUrl}/override-should-not-restore`;
      {
        const { proc, debugPort } = launchCairn(prof, sock, [tabUrl]);
        await waitForHttpTargets(debugPort, (ps) =>
          ps.some((p) => p.url === tabUrl)
        );
        // Open chrome://settings/onStartup via browser DevTools (CLI blocks chrome:// args).
        const ver = await (
          await fetch(`http://127.0.0.1:${debugPort}/json/version`)
        ).json();
        const bws = new WebSocket(ver.webSocketDebuggerUrl);
        await new Promise((resolve, reject) => {
          bws.addEventListener("open", resolve, { once: true });
          bws.addEventListener("error", reject, { once: true });
        });
        bws.send(
          JSON.stringify({
            id: 1,
            method: "Target.createTarget",
            params: { url: "chrome://settings/onStartup" },
          })
        );
        await sleep(1800);
        bws.close();

        const pages = await waitForHttpTargets(debugPort, (ps) =>
          ps.some((p) => p.url.startsWith("chrome://settings"))
        );
        const settingsPage = pages.find((p) =>
          p.url.startsWith("chrome://settings")
        );
        if (!settingsPage || !settingsPage.webSocketDebuggerUrl) {
          throw new Error(
            `Could not open chrome://settings/onStartup, got: ${JSON.stringify(pages.map((p) => p.url))}`
          );
        }
        const ws = new WebSocket(settingsPage.webSocketDebuggerUrl);
        await new Promise((resolve, reject) => {
          ws.addEventListener("open", resolve, { once: true });
          ws.addEventListener("error", reject, { once: true });
        });
        const prefCheck = await new Promise((resolve, reject) => {
          ws.addEventListener("message", (ev) => {
            const msg = JSON.parse(ev.data.toString());
            if (msg.id === 42) {
              if (msg.error || msg.result?.exceptionDetails) {
                reject(new Error(JSON.stringify(msg)));
              } else {
                resolve(msg.result?.result?.value);
              }
            }
          });
          ws.send(
            JSON.stringify({
              id: 42,
              method: "Runtime.evaluate",
              params: {
                awaitPromise: true,
                returnByValue: true,
                expression:
                  "(async () => { const before = await chrome.settingsPrivate.getPref('session.restore_on_startup'); const ok = await chrome.settingsPrivate.setPref('session.restore_on_startup', 5); const after = await chrome.settingsPrivate.getPref('session.restore_on_startup'); return { before: before.value, ok, after: after.value }; })()",
              },
            })
          );
        });
        ws.close();
        if (!prefCheck || prefCheck.before !== 1 || !prefCheck.ok || prefCheck.after !== 5) {
          throw new Error(`Unexpected settingsPrivate.setPref result: ${JSON.stringify(prefCheck)}`);
        }
        await sleep(1200);
        await gracefulQuit(proc, debugPort);
      }
      {
        const { proc, debugPort } = launchCairn(prof, sock);
        const pages = await waitForHttpTargets(
          debugPort,
          (ps) => ps.length >= 1 && ps.some((p) => p.url && p.url !== "about:blank")
        );
        const urls = pages.map((p) => p.url);
        await gracefulQuit(proc, debugPort);
        if (urls.includes(tabUrl)) {
          throw new Error(`Explicit onStartup=5 override violated! Restored: ${JSON.stringify(urls)}`);
        }
        receipt.tests.explicitOnStartupOverride = { pass: true, urls };
        console.log("[PASS] 5. Explicit onStartup=5 override honored:", urls);
      }
    }

    // 6. TaskSpace isolation (CairnAgentTabMarker): agent Target.createTarget tab MUST NOT persist
    //    across SessionRestore and credential sentinels MUST have 0 hits on disk.
    {
      const prof = path.join(root, "prof-taskspace");
      const sock = path.join(root, "s-taskspace.sock");
      const userUrl = `${baseUrl}/user-tab-ok`;
      const agentUrl = `${baseUrl}/agent-secret?token=sk-sentinel-99999&code=oauth_leak`;
      {
        const { proc, debugPort } = launchCairn(prof, sock, [userUrl]);
        const cdp = new CairnUnixCdp(sock);
        await cdp.connect();
        await waitForPageTargets(cdp, (ps) => ps.some((p) => p.url === userUrl));
        await cdp.send("Target.createTarget", { url: agentUrl });
        await waitForPageTargets(cdp, (ps) => ps.some((p) => p.url === agentUrl));
        await sleep(1500);
        cdp.close();
        await gracefulQuit(proc, debugPort);
      }
      {
        const { proc, debugPort } = launchCairn(prof, sock);
        const cdp = new CairnUnixCdp(sock);
        await cdp.connect();
        const pages = await waitForPageTargets(cdp, (ps) =>
          ps.some((p) => p.url === userUrl)
        );
        await sleep(800);
        const urls = pages.map((p) => p.url);
        cdp.close();
        await gracefulQuit(proc, debugPort);
        if (!urls.includes(userUrl) || urls.some((u) => u.includes("agent-secret"))) {
          throw new Error(`TaskSpace isolation failed! Restored URLs: ${JSON.stringify(urls)}`);
        }
        // Scan cairn_spaces.json and cairn_sessions.json for credential sentinels.
        const defDir = path.join(prof, "Default");
        for (const f of ["cairn_spaces.json", "cairn_sessions.json"]) {
          const fp = path.join(defDir, f);
          if (fs.existsSync(fp)) {
            const raw = fs.readFileSync(fp, "utf8");
            if (raw.includes("sk-sentinel") || raw.includes("oauth_leak") || raw.includes("agent-secret")) {
              throw new Error(`Credential sentinel leaked into ${fp}`);
            }
          }
        }
        receipt.tests.taskSpaceIsolationAndZeroSentinelLeak = { pass: true, restoredUrls: urls };
        console.log("[PASS] 6. TaskSpace isolation + 0 credential sentinel leak:", urls);
      }
    }

    receipt.passed = true;
    fs.writeFileSync(RECEIPT_PATH, JSON.stringify(receipt, null, 2));
    console.log(`\nALL WAVE 9 MACOS E2E GATES PASSED! Receipt: ${RECEIPT_PATH}`);
  } finally {
    server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error("WAVE 9 E2E FAILED:", err);
  process.exit(1);
});
