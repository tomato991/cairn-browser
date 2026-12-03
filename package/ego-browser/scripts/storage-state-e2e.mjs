// Real storage-state acceptance: encrypted export/import, origin filters,
// sessionStorage restore, policy gates, audit redaction and on-disk secrecy.
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const cli = new URL("../dist/out/index.js", import.meta.url).pathname;
const SECRETS = ["SECRET-COOKIE", "SECRET-LOCAL", "SECRET-SESSION"];
const server = createServer((request, response) => {
  response.setHeader("content-type", "text/html");
  if (request.url === "/app") {
    response.end(`<!doctype html><script>
      document.cookie = "sid=SECRET-COOKIE; path=/";
      localStorage.setItem("token", "SECRET-LOCAL");
      sessionStorage.setItem("sid", "SECRET-SESSION");
    </script><h1>Auth app</h1>`);
    return;
  }
  response.end("<!doctype html><h1>Blank</h1>");
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${server.address().port}`;

async function run(code, extraEnv = {}) {
  const root = await mkdtemp(join(tmpdir(), "auth-state-e2e-"));
  const env = {
    ...process.env,
    ...extraEnv,
    EGO_LINUX: "1",
    EGO_LINUX_HEADLESS: "1",
    EGO_LINUX_STATE_DIR: join(root, "linux"),
    EGO_BROWSER_STATE_DIR: join(root, "state"),
    EGO_BROWSER_AGENT_WORKSPACE: join(root, "workspace"),
    EGO_CHROME_PROXY: "http://127.0.0.1:9",
    EGO_CHROME_PROXY_BYPASS: "127.0.0.1,localhost",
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
  const status = await new Promise((resolve) => child.on("close", resolve));
  const stop = spawn(process.execPath, [cli, "stop"], { env, stdio: "ignore" });
  await new Promise((resolve) => stop.on("close", resolve));
  if (status !== 0) throw new Error(stderr.slice(-2500) || stdout.slice(-2500));
  return {
    root,
    result: JSON.parse(stdout.trim().split("\n").filter(Boolean).at(-1)),
  };
}

const mainCode = `
const base = ${JSON.stringify(origin)};
const taskA = await taskSpace('auth-a');
const pageA = await taskA.newPage();
await pageA.goto(base + '/app');
await pageA.waitForTimeout(250);
const exported = await pageA.exportStorageState();
const filtered = await pageA.exportStorageState({ origins: [base] });
const missing = await pageA.exportStorageState({ origins: ['http://no-tab.test'] });
const taskB = await taskSpace('auth-b');
const pageB = await taskB.newPage();
await pageB.goto(base + '/blank');
const imported = await pageB.importStorageState(exported.bundleId);
const restored = await pageB.evaluate(() => ({
  cookie: document.cookie,
  local: localStorage.getItem('token'),
  session: sessionStorage.getItem('sid'),
}));
console.log(JSON.stringify({ exported, filtered, missing, imported, restored }));
await taskB.finish({ keep: [] });
await taskA.finish({ keep: [] });
`;

const gateCode = (op) => `
const task = await taskSpace('gate');
const page = await task.newPage();
let out;
try {
  ${
    op === "export"
      ? "await page.exportStorageState();"
      : "await page.importStorageState('whatever');"
  }
  out = { ok: true };
} catch (error) {
  out = { ok: false, error_code: error?.error_code, message: error?.message };
}
console.log(JSON.stringify(out));
await task.finish({ keep: [] });
`;

const main = await run(mainCode);
const strict = await run(gateCode("export"), {
  EGO_BROWSER_SECURITY: "strict",
});
const strictImport = await run(gateCode("import"), {
  EGO_BROWSER_SECURITY: "strict",
});
const disabled = await run(gateCode("export"), { EGO_STORAGE_STATE: "0" });
const disabledImport = await run(gateCode("import"), {
  EGO_STORAGE_STATE: "0",
});
server.close();

async function bundleText(root) {
  const linuxDir = join(root, "linux");
  const instances = await readdir(linuxDir);
  for (const instance of instances) {
    const storage = join(linuxDir, instance, "storage");
    const files = await readdir(storage).catch(() => []);
    if (files.length) return readFile(join(storage, files[0]), "utf8");
  }
  return "";
}

async function auditText(root) {
  const linuxDir = join(root, "linux");
  const instances = await readdir(linuxDir);
  let text = "";
  for (const instance of instances)
    text += await readFile(
      join(linuxDir, instance, "audit", "audit.jsonl"),
      "utf8",
    ).catch(() => "");
  return text;
}

const bundle = await bundleText(main.root);
const audit = await auditText(main.root);
const fail = (message) => {
  throw new Error(
    `${message}: ${JSON.stringify({ main: main.result, bundle, audit, strict, strictImport, disabled, disabledImport })}`,
  );
};
const { exported, filtered, missing, imported, restored } = main.result;

if (!/^[0-9a-f-]{36}$/.test(exported.bundleId)) fail("bundleId missing");
if (exported.origins !== 1) fail("export origin count");
if (exported.keys !== 2) fail("export key count");
if (exported.cookies < 1) fail("export cookie count");
if (!(exported.bytes > 0) || !/^[0-9a-f]{64}$/.test(exported.sha256))
  fail("export bytes/sha256");
if (filtered.origins !== 1) fail("origin filter kept nothing");
if (missing.origins !== 0) fail("missing origin was exported");
if (!Array.isArray(missing.warnings) || missing.warnings.length === 0)
  fail("missing origin warning");
if (imported.cookies < 1) fail("import cookies");
if (imported.keys !== 2) fail("import keys");
if (!Array.isArray(imported.skipped) || imported.skipped.length !== 0)
  fail("import skipped");
if (!String(restored.cookie).includes("sid=SECRET-COOKIE"))
  fail("cookie was not restored");
if (restored.local !== "SECRET-LOCAL") fail("localStorage was not restored");
if (restored.session !== "SECRET-SESSION")
  fail("sessionStorage was not restored");
for (const secret of SECRETS)
  if (bundle.includes(secret)) fail(`bundle leaked ${secret}`);
if (bundle.length === 0) fail("bundle file missing");
for (const secret of SECRETS)
  if (audit.includes(secret)) fail(`audit leaked ${secret}`);
if (!audit.includes('"action":"storageState.export"'))
  fail("export audit missing");
if (!audit.includes('"action":"storageState.import"'))
  fail("import audit missing");
if (!audit.includes('"op":"export"') || !audit.includes('"op":"import"'))
  fail("audit op missing");
if (!audit.includes(`"bundleId":"${exported.bundleId}"`))
  fail("audit bundleId missing");
if (!audit.includes(`"keys":${exported.keys}`)) fail("audit key count missing");
if (strict.result.ok || strict.result.error_code !== "EGO_POLICY_DENIED")
  fail("strict export not denied");
if (strictImport.result.error_code !== "EGO_POLICY_DENIED")
  fail("strict import not denied");
if (disabled.result.ok || disabled.result.error_code !== "EGO_UNSUPPORTED")
  fail("rollback export not disabled");
if (disabledImport.result.error_code !== "EGO_UNSUPPORTED")
  fail("rollback import not disabled");

console.log(
  JSON.stringify(
    {
      bundleId: exported.bundleId,
      exported: {
        origins: exported.origins,
        keys: exported.keys,
        cookies: exported.cookies,
        bytes: exported.bytes,
        sha256: exported.sha256,
      },
      filteredOrigins: filtered.origins,
      missingOrigins: missing.origins,
      warnings: missing.warnings,
      imported,
      restored,
      restoredCookie: /sid=SECRET-COOKIE/.test(restored.cookie),
      bundleHasSecrets: SECRETS.some((secret) => bundle.includes(secret)),
      auditHasSecrets: SECRETS.some((secret) => audit.includes(secret)),
      strictExport: strict.result.error_code,
      strictImport: strictImport.result.error_code,
      disabledExport: disabled.result.error_code,
      disabledImport: disabledImport.result.error_code,
    },
    null,
    2,
  ),
);
