// Real-Chrome 152 E2E verifier for Phase 1 Pluggable Engine SPI:
// Phase A (Same-page `act` escalation):
//   1. FastHttpDomEngine loads `/form-hybrid` with `HttpOnly` cookie.
//   2. Fills `#org-name` ("Cairn Robotics") and `#api-token` (password, verifies `isSensitive: true`).
//   3. Stages origin `localStorage` (`cairn_jwt`), asserts `sanitizeBundleForLog` leaks zero secrets.
//   4. Calls `page.act({ kind: "click", target: "#js-submit" })` -> Tier-0 triggers `js_hydration_required`.
//   5. HybridEngineRouter automatically escalates to real Chrome 152 (`chrome-cdp`) preserving `page.id`,
//      verifying `HttpOnly` cookie continuity, zero-microsecond pre-JS `localStorage`, native setter
//      controlled-input draft replay (`_valueTracker`), and replayed button click side-effect!
// Phase B (`navigate` SPA-shell escalation):
//   6. Fresh Tier-0 page navigates to `/spa-target` (empty `#root` React bundle) -> auto-escalates
//      during `navigate()` into real Chrome 152 and renders live SPA content.

import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const scriptsDir = dirname(fileURLToPath(import.meta.url));
const pkgDir = resolve(scriptsDir, "..");
const cliPath = join(pkgDir, "dist/out/index.js");

