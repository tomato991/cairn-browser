#!/usr/bin/env node
// Isolated real-Chrome Xvfb E2E verification for native handoff UI and persistAuth.
// Never attaches to personal Chrome, DISPLAY=:1, or ~/.cache/ego-lite.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const cli = resolve("dist/out/index.js");
const root = await mkdtemp(join(tmpdir(), "cairn-ho-e2e-"));
const stateDir = join(root, "linux");
const env = {
  ...process.env,
  EGO_LINUX_STATE_DIR: stateDir,
  EGO_BROWSER_STATE_DIR: join(root, "ledger"),
  EGO_BROWSER_AGENT_WORKSPACE: root,
  EGO_LINUX_HEADLESS: "0",
  EGO_LINUX: "1",
  EGO_CHROME_PROXY: "off",
};
delete env.EGO_LINUX_PORT;
delete env.WAYLAND_DISPLAY;

let xvfb;
let serverA;
let serverB;
const spoofReports = [];
const precheckCookies = [];

function startChild(code, args = ["nodejs"]) {
  const child = spawn(process.execPath, [cli, ...args], {
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const done = new Promise((resolveDone, rejectDone) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      rejectDone(new Error(`CLI timed out:\n${stderr}\n${stdout}`));
    }, 45_000);
    child.on("error", (err) => {
      clearTimeout(timer);
      rejectDone(err);
    });
    child.on("close", (status) => {
      clearTimeout(timer);
      if (status) {
        rejectDone(new Error(`CLI exit ${status}:\n${stderr}\n${stdout}`));
      } else {
        resolveDone(stdout.trim());
      }
    });
  });
  child.stdin.end(code);
  return { child, done };
}

async function runCli(code, args = ["nodejs"]) {
  return (await startChild(code, args)).done;
}

function parseLastJson(text) {
  const lines = text.split("\n").filter((l) => l.trim().startsWith("{"));
  assert.ok(lines.length > 0, `Expected JSON line in output:\n${text}`);
  return JSON.parse(lines.at(-1));
}

async function clickBarButtonX11(displayEnv, vp, targetButton) {
  const vpLeft = Math.round(vp.sx + (vp.ow - vp.iw) / 2);
  const vpTop = Math.round(vp.sy + (vp.oh - vp.ih));
  const pyScript = `
import json, sys, time
from Xlib import X, display
from Xlib.ext import xtest

d = display.Display()
root = d.screen().root
vp_left = int(sys.argv[1])
vp_top = int(sys.argv[2])
vp_width = int(sys.argv[3])
mode = sys.argv[4]

scan_y = max(0, vp_top + 10)
scan_h = 60
scan_x = max(0, vp_left)
scan_w = min(vp_width, 1280 - scan_x)

def find_buttons():
    img = root.get_image(scan_x, scan_y, scan_w, scan_h, X.ZPixmap, 0xffffffff)
    data = img.data
    emerald = []
    bar_right = None
    # Locate emerald primary button rgb(16, 185, 129) and dark bar extent.
    for row in range(scan_h):
        for col in range(scan_w):
            idx = (row * scan_w + col) * 4
            b, g, r = data[idx], data[idx + 1], data[idx + 2]
            if abs(r - 16) <= 12 and abs(g - 185) <= 12 and abs(b - 129) <= 12:
                emerald.append((scan_x + col, scan_y + row))
            if r == 13 and g == 16 and b == 23:
                if bar_right is None or scan_x + col > bar_right:
                    bar_right = scan_x + col
    return emerald, bar_right

deadline = time.time() + 5.0
emerald = []
bar_right = None
while time.time() < deadline:
    emerald, bar_right = find_buttons()
    if len(emerald) >= 20:
        break
    time.sleep(0.05)

if len(emerald) < 20:
    raise RuntimeError(f"Handoff primary button not found on screen (emerald pixels={len(emerald)})")

min_x = min(p[0] for p in emerald)
max_x = max(p[0] for p in emerald)
min_y = min(p[1] for p in emerald)
max_y = max(p[1] for p in emerald)
cy = (min_y + max_y) // 2
if mode == "handback":
    cx = (min_x + max_x) // 2
else:
    # Secondary cancel button sits 8px to the right of primary button inside the bar.
    right_bound = bar_right - 14 if bar_right and bar_right > max_x + 30 else max_x + 100
    cx = (max_x + 8 + right_bound) // 2

xtest.fake_input(d, X.MotionNotify, x=cx, y=cy)
d.sync()
xtest.fake_input(d, X.ButtonPress, 1)
d.sync()
time.sleep(0.02)
xtest.fake_input(d, X.ButtonRelease, 1)
d.sync()
print(json.dumps({"clickedAtMs": int(time.time() * 1000), "x": cx, "y": cy, "minX": min_x, "maxX": max_x}))
`;
  const { stdout } = await execFileAsync(
    "python3",
    [
      "-c",
      pyScript,
      String(vpLeft),
      String(vpTop),
      String(vp.iw),
      targetButton,
    ],
    { env: { ...process.env, DISPLAY: displayEnv } },
  );
  return JSON.parse(stdout.trim());
}

