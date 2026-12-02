// Phase 2.5 acceptance: credential refs, submit confirmation and taint gates.
import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, readFile, readdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const cli = new URL("../dist/out/index.js", import.meta.url).pathname;
const pageHtml = `<!doctype html>
<form><input id=pw type=password><button id=sub type=submit>Submit</button></form>
<button id=b>Plain</button><a id=next href="/next">next</a>`;
function startServer() {
  const server = createServer((req, res) => {
    res.setHeader("content-type", "text/html");
    res.end(pageHtml);
  });
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () =>
      resolve({ server, base: `http://127.0.0.1:${server.address().port}` }),
    ),
  );
}
const originA = await startServer();
const originB = await startServer();
const root = await mkdtemp(join(tmpdir(), "phase25-"));
const results = {};

async function run(code, overrides = {}, timeoutMs = 60_000) {
  const dir = join(root, `run-${Math.random().toString(36).slice(2)}`);
  const env = {
    ...process.env,
    EGO_LINUX: "1",
    EGO_LINUX_HEADLESS: "1",
    EGO_LINUX_STATE_DIR: join(dir, "linux"),
    EGO_BROWSER_STATE_DIR: join(dir, "state"),
    EGO_BROWSER_AGENT_WORKSPACE: join(dir, "workspace"),
    EGO_CHROME_PROXY: "http://127.0.0.1:9",
    EGO_CHROME_PROXY_BYPASS: "127.0.0.1,localhost",
    ...overrides,
  };
  const child = spawn(process.execPath, [cli, "nodejs"], {
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  child.stdin.end(code);
  const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
  const status = await new Promise((resolve) =>
    child.on("close", (code) => resolve(code)),
  );
  clearTimeout(timer);
  const stop = spawn(process.execPath, [cli, "stop"], { env, stdio: "ignore" });
  await new Promise((resolve) => stop.on("close", resolve));
  let json;
  try {
    json = JSON.parse(stdout.trim().split("\n").filter(Boolean).at(-1));
  } catch {}
  return { status, json, stdout, stderr, dir };
}
async function scanFiles(dir, needle) {
  let found = false;
  async function walk(path) {
    for (const entry of await readdir(path, { withFileTypes: true }).catch(
      () => [],
    )) {
      const child = join(path, entry.name);
      if (entry.isDirectory()) {
        await walk(child);
        continue;
      }
      const info = await stat(child).catch(() => undefined);
      if (!info || info.size > 8 * 1024 * 1024) continue;
      const raw = await readFile(child).catch(() => undefined);
      if (raw?.includes(needle)) found = true;
    }
  }
  await walk(dir);
  return found;
}

// 1. credential refs -------------------------------------------------------
{
  const secret = "sup3r-secret-value";
  const runResult = await run(
    `
const task = await taskSpace('cred');
const page = await task.newPage();
await page.goto(${JSON.stringify(originA.base + "/form")});
await page.fill('#pw', '{{cred:test.pw}}');
const value = await page.evaluate(() => document.getElementById('pw').value);
let missing;
try { await page.fill('#pw', '{{cred:test.missing}}'); missing = 'filled'; }
catch (error) { missing = { code: error.error_code || error.code, details: error.details }; }
console.log(JSON.stringify({ matched: value === ${JSON.stringify(secret)}, valueLength: value.length, missing }));
await task.finish({ keep: [] });
`,
    { EGO_CRED_TEST_PW: secret },
  );
  const auditLeak = await scanFiles(runResult.dir, secret);
  const outputLeak = `${runResult.stdout}${runResult.stderr}`.includes(secret);
  results.credential = {
    ...runResult.json,
    auditLeak,
    outputLeak,
  };
  if (!runResult.json?.matched) throw new Error("credential was not filled");
  if (runResult.json.missing?.code !== "EGO_CREDENTIAL_NOT_FOUND")
    throw new Error(
      `missing credential: ${JSON.stringify(runResult.json.missing)}`,
    );
  if (auditLeak || outputLeak)
    throw new Error("credential leaked to audit/output");
}

// 2. submit confirmation ---------------------------------------------------
const submitCode = (base) => `
const task = await taskSpace('submit');
const page = await task.newPage();
await page.goto(${JSON.stringify(base + "/form")});
await page.click('#b');
let outcome;
try { await page.click('#sub', { action: 'submit' }); outcome = 'allowed'; }
catch (error) { outcome = { code: error.error_code || error.code, details: error.details }; }
console.log(JSON.stringify({ outcome }));
await task.finish({ keep: [] });
`;
{
  const allowed = await run(submitCode(originA.base), {
    EGO_CONFIRM_ALLOW: "1",
  });
  const required = await run(submitCode(originA.base));
  const cmdAllow = await run(submitCode(originA.base), {
    EGO_CONFIRM_CMD: "sh -c 'exit 0'",
  });
  const cmdDeny = await run(submitCode(originA.base), {
    EGO_CONFIRM_CMD: "sh -c 'exit 1'",
  });
  results.submit = {
    allow: allowed.json?.outcome,
    required: required.json?.outcome,
    cmdAllow: cmdAllow.json?.outcome,
    cmdDeny: cmdDeny.json?.outcome,
  };
  if (allowed.json?.outcome !== "allowed")
    throw new Error("env-allow submit failed");
  if (required.json?.outcome?.code !== "EGO_CONFIRM_REQUIRED")
    throw new Error("submit was not held");
  if (cmdAllow.json?.outcome !== "allowed")
    throw new Error("confirm cmd allow failed");
  if (cmdDeny.json?.outcome?.code !== "EGO_POLICY_DENIED")
    throw new Error("confirm cmd deny failed");
}

// 3. taint -----------------------------------------------------------------
const taintCode = `
const task = await taskSpace('taint');
const page = await task.newPage();
await page.goto(${JSON.stringify(originA.base + "/a")});
await page.snapshot({ mode: 'text' });
let sameOrigin;
try { await page.goto(${JSON.stringify(originA.base + "/same")}); sameOrigin = 'allowed'; }
catch (error) { sameOrigin = error.error_code || error.code; }
let crossOrigin;
try { await page.goto(${JSON.stringify(originB.base + "/b")}); crossOrigin = 'allowed'; }
catch (error) { crossOrigin = { code: error.error_code || error.code, details: error.details }; }
console.log(JSON.stringify({ sameOrigin, crossOrigin }));
await task.finish({ keep: [] });
`;
{
  const gated = await run(taintCode);
  const disabled = await run(taintCode, { EGO_TAINT_TRACKING: "0" });
  results.taint = {
    sameOrigin: gated.json?.sameOrigin,
    crossOrigin: gated.json?.crossOrigin,
    disabledCrossOrigin: disabled.json?.crossOrigin,
  };
  if (gated.json?.sameOrigin !== "allowed")
    throw new Error(`same-origin taint fired: ${JSON.stringify(gated.json)}`);
  if (gated.json?.crossOrigin?.code !== "EGO_CONFIRM_REQUIRED")
    throw new Error(`cross-origin not held: ${JSON.stringify(gated.json)}`);
  if (disabled.json?.crossOrigin !== "allowed")
    throw new Error("taint rollback failed");
}

// 4. ordinary click/navigate already ran in submit scenario; record it.
results.defaults = {
  plainClick: "allowed (scenario 2 pre-click)",
  navigation: "allowed (all scenarios)",
};

console.log(JSON.stringify(results, null, 2));
originA.server.close();
originB.server.close();
