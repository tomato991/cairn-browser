// Real crash-recovery acceptance:
// 1. kill -9 Chrome -> in-process restart, same CLI call resumes;
// 2. kill -9 host -> next CLI spawns a new host and restores the space;
// 3. two spaces recover concurrently without cross-wiring.
import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const cli = new URL("../dist/out/index.js", import.meta.url).pathname;
const server = createServer((req, res) => {
  res.setHeader("content-type", "text/html");
  res.end(
    `<!doctype html><h1>${req.url}</h1><button id=b>Click ${req.url}</button>`,
  );
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const root = await mkdtemp(join(tmpdir(), "recovery-e2e-"));
const env = {
  ...process.env,
  EGO_LINUX: "1",
  EGO_LINUX_HEADLESS: "1",
  EGO_LINUX_STATE_DIR: join(root, "linux"),
  EGO_BROWSER_STATE_DIR: join(root, "state"),
  EGO_BROWSER_AGENT_WORKSPACE: join(root, "workspace"),
  EGO_CHROME_PROXY: "http://127.0.0.1:9",
  EGO_CHROME_PROXY_BYPASS: "127.0.0.1,localhost",
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFile(path, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path)) return readFile(path, "utf8");
    await sleep(50);
  }
  throw new Error(`timed out waiting for ${path}`);
}
function runCli(code, timeoutMs = 60_000) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cli, "nodejs"], {
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.on("close", (status) => {
      clearTimeout(timer);
      const lines = stdout.trim().split("\n").filter(Boolean);
      let json;
      try {
        json = JSON.parse(lines.at(-1) ?? "null");
      } catch {}
      resolve({ status, json, stdout, stderr });
    });
    child.stdin.end(code);
  });
}
function chromePid() {
  const out = execFileSync("ps", ["-eo", "pid=,args="], { encoding: "utf8" });
  const line = out
    .split("\n")
    .find(
      (item) =>
        item.includes(`--user-data-dir=${env.EGO_LINUX_STATE_DIR}/`) &&
        item.includes("profile-headless"),
    );
  if (!line) throw new Error("Chrome pid not found");
  return Number(line.trim().split(/\s+/)[0]);
}
function hostPid() {
  const out = execFileSync("ps", ["-eo", "pid=,args="], { encoding: "utf8" });
  const line = out
    .split("\n")
    .find(
      (item) =>
        item.includes("host.js") &&
        item.includes(env.EGO_LINUX_STATE_DIR) &&
        !item.includes("ps -eo"),
    );
  if (!line) throw new Error("host pid not found");
  return Number(line.trim().split(/\s+/)[0]);
}

const results = {};