function startLocalServer() {
  const server = createServer((req, res) => {
    const url = (req.url || "/").split("?")[0];
    const hasCookie = String(req.headers.cookie || "").includes(
      "cairn_tier0_sid=hydrated_secret_42",
    );

    if (url === "/form-hybrid") {
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Set-Cookie":
          "cairn_tier0_sid=hydrated_secret_42; Path=/; HttpOnly; SameSite=Lax",
      });
      res.end(`<!doctype html><html><head><title>Cairn Hybrid Form</title></head><body>
        <main>
          <h1>Cairn Account Onboarding</h1>
          <form id="onboarding-form">
            <label for="org-name">Organization</label>
            <input id="org-name" name="orgName" type="text" />
            <label for="api-token">Password</label>
            <input id="api-token" name="password" type="password" />
            <button id="js-submit" type="button">Continue</button>
          </form>
          <div id="hydrated-echo"></div>
          <div id="submit-status"></div>
        </main>
        <script type="module">
          window.__EARLY_TOKEN__ = window.localStorage.getItem("cairn_jwt");
          window.__SERVER_SAW_COOKIE__ = ${JSON.stringify(hasCookie)};
          const input = document.getElementById("org-name");
          let trackedValue = "";
          input._valueTracker = {
            getValue: () => trackedValue,
            setValue: (v) => { trackedValue = String(v); },
          };
          input.addEventListener("input", () => {
            document.getElementById("hydrated-echo").textContent = "echo:" + input.value;
          });
          document.getElementById("js-submit").addEventListener("click", () => {
            document.getElementById("submit-status").textContent = "submitted:" + input.value;
          });
        </script>
      </body></html>`);
      return;
    }

    if (url === "/spa-target") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><head><title>Cairn SPA Shell</title></head><body>
        <div id="root"></div>
        <script type="module">
          document.getElementById("root").innerHTML = '<h1>Hydrated SPA Ready</h1><button id="spa-cta">Launch</button>';
        </script>
      </body></html>`);
      return;
    }

    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("not found");
  });

  return new Promise((resolveStart) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolveStart({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

function runCli(code, { env, args = ["nodejs"], timeoutMs = 90_000 } = {}) {
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    child.on("close", (status) => {
      clearTimeout(timer);
      resolvePromise({
        ok: status === 0 && !timedOut,
        code: status,
        stdout,
        stderr: timedOut ? `${stderr}\n[engine-e2e] timed out` : stderr,
      });
    });
    child.stdin.end(code);
  });
}

function buildE2eScript(baseUrl, engineModuleUrl) {
  return `
const { default: assert } = await import("node:assert/strict");
const { createDefaultEngineRouter, sanitizeBundleForLog } = await import(${JSON.stringify(engineModuleUrl)});

const router = createDefaultEngineRouter({
  fastHttp: { allowLoopback: true },
});
const ctx = await router.createContext("e2e-escalation-space", { isolation: "shared" });

// --- Phase A: Same-page act escalation with HttpOnly cookie + pre-JS storage + controlled draft ---
const pageA = await ctx.newPage();
const initialPageId = pageA.id;

const nav1 = await pageA.navigate(${JSON.stringify(`${baseUrl}/form-hybrid`)});
assert.equal(nav1.engine, "fast-http");
assert.equal(pageA.engineKind, "fast-http");

const snap1 = await pageA.snapshot({ mode: "interactive" });
assert.match(snap1.text, /Organization|orgName/);

await pageA.act({ kind: "fill", target: "#org-name", value: "Cairn Robotics" });
await pageA.act({ kind: "fill", target: "#api-token", value: "SuperSecretPass!" });

const bundle = await pageA.dehydrate();
const orgDraft = bundle.ephemeralDomDraft.dirtyInputs.find((d) => d.stableAnchor.id === "org-name");
const passDraft = bundle.ephemeralDomDraft.dirtyInputs.find((d) => d.stableAnchor.id === "api-token");
assert.equal(orgDraft?.value, "Cairn Robotics");
assert.equal(passDraft?.isSensitive, true);

const hydratedBundle = {
  ...bundle,
  storage: {
    version: 1,
    origins: [
      {
        origin: ${JSON.stringify(baseUrl)},
        localStorage: [{ name: "cairn_jwt", value: "jwt_header_payload_sig" }],
      },
    ],
  },
};
await pageA.hydrate(hydratedBundle);

const sanitized = sanitizeBundleForLog(hydratedBundle);
const serializedSanitized = JSON.stringify(sanitized);
assert.equal(serializedSanitized.includes("hydrated_secret_42"), false);
assert.equal(serializedSanitized.includes("SuperSecretPass!"), false);
assert.equal(serializedSanitized.includes("jwt_header_payload_sig"), false);

// Clicking JS button triggers Tier-0 -> real Chrome 152 escalation on same page + replays click!
const actOutcome = await pageA.act({ kind: "click", target: "#js-submit" });
assert.equal(actOutcome.ok, true, "Replayed click after escalation must succeed");
assert.equal(pageA.engineKind, "chrome-cdp");
assert.equal(pageA.id, initialPageId);

const domProofA = await pageA.evaluate(() => ({
  url: location.href,
  earlyToken: window.__EARLY_TOKEN__,
  serverSawCookie: window.__SERVER_SAW_COOKIE__,
  inputVal: document.getElementById("org-name")?.value || null,
  echoText: document.getElementById("hydrated-echo")?.textContent || null,
  submitStatus: document.getElementById("submit-status")?.textContent || null,
}));

assert.equal(domProofA.serverSawCookie, true, "HttpOnly cookie must arrive on Chrome navigation request");
assert.equal(domProofA.earlyToken, "jwt_header_payload_sig", "Pre-JS localStorage must exist before module runs");
assert.equal(domProofA.inputVal, "Cairn Robotics", "Dirty form draft must replay into Chrome DOM");
assert.equal(domProofA.echoText, "echo:Cairn Robotics", "Controlled input listener must fire on replay");
assert.equal(domProofA.submitStatus, "submitted:Cairn Robotics", "Click replay must observe hydrated value");

// --- Phase B: Empty React #root navigate escalation ---
const pageB = await ctx.newPage();
const nav2 = await pageB.navigate(${JSON.stringify(`${baseUrl}/spa-target`)});
assert.equal(pageB.engineKind, "chrome-cdp");
assert.equal(nav2.engine, "chrome-cdp");
const snapB = await pageB.snapshot({ mode: "interactive" });
assert.match(snapB.text, /Launch/);

const telemetry = router.getTelemetry();
assert.equal(telemetry.escalatedCount, 2);

await ctx.close();
await router.dispose();

console.log(JSON.stringify({
  ok: true,
  phaseA: {
    initialEngine: nav1.engine,
    finalEngine: pageA.engineKind,
    samePageId: pageA.id === initialPageId,
    domProof: domProofA,
  },
  phaseB: {
    finalEngine: pageB.engineKind,
    spaButtonFound: /Launch/.test(snapB.text),
  },
  telemetry,
}, null, 2));
`;
}

async function main() {
  const srv = await startLocalServer();
  const stateDir = await mkdtemp(join(tmpdir(), "cairn-engine-e2e-"));
  const env = {
    ...process.env,
    EGO_LINUX: "1",
    EGO_LINUX_HEADLESS: "1",
    EGO_LINUX_STATE_DIR: join(stateDir, "linux"),
    CAIRN_LINUX_STATE_DIR: join(stateDir, "linux"),
    CAIRN_LINUX_HEADLESS: "1",
    EGO_BROWSER_STATE_DIR: join(stateDir, "state"),
    EGO_BROWSER_AGENT_WORKSPACE: join(stateDir, "workspace"),
    EGO_CHROME_PROXY: "http://127.0.0.1:9",
    EGO_CHROME_PROXY_BYPASS: "127.0.0.1,localhost",
  };
  const engineUrl = pathToFileURL(
    join(pkgDir, "dist/src/engine/index.js"),
  ).href;

  try {
    const res = await runCli(buildE2eScript(srv.baseUrl, engineUrl), { env });
    if (!res.ok) {
      console.error("STDOUT:\n", res.stdout);
      console.error("STDERR:\n", res.stderr);
      process.exitCode = 1;
      return;
    }
    console.log(res.stdout.trim());
  } finally {
    await runCli("", { env, args: ["stop"], timeoutMs: 15_000 }).catch(
      () => {},
    );
    await srv.close();
    await rm(stateDir, { recursive: true, force: true }).catch(() => {});
  }
}

await main();
