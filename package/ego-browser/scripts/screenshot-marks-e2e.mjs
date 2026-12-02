// Real set-of-marks screenshot acceptance.
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const cli = new URL("../dist/out/index.js", import.meta.url).pathname;
const buttons = Array.from(
  { length: 12 },
  (_, index) => `<button id=b${index}>Button ${index}</button>`,
).join("");
const many = Array.from(
  { length: 210 },
  (_, index) => `<button id=m${index}>M ${index}</button>`,
).join("");
const server = createServer((req, res) => {
  res.setHeader("content-type", "text/html");
  res.end(
    `<!doctype html><h1>marks</h1><div>${buttons}</div>${
      req.url === "/many" ? `<div>${many}</div>` : ""
    }`,
  );
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const root = await mkdtemp(join(tmpdir(), "marks-e2e-"));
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
const code = `
const fs = await import('node:fs/promises');
const task = await taskSpace('marks');
const page = await task.newPage();
await page.goto(${JSON.stringify(base + "/")});
const snap = await page.snapshot({ mode: 'interactive' });
const refs = [...snap.matchAll(/\\[ref=(\\d+)\\]/g)].map((m) => '@' + m[1]);
const plain = await page.screenshot({ path: ${JSON.stringify(join(root, "plain.png"))} });
const marked = await page.screenshot({ path: ${JSON.stringify(join(root, "marked.png"))}, marks: true });
const leftovers = await page.evaluate(() => document.querySelectorAll('[id^=__ego_mark_]').length);
const subset = await page.screenshot({ path: ${JSON.stringify(join(root, "subset.png"))}, marks: { refs: refs.slice(0, 2) } });
await page.goto(${JSON.stringify(base + "/many")});
const manySnap = await page.snapshot({ mode: 'interactive' });
const many = await page.screenshot({ path: ${JSON.stringify(join(root, "many.png"))}, marks: true });
console.log(JSON.stringify({ refs: refs.length, plain, marked, leftovers, subset, many, manyRefs: [...manySnap.matchAll(/\\[ref=(\\d+)\\]/g)].length }));
await task.finish({ keep: [] });
`;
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
server.close();
if (status !== 0) throw new Error(stderr.slice(-1500));
const result = JSON.parse(stdout.trim().split("\n").filter(Boolean).at(-1));
const size = async (path) => (await stat(path)).size;
const sizes = {
  plain: await size(result.plain),
  marked: await size(result.marked.path),
  subset: await size(result.subset.path),
  many: await size(result.many.path),
};
if (typeof result.plain !== "string")
  throw new Error("default screenshot changed");
if (sizes.marked <= 1024) throw new Error("marked PNG too small");
if (result.leftovers !== 0) throw new Error("overlay left in DOM");
if (result.marked.marks.count !== result.refs)
  throw new Error(`count ${result.marked.marks.count} != refs ${result.refs}`);
if (result.subset.marks.count !== 2) throw new Error("subset refs ignored");
if (
  result.many.marks.count !== 200 ||
  result.many.marks.note !== "marks truncated"
)
  throw new Error(`200 cap failed: ${JSON.stringify(result.many.marks)}`);
console.log(JSON.stringify({ ...result, sizes }, null, 2));