// --- 1. Chrome kill --------------------------------------------------------
{
  const info = join(root, "chrome-info.json");
  const resume = join(root, "chrome-resume");
  const script = `
const fs = await import('node:fs/promises');
const task = await taskSpace('rec-chrome');
const page = await task.newPage();
await page.goto(${JSON.stringify(base + "/a")});
const snap = await page.snapshot({ mode: 'interactive' });
const ref = /button "Click \\/a" \\[ref=(\\d+)\\]/.exec(snap)?.[1];
await fs.writeFile(${JSON.stringify(info)}, JSON.stringify({ spaceId: task.spaceId, label: page.label, ref, generation: globalThis.ego?.linuxGeneration ?? 0 }));
while (true) { try { await fs.access(${JSON.stringify(resume)}); break; } catch { await new Promise((r) => setTimeout(r, 100)); } }
const killAt = Number((await fs.readFile(${JSON.stringify(resume)}, 'utf8')).trim());
const savedGeneration = JSON.parse(await fs.readFile(${JSON.stringify(info)}, 'utf8')).generation;
while ((globalThis.ego?.linuxGeneration ?? 0) <= savedGeneration) await new Promise((r) => setTimeout(r, 50));
let refError;
try { await page.click('@' + ref); refError = 'resolved'; }
catch (error) { refError = { reason: error.details?.reason, message: error.message }; }
const url = await page.url();
const tabs = await task.tabs();
const active = tabs.find((tab) => tab.active)?.label;
const elapsed = Date.now() - killAt;
console.log(JSON.stringify({ spaceId: task.spaceId, label: page.label, url, active, refError, generation: globalThis.ego?.linuxGeneration, elapsed }));
await task.finish({ keep: [] });
`;
  const child = spawn(process.execPath, [cli, "nodejs"], {
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (d) => (stdout += d));
  child.stderr.on("data", (d) => (stderr += d));
  child.stdin.end(script);
  await waitFile(info);
  const saved = JSON.parse(await readFile(info, "utf8"));
  const pid = chromePid();
  process.kill(pid, "SIGKILL");
  await sleep(300);
  await writeFile(resume, String(Date.now()));
  await new Promise((resolve) => child.on("close", resolve));
  if (!stdout.trim())
    throw new Error(
      `chrome scenario produced no stdout: ${stderr.slice(-1500)}`,
    );
  const json = JSON.parse(stdout.trim().split("\n").filter(Boolean).at(-1));
  results.chrome = { ...json, stderr: stderr.slice(-600) };
  if (json.spaceId !== saved.spaceId) throw new Error("space id changed");
  if (json.generation < 1) throw new Error("generation did not advance");
  if (json.refError?.reason !== "restarted")
    throw new Error(`expected restarted ref: ${JSON.stringify(json.refError)}`);
  if (!json.url.endsWith("/a")) throw new Error(`url changed: ${json.url}`);
  if (json.active !== saved.label)
    throw new Error(`active tab ${json.active} != ${saved.label}`);
  if (json.elapsed > 10_000)
    throw new Error(`Chrome recovery took ${json.elapsed}ms`);
  await sleep(500);
}

// --- 2. Host kill ----------------------------------------------------------
{
  const info = join(root, "host-info.json");
  const setup = `
const fs = await import('node:fs/promises');
const task = await taskSpace('rec-host');
const page = await task.newPage();
await page.goto(${JSON.stringify(base + "/host")});
const snap = await page.snapshot({ mode: 'interactive' });
const ref = /button "Click \\/host" \\[ref=(\\d+)\\]/.exec(snap)?.[1];
await fs.writeFile(${JSON.stringify(info)}, JSON.stringify({ spaceId: task.spaceId, label: page.label, ref, generation: globalThis.ego?.linuxGeneration ?? 0 }));
console.log(JSON.stringify({ ready: true }));
`;
  const first = await runCli(setup);
  if (first.status !== 0) throw new Error(`setup failed: ${first.stderr}`);
  const saved = JSON.parse(await readFile(info, "utf8"));
  await sleep(800);
  const killedAt = Date.now();
  process.kill(hostPid(), "SIGKILL");
  await sleep(300);
  const verify = `
const task = await taskSpace('rec-host');
const page = task.page(${JSON.stringify(saved.label)});
let refError;
try { await page.click('@' + ${JSON.stringify(saved.ref)}); refError = 'resolved'; }
catch (error) { refError = { reason: error.details?.reason, message: error.message }; }
const url = await page.url();
const tabs = await task.tabs();
console.log(JSON.stringify({ spaceId: task.spaceId, url, active: tabs.find((tab) => tab.active)?.label, refError, generation: globalThis.ego?.linuxGeneration }));
await task.finish({ keep: [] });
`;
  const second = await runCli(verify, 45_000);
  if (second.status !== 0) throw new Error(`verify failed: ${second.stderr}`);
  const json = second.json;
  results.host = { ...json, elapsed: Date.now() - killedAt };
  if (json.spaceId !== saved.spaceId)
    throw new Error("host recovery changed space id");
  if (!json.url.endsWith("/host"))
    throw new Error(`host url changed: ${json.url}`);
  if (json.refError?.reason !== "restarted")
    throw new Error(`host ref not stale: ${JSON.stringify(json.refError)}`);
  if (json.active !== saved.label) throw new Error("host active tab changed");
  if (json.elapsed > 15_000)
    throw new Error(`host recovery took ${json.elapsed}ms`);
}

// --- 3. Concurrent two-space recovery -------------------------------------
{
  const info = join(root, "multi-info.json");
  const resume = join(root, "multi-resume");
  const setup = `
const fs = await import('node:fs/promises');
const a = await taskSpace('rec-a');
const pa = await a.newPage();
await pa.goto(${JSON.stringify(base + "/a")});
const b = await taskSpace('rec-b');
const pb = await b.newPage();
await pb.goto(${JSON.stringify(base + "/b")});
await fs.writeFile(${JSON.stringify(info)}, JSON.stringify({ a: a.spaceId, b: b.spaceId, labelA: pa.label, labelB: pb.label, generation: globalThis.ego?.linuxGeneration ?? 0 }));
while (true) { try { await fs.access(${JSON.stringify(resume)}); break; } catch { await new Promise((r) => setTimeout(r, 100)); } }
const killAt = Number((await fs.readFile(${JSON.stringify(resume)}, 'utf8')).trim());
const savedGeneration = JSON.parse(await fs.readFile(${JSON.stringify(info)}, 'utf8')).generation;
while ((globalThis.ego?.linuxGeneration ?? 0) <= savedGeneration) await new Promise((r) => setTimeout(r, 50));
const settle = async (task, page) => {
  ego.useTaskSpace(task.spaceId);
  const url = await page.url();
  const tabs = await task.tabs();
  return { url, active: tabs.find((tab) => tab.active)?.label };
};
let chain = Promise.resolve();
const locked = (fn) => { const next = chain.then(fn, fn); chain = next.catch(() => {}); return next; };
const [ra, rb] = await Promise.all([locked(() => settle(a, pa)), locked(() => settle(b, pb))]);
console.log(JSON.stringify({ a: ra, b: rb, elapsed: Date.now() - killAt, generation: globalThis.ego?.linuxGeneration }));
await a.finish({ keep: [] });
await b.finish({ keep: [] });
`;
  const child = spawn(process.execPath, [cli, "nodejs"], {
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (d) => (stdout += d));
  child.stderr.on("data", (d) => (stderr += d));
  child.stdin.end(setup);
  await waitFile(info);
  const saved = JSON.parse(await readFile(info, "utf8"));
  process.kill(chromePid(), "SIGKILL");
  await sleep(300);
  await writeFile(resume, String(Date.now()));
  await new Promise((resolve) => child.on("close", resolve));
  const json = JSON.parse(stdout.trim().split("\n").filter(Boolean).at(-1));
  results.spaces = { ...json, stderr: stderr.slice(-600) };
  if (!json.a.url.endsWith("/a")) throw new Error(`space A url: ${json.a.url}`);
  if (!json.b.url.endsWith("/b")) throw new Error(`space B url: ${json.b.url}`);
  if (json.a.active !== saved.labelA || json.b.active !== saved.labelB)
    throw new Error("active tab mismatch across spaces");
}

const stop = spawn(process.execPath, [cli, "stop"], { env, stdio: "ignore" });
await new Promise((resolve) => stop.on("close", resolve));
server.close();
console.log(JSON.stringify(results, null, 2));
