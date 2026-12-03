// Real agent-overlay acceptance: singleton status bar, ref highlight, TTL,
// clear, navigation reset, screenshot visibility and the rollback switch.
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const cli = new URL("../dist/out/index.js", import.meta.url).pathname;
const server = createServer((request, response) => {
  response.setHeader("content-type", "text/html");
  if (request.url === "/a")
    response.end(
      `<!doctype html><main><h1>Overlay</h1><button id="one">Overlay target</button><button id="two">Other</button></main>`,
    );
  else response.end(`<!doctype html><main><h1>Next</h1></main>`);
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}`;

async function run(code, extraEnv = {}) {
  const root = await mkdtemp(join(tmpdir(), "overlay-e2e-"));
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
const base = ${JSON.stringify(base)};
const task = await taskSpace('overlay');
const page = await task.newPage();
await page.goto(base + '/a');
const snap = await page.snapshot({ mode: 'full', scope: 'full_page' });
const ref = (snap.match(/button "Overlay target" \\[ref=(\\d+)\\]/) || [])[1];
if (!ref) throw new Error('target ref missing');
const first = await page.overlay({ text: 'Working…', ref: '@' + ref });
const state = () => page.evaluate(() => ({
  bars: document.querySelectorAll('[data-ego-overlay]').length,
  text: document.querySelector('[data-ego-overlay]')?.textContent ?? '',
  marks: document.querySelectorAll('[data-ego-overlay-mark]').length,
}));
const shown = await state();
const shot = await page.screenshot({ path: ${JSON.stringify("/tmp/overlay-e2e-shot.png")} });
const second = await page.overlay({ text: '<b>Second</b>' });
const afterSecond = await state();
const cleared = await page.clearOverlay();
const afterClear = await state();
await page.overlay({ text: 'TTL', ttlMs: 200 });
await page.waitForTimeout(450);
const afterTtl = await state();
await page.overlay({ text: 'Nav' });
await page.goto(base + '/b');
const afterNavigation = await state();
const defaulted = await page.overlay({});
const afterDefault = await state();
console.log(JSON.stringify({ ref, first, shown, second, afterSecond, cleared, afterClear, afterTtl, afterNavigation, defaulted, afterDefault, shot }));
await task.finish({ keep: [] });
`;

const disabledCode = `
const task = await taskSpace('overlay-off');
const page = await task.newPage();
let out;
try {
  await page.overlay({});
  out = { ok: true };
} catch (error) {
  out = { ok: false, error_code: error?.error_code, message: error?.message };
}
console.log(JSON.stringify(out));
await task.finish({ keep: [] });
`;

const main = await run(mainCode);
const disabled = await run(disabledCode, { EGO_BROWSER_OVERLAY: "0" });
server.close();

const shotSize = await stat(main.result.shot)
  .then((value) => value.size)
  .catch(() => 0);
const {
  shown,
  afterSecond,
  afterClear,
  afterTtl,
  afterNavigation,
  afterDefault,
} = main.result;
const fail = (message) => {
  throw new Error(
    `${message}: ${JSON.stringify({ main: main.result, disabled, shotSize })}`,
  );
};
if (main.result.first.shown !== true) fail("overlay not shown");
if (!main.result.first.ref?.startsWith("@")) fail("ref not echoed");
if (shown.bars !== 1) fail("status bar count");
if (shown.text !== "Working…") fail("status text");
if (shown.marks !== 2) fail("highlight box/tag missing");
if (afterSecond.bars !== 1 || afterSecond.text !== "<b>Second</b>")
  fail("overlay is not a singleton or text is not textContent");
if (afterClear.bars !== 0 || afterClear.marks !== 0)
  fail("clearOverlay left nodes");
if (afterTtl.bars !== 0 || afterTtl.marks !== 0) fail("ttl did not remove");
if (afterNavigation.bars !== 0) fail("overlay survived navigation");
if (afterDefault.text !== "Agent is working…") fail("default text");
if (shotSize <= 1024) fail("screenshot too small");
if (disabled.result.ok || disabled.result.error_code !== "EGO_UNSUPPORTED")
  fail("rollback flag did not disable the overlay");

console.log(
  JSON.stringify(
    {
      ref: main.result.ref,
      barCount: shown.bars,
      barText: shown.text,
      markCount: shown.marks,
      singletonBarCount: afterSecond.bars,
      singletonText: afterSecond.text,
      cleared: afterClear,
      afterTtl,
      afterNavigation,
      defaultText: afterDefault.text,
      screenshotBytes: shotSize,
      disabledExport: disabled.result.error_code,
    },
    null,
    2,
  ),
);
