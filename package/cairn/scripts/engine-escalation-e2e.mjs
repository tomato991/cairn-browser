// Real-Chrome 152 E2E verifier for Phase 1 Pluggable Engine SPI:
// 1. Runs Tier-0 FastHttpDomEngine against a local http server (SSR docs + HttpOnly cookie).
// 2. Stages a controlled form draft + origin localStorage, then navigates to an empty React
//    `#root` SPA route requiring JS hydration (`EscalationSentinel`).
// 3. Verifies HybridEngineRouter automatically dehydrates PortableSessionBundle and seamlessly
//    escalates into a real Chrome 152 `ChromeCdpEngine` context, verifying cookie continuity,
//    zero-microsecond pre-JS `localStorage`, and native setter controlled-input draft replay.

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
    if (url === "/docs-step") {
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Set-Cookie":
          "cairn_tier0_sid=hydrated_secret_42; Path=/; HttpOnly; SameSite=Lax",
      });
      res.end(`<!doctype html><html><head><title>Cairn Tier-0 Login Draft</title></head><body>
        <main>
          <h1>Cairn Account Onboarding</h1>
          <form action="/spa-target">
            <label for="org-name">Organization</label>
            <input id="org-name" name="orgName" type="text" />
            <label for="api-token">Password</label>
            <input id="api-token" name="password" type="password" />
            <button type="submit">Continue</button>
          </form>
        </main>
      </body></html>`);
      return;
    }

    if (url === "/spa-target") {
      const hasCookie = String(req.headers.cookie || "").includes(
        "cairn_tier0_sid=hydrated_secret_42",
      );
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><head><title>Cairn SPA Hydrated</title></head><body>
        <div id="root"></div>
        <script type="module">
          // Simulate zero-microsecond pre-JS storage read at module start
          window.__EARLY_TOKEN__ = window.localStorage.getItem("cairn_jwt");
          window.__SERVER_SAW_COOKIE__ = ${JSON.stringify(hasCookie)};
          const root = document.getElementById("root");
          root.innerHTML = '<form><input id="org-name" name="orgName" type="text" /><div id="hydrated-echo"></div></form>';
          const input = document.getElementById("org-name");
          let trackedValue = "";
          // Simulate React _valueTracker behavior checking input events
          input._valueTracker = {
            getValue: () => trackedValue,
            setValue: (v) => { trackedValue = String(v); },
          };
          input.addEventListener("input", () => {
            document.getElementById("hydrated-echo").textContent = "echo:" + input.value;
          });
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
const page = await ctx.newPage();
const initialPageId = page.id;

// Step 1: FastHttpDomEngine loads /docs-step with HttpOnly cookie + drafts controlled inputs
const nav1 = await page.navigate(${JSON.stringify(`${baseUrl}/docs-step`)});
assert.equal(nav1.engine, "fast-http");
assert.equal(page.engineKind, "fast-http");

const snap1 = await page.snapshot({ mode: "interactive" });
assert.match(snap1.text, /Organization|orgName/);

await page.act({ kind: "fill", target: "#org-name", value: "Cairn Robotics" });
await page.act({ kind: "fill", target: "#api-token", value: "SuperSecretPass!" });

// Verify sensitive password draft is masked/flagged before escalation
const bundle = await page.dehydrate();
const orgDraft = bundle.ephemeralDomDraft.dirtyInputs.find((d) => d.stableAnchor.id === "org-name");
const passDraft = bundle.ephemeralDomDraft.dirtyInputs.find((d) => d.stableAnchor.id === "api-token");
assert.equal(orgDraft?.value, "Cairn Robotics");
assert.equal(passDraft?.isSensitive, true);

// Stage pre-JS localStorage token in FastHttp bundle & verify sanitized audit output leaks zero secrets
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
await page.hydrate(hydratedBundle);

const sanitized = sanitizeBundleForLog(hydratedBundle);
const serializedSanitized = JSON.stringify(sanitized);
assert.equal(serializedSanitized.includes("hydrated_secret_42"), false);
assert.equal(serializedSanitized.includes("SuperSecretPass!"), false);
assert.equal(serializedSanitized.includes("jwt_header_payload_sig"), false);

// Step 2: Navigate to /spa-target (empty React #root) -> router auto-escalates to real Chrome 152!
const nav2 = await page.navigate(${JSON.stringify(`${baseUrl}/spa-target`)});
assert.equal(page.engineKind, "chrome-cdp", "Expected automatic escalation to chrome-cdp");
assert.equal(page.id, initialPageId, "Page handle id must stay immutable across escalation");
assert.ok(nav2.engine === "chrome-cdp");

// Verify inside real Chrome 152 DOM: HttpOnly cookie arrived on server, zero-microsecond localStorage ran,
// and controlled input native setter + input event updated #hydrated-echo!
const domProof = await page.evaluate(() => ({
  url: location.href,
  earlyToken: window.__EARLY_TOKEN__,
  serverSawCookie: window.__SERVER_SAW_COOKIE__,
  inputVal: document.getElementById("org-name")?.value || null,
  echoText: document.getElementById("hydrated-echo")?.textContent || null,
}));

assert.equal(domProof.serverSawCookie, true, "HttpOnly cookie must reach Chrome navigation request");
assert.equal(domProof.earlyToken, "jwt_header_payload_sig", "Pre-JS localStorage must exist before module runs");
assert.equal(domProof.inputVal, "Cairn Robotics", "Dirty form draft must replay into Chrome DOM");
assert.equal(domProof.echoText, "echo:Cairn Robotics", "Controlled input event listener must fire on replay");

const telemetry = router.getTelemetry();
assert.equal(telemetry.escalatedCount, 1);
assert.equal(telemetry.escalationHistory.length, 1);

await ctx.close();
await router.dispose();

console.log(JSON.stringify({
  ok: true,
  initialEngine: nav1.engine,
  finalEngine: page.engineKind,
  samePageId: page.id === initialPageId,
  escalationEvent: telemetry.escalationHistory[0],
  domProof,
  telemetry,
}, null, 2));
`;
}

async function main() {
  const srv = await startLocalServer();
  const stateDir = await mkdtemp(join(tmpdir(), "cairn-engine-e2e-"));
  const env = {
    ...process.env,
    CAIRN_LINUX_STATE_DIR: stateDir,
    CAIRN_LINUX_HEADLESS: "1",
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