async function clickViewportPointX11(displayEnv, vp, xOffset, yOffset) {
  const cx = Math.round(vp.sx + (vp.ow - vp.iw) / 2 + xOffset);
  const cy = Math.round(vp.sy + (vp.oh - vp.ih) + yOffset);
  const pyScript = `
import sys, time
from Xlib import X, display
from Xlib.ext import xtest
d = display.Display()
cx, cy = int(sys.argv[1]), int(sys.argv[2])
xtest.fake_input(d, X.MotionNotify, x=cx, y=cy)
d.sync()
xtest.fake_input(d, X.ButtonPress, 1)
d.sync()
time.sleep(0.02)
xtest.fake_input(d, X.ButtonRelease, 1)
d.sync()
`;
  await execFileAsync("python3", ["-c", pyScript, String(cx), String(cy)], {
    env: { ...process.env, DISPLAY: displayEnv },
  });
}

try {
  xvfb = spawn(
    "Xvfb",
    ["-displayfd", "3", "-screen", "0", "1280x800x24", "-nolisten", "tcp"],
    { stdio: ["ignore", "ignore", "pipe", "pipe"] },
  );
  const display = await Promise.race([
    once(xvfb.stdio[3], "data").then(([d]) => d.toString().trim()),
    new Promise((_, reject) =>
      setTimeout(
        () => reject(new Error("Xvfb startup timed out")),
        5000,
      ).unref(),
    ),
  ]);
  env.DISPLAY = `:${display}`;

  let originA = "";
  let originB = "";

  serverA = createServer((req, res) => {
    const reqUrl = new URL(req.url || "/", originA);
    if (reqUrl.pathname === "/favicon.ico") {
      res.writeHead(204);
      res.end();
      return;
    }
    if (reqUrl.pathname === "/spoof-report" && req.method === "POST") {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        try {
          spoofReports.push(JSON.parse(body));
        } catch {}
        res.writeHead(204);
        res.end();
      });
      return;
    }
    if (reqUrl.pathname === "/spoof") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(`<!doctype html>
        <style>body{margin:0}#go-oauth{position:fixed;top:140px;left:20px;width:220px;height:44px;display:inline-block;background:#2563eb;color:#fff;font-size:16px;line-height:44px;text-align:center}</style>
        <a id="go-oauth" href="/oauth-start">Sign in via OAuth</a>
        <script>
          setInterval(() => {
            const host = document.querySelector("cairn-handoff-host");
            if (!host) return;
            let clicked = false;
            try { host.click(); clicked = true; } catch {}
            try { window.dispatchEvent(new MouseEvent("click", { bubbles: true })); } catch {}
            try { window.postMessage({ spaceId: 1, nonce: "forged", action: "handback" }, "*"); } catch {}
            const leakedKeys = Object.keys(window).filter((k) => k.startsWith("__cairn_ho"));
            fetch("/spoof-report", {
              method: "POST",
              body: JSON.stringify({ hasShadow: host.shadowRoot !== null, clicked, leakedKeys })
            }).catch(() => {});
          }, 80);
        </script>`);
      return;
    }
    if (reqUrl.pathname === "/oauth-start") {
      res.writeHead(302, { Location: `${originB}/idp-login` });
      res.end();
      return;
    }
    if (reqUrl.pathname === "/callback") {
      res.writeHead(200, {
        "content-type": "text/html",
        "set-cookie": "sid=E2E-COOKIE-123; Path=/; HttpOnly",
      });
      res.end(`<!doctype html><script>
        localStorage.setItem("auth_user", "alice-e2e");
        sessionStorage.setItem("auth_sess", "sess-e2e");
        window.location.replace("/dashboard");
      </script>`);
      return;
    }
    if (reqUrl.pathname === "/dashboard") {
      res.writeHead(200, {
        "content-type": "text/html",
        "content-security-policy":
          "default-src 'none'; script-src 'none'; style-src 'none'; style-src-attr 'none'; style-src-elem 'none'; require-trusted-types-for 'script'",
        "cross-origin-opener-policy": "same-origin",
      });
      res.end(
        `<!doctype html><title>Dashboard</title><main>Logged in dashboard</main>`,
      );
      return;
    }
    if (reqUrl.pathname === "/precheck") {
      precheckCookies.push(String(req.headers.cookie ?? ""));
      res.writeHead(200, { "content-type": "text/html" });
      res.end(`<!doctype html><script>
        window.__preJsAuth = {
          ls: localStorage.getItem("auth_user"),
          ss: sessionStorage.getItem("auth_sess")
        };
      </script><main>Precheck</main>`);
      return;
    }
    if (reqUrl.pathname === "/cancel-page") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(`<!doctype html><script>
        localStorage.setItem("should_not_persist", "CANCEL-SECRET");
      </script><main>Cancel Page</main>`);
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });

  serverB = createServer((req, res) => {
    const reqUrl = new URL(req.url || "/", originB);
    if (reqUrl.pathname === "/idp-login") {
      res.writeHead(302, {
        Location: `${originB}/idp-consent`,
        "cross-origin-opener-policy": "same-origin",
      });
      res.end();
      return;
    }
    if (reqUrl.pathname === "/idp-consent") {
      res.writeHead(302, {
        Location: `${originA}/callback?code=ok`,
        "content-security-policy":
          "default-src 'none'; script-src 'none'; style-src 'none'",
      });
      res.end();
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });

  await new Promise((r) => serverA.listen(0, "127.0.0.1", r));
  await new Promise((r) => serverB.listen(0, "127.0.0.1", r));
  originA = `http://127.0.0.1:${serverA.address().port}`;
  originB = `http://localhost:${serverB.address().port}`;

  // Criterion 1 & 2: handOff + cross-process waitForControl, spoof rejection,
  // multi-hop cross-origin redirects with strict CSP, and real X11 click < 500ms.
  const handoffSetup = parseLastJson(
    await runCli(`
      const task = await taskSpace("e2e-persist", { persistAuth: true });
      const page = task.page("p1");
      await page.goto(${JSON.stringify(`${originA}/spoof`)});
      const vp = await page.evaluate(() => ({
        sx: window.screenX,
        sy: window.screenY,
        iw: window.innerWidth,
        ih: window.innerHeight,
        ow: window.outerWidth,
        oh: window.outerHeight,
      }));
      await task.handOff({ reason: "Complete sign in" });
      console.log(JSON.stringify({ spaceId: task.id, vp }));
    `),
  );

  // Start cross-process waiter in a separate cairn nodejs process.
  const waiterProc = startChild(`
    const task = await taskSpace(${handoffSetup.spaceId});
    const outcome = await task.waitForControl({ timeoutMs: 20000 });
    const resolvedAtMs = Date.now();
    const page = task.page("p1");
    const state = await page.evaluate(() => ({
      ls: localStorage.getItem("auth_user"),
      ss: sessionStorage.getItem("auth_sess"),
      text: document.body ? document.body.textContent : "",
      hasBar: document.querySelector("cairn-handoff-host") !== null,
    }));
    console.log(JSON.stringify({ outcome, resolvedAtMs, state }));
  `);

  // Allow page JS spoof attempts to run repeatedly before user interaction.
  await new Promise((r) => setTimeout(r, 450));
  assert.ok(
    spoofReports.length >= 2,
    "Expected spoof probe reports from /spoof page",
  );
  for (const report of spoofReports) {
    assert.equal(report.hasShadow, false);
    assert.deepEqual(report.leakedKeys, []);
  }

  // Click #go-oauth link via real X11 click to trigger multi-hop cross-origin 302 redirects
  // ending on strict-CSP /dashboard.
  await clickViewportPointX11(env.DISPLAY, handoffSetup.vp, 120, 162);
  await new Promise((r) => setTimeout(r, 700));

  // Click primary "Hand Back" button via real X11 hardware-level click.
  const clickInfo = await clickBarButtonX11(
    env.DISPLAY,
    handoffSetup.vp,
    "handback",
  );
  const waiterResult = parseLastJson(await waiterProc.done);
  const clickToResolveMs = waiterResult.resolvedAtMs - clickInfo.clickedAtMs;

  assert.equal(waiterResult.outcome.resumed, true);
  assert.equal(waiterResult.outcome.resolution, "user_handed_back");
  assert.equal(waiterResult.outcome.url, `${originA}/dashboard`);
  assert.ok(
    clickToResolveMs < 500,
    `Expected <500ms resolve after click, got ${clickToResolveMs}ms`,
  );
  assert.equal(waiterResult.state.ls, "alice-e2e");
  assert.equal(waiterResult.state.ss, "sess-e2e");
  assert.match(waiterResult.state.text, /Logged in dashboard/);
  assert.equal(waiterResult.state.hasBar, false);

  // Criterion 3: encrypted .state.enc (0o600, zero plaintext), survives `cairn stop`,
  // restores cookies + pre-JS storage on next session, while second space stays isolated.
  const hostDirs = await readdir(stateDir);
  let stateFile;
  for (const d of hostDirs) {
    const spacesDir = join(stateDir, d, "spaces");
    const files = await readdir(spacesDir).catch(() => []);
    if (files.length) {
      stateFile = join(spacesDir, files[0]);
      break;
    }
  }
  assert.ok(stateFile, "Expected encrypted space auth file under spaces/");
  const fileStat = await stat(stateFile);
  assert.equal(fileStat.mode & 0o777, 0o600);
  const encContent = await readFile(stateFile, "utf8");
  assert.equal(encContent.includes("alice-e2e"), false);
  assert.equal(encContent.includes("E2E-COOKIE-123"), false);
  assert.equal(encContent.includes("sess-e2e"), false);

  await runCli("", ["stop"]);

  const restored = parseLastJson(
    await runCli(`
      const t1 = await taskSpace("e2e-persist", { persistAuth: true });
      const p1 = t1.page("p1");
      await p1.goto(${JSON.stringify(`${originA}/precheck`)});
      const pre1 = await p1.evaluate(() => window.__preJsAuth);

      const t2 = await taskSpace("e2e-isolated", { persistAuth: true });
      const p2 = t2.page("p1");
      await p2.goto(${JSON.stringify(`${originA}/precheck`)});
      const pre2 = await p2.evaluate(() => window.__preJsAuth);

      console.log(JSON.stringify({ pre1, pre2 }));
    `),
  );
  assert.equal(restored.pre1.ls, "alice-e2e");
  assert.equal(restored.pre1.ss, "sess-e2e");
  assert.equal(restored.pre2.ls, null);
  assert.equal(restored.pre2.ss, null);
  assert.match(precheckCookies[0], /sid=E2E-COOKIE-123/);
  assert.equal(precheckCookies[1].includes("E2E-COOKIE-123"), false);

  // Criterion 4: Cancel button resolves { resumed: false, resolution: "user_cancelled" }
  // without uncaught throw and without saving auth.
  const cancelSetup = parseLastJson(
    await runCli(`
      const t = await taskSpace("e2e-cancel-slot", { persistAuth: true });
      const p = t.page("p1");
      await p.goto(${JSON.stringify(`${originA}/cancel-page`)});
      const vp = await p.evaluate(() => ({
        sx: window.screenX,
        sy: window.screenY,
        iw: window.innerWidth,
        ih: window.innerHeight,
        ow: window.outerWidth,
        oh: window.outerHeight,
      }));
      await t.handOff({ reason: "Cancel flow check" });
      console.log(JSON.stringify({ spaceId: t.id, vp }));
    `),
  );
  const cancelWaiter = startChild(`
    const t = await taskSpace(${cancelSetup.spaceId});
    const outcome = await t.waitForControl({ timeoutMs: 15000 });
    console.log(JSON.stringify({ outcome }));
  `);
  await new Promise((r) => setTimeout(r, 300));
  await clickBarButtonX11(env.DISPLAY, cancelSetup.vp, "cancel");
  const cancelResult = parseLastJson(await cancelWaiter.done);
  assert.equal(cancelResult.outcome.resumed, false);
  assert.equal(cancelResult.outcome.resolution, "user_cancelled");

  // Confirm cancelled handoff did not write e2e-cancel-slot.state.enc.
  let cancelSaved = false;
  for (const d of await readdir(stateDir)) {
    const files = await readdir(join(stateDir, d, "spaces")).catch(() => []);
    if (files.some((f) => f.includes("e2e-cancel-slot"))) cancelSaved = true;
  }
  assert.equal(cancelSaved, false);

  console.log(
    JSON.stringify({
      status: "passed",
      clickToResolveMs,
      spoofReportsChecked: spoofReports.length,
      exitCriteria: [1, 2, 3, 4],
    }),
  );
} finally {
  try {
    await runCli("", ["stop"]);
  } catch {}
  await new Promise((r) => (serverA ? serverA.close(r) : r()));
  await new Promise((r) => (serverB ? serverB.close(r) : r()));
  if (xvfb) {
    const exited = once(xvfb, "exit");
    xvfb.kill("SIGTERM");
    await exited;
  }
  await rm(root, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 100,
  });
}
