// Real agent-overlay acceptance: design-system status card + ref highlight,
// singleton replacement, TTL, clear, navigation reset, reduced motion, unknown
// ref degradation, screenshot visibility and the rollback switch.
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
const shotPath = join(
  tmpdir(),
  `overlay-e2e-shot-${process.pid}-${Date.now()}.png`,
);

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
const shotPath = ${JSON.stringify(shotPath)};
const task = await taskSpace('overlay');
const page = await task.newPage();
await page.goto(base + '/a');
const snap = await page.snapshot({ mode: 'full', scope: 'full_page' });
const ref = (snap.match(/button "Overlay target" \\[ref=(\\d+)\\]/) || [])[1];
if (!ref) throw new Error('target ref missing');
const state = () => page.evaluate(() => {
  const bar = document.querySelector('[data-ego-overlay]');
  return {
    bars: document.querySelectorAll('[data-ego-overlay]').length,
    marks: document.querySelectorAll('[data-ego-overlay-mark]').length,
    styleTags: document.querySelectorAll('style[data-cairn-overlay-style]').length,
    text: bar?.querySelector('.cairn-text')?.textContent ?? '',
    detail: bar?.querySelector('.cairn-detail')?.textContent ?? null,
    className: bar?.className ?? '',
    injectedNodes: bar?.querySelectorAll('script,img,b').length ?? 0,
  };
});

// 1. Working state with a ref highlight.
const first = await page.overlay({ text: 'Working…', state: 'working', ref: '@' + ref });
const shown = await state();

// 2. prefers-reduced-motion emulation disables the animation.
await page.cdp('Emulation.setEmulatedMedia', {
  media: '',
  features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
});
const reducedMotion = await page.evaluate(() => {
  const bar = document.querySelector('[data-ego-overlay]');
  const dot = document.querySelector('.cairn-dot');
  const style = document.querySelector('style[data-cairn-overlay-style]');
  return {
    matches: matchMedia('(prefers-reduced-motion: reduce)').matches,
    barAnimation: bar ? getComputedStyle(bar).animationName : null,
    dotAnimation: dot ? getComputedStyle(dot).animationName : null,
    styleHasMediaQuery: style ? style.textContent.includes('prefers-reduced-motion') : false,
  };
});

// 3. Screenshot with overlay + highlight.
const shot = await page.screenshot({ path: shotPath, fullPage: false });

// 4. Singleton replacement without a ref drops the stale highlight; user text
//    stays text even when it looks like markup.
const second = await page.overlay({ text: '<b>Second</b>', state: 'done', detail: '3 files' });
const afterSecond = await state();

// 5. Unknown ref degrades to the status card alone.
const unknown = await page.overlay({ text: 'Unknown', state: 'error', ref: '@99999' });
const afterUnknown = await state();

// 6. clearOverlay removes both nodes.
const cleared = await page.clearOverlay();
const afterClear = await state();

// 7. TTL removes the card.
await page.overlay({ text: 'TTL', ttlMs: 200 });
await page.waitForTimeout(450);
const afterTtl = await state();

// 8. Navigation removes the overlay with the old document.
await page.overlay({ text: 'Nav' });
await page.goto(base + '/b');
const afterNavigation = await state();

// 9. Defaults keep working state and the stock text; stylesheet is reused.
const defaulted = await page.overlay({});
const afterDefault = await state();
await page.overlay({ text: 'again' });
const afterRepeat = await state();

console.log(JSON.stringify({
  ref, first, shown, reducedMotion, second, afterSecond, unknown, afterUnknown,
  cleared, afterClear, afterTtl, afterNavigation, defaulted, afterDefault,
  afterRepeat, shot,
}));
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
  reducedMotion,
  afterSecond,
  afterUnknown,
  afterClear,
  afterTtl,
  afterNavigation,
  afterDefault,
  afterRepeat,
} = main.result;
const fail = (message) => {
  throw new Error(
    `${message}: ${JSON.stringify({ main: main.result, disabled, shotSize })}`,
  );
};
if (main.result.first.shown !== true) fail("overlay not shown");
if (main.result.first.state !== "working") fail("default state not echoed");
if (!main.result.first.ref?.startsWith("@")) fail("ref not echoed");
if (shown.bars !== 1) fail("status card count");
if (shown.marks !== 1) fail("highlight count");
if (shown.text !== "Working…") fail("status text");
if (shown.styleTags !== 1) fail("stylesheet not injected exactly once");
if (!reducedMotion.matches) fail("reduced-motion emulation not active");
if (reducedMotion.barAnimation !== "none") fail("overlay still animates");
if (reducedMotion.dotAnimation !== "none") fail("dot still animates");
if (!reducedMotion.styleHasMediaQuery) fail("media query missing from sheet");
if (afterSecond.bars !== 1 || afterSecond.marks !== 0)
  fail("overlay is not a singleton");
if (afterSecond.text !== "<b>Second</b>") fail("text is not literal");
if (afterSecond.injectedNodes !== 0) fail("markup in text was parsed");
if (!afterSecond.className.includes("is-done")) fail("done class missing");
if (afterSecond.detail !== "3 files") fail("detail not rendered");
if (afterUnknown.bars !== 1 || afterUnknown.marks !== 0)
  fail("unknown ref did not degrade to the card");
if (!main.result.unknown.refSkipped) fail("unknown ref was not reported");
if (afterClear.bars !== 0 || afterClear.marks !== 0)
  fail("clearOverlay left nodes");
if (afterClear.styleTags !== 1) fail("clear removed the reusable sheet");
if (afterTtl.bars !== 0 || afterTtl.marks !== 0) fail("ttl did not remove");
if (afterNavigation.bars !== 0) fail("overlay survived navigation");
if (afterDefault.text !== "Agent is working…") fail("default text");
if (!afterDefault.className.includes("is-working"))
  fail("default state is not working");
if (afterRepeat.styleTags !== 1) fail("repeat call injected another sheet");
if (shotSize <= 1024) fail("screenshot too small");
if (disabled.result.ok || disabled.result.error_code !== "EGO_UNSUPPORTED")
  fail("rollback flag did not disable the overlay");

console.log(
  JSON.stringify(
    {
      ref: main.result.ref,
      cardCount: shown.bars,
      highlightCount: shown.marks,
      styleTagCount: shown.styleTags,
      cardText: shown.text,
      reducedMotion: {
        matches: reducedMotion.matches,
        barAnimation: reducedMotion.barAnimation,
        dotAnimation: reducedMotion.dotAnimation,
      },
      singleton: { bars: afterSecond.bars, marks: afterSecond.marks },
      escapedText: afterSecond.text,
      unknownRef: { bars: afterUnknown.bars, marks: afterUnknown.marks },
      afterClear,
      afterTtl,
      afterNavigation,
      defaultText: afterDefault.text,
      defaultClass: afterDefault.className,
      screenshotBytes: shotSize,
      disabledExport: disabled.result.error_code,
    },
    null,
    2,
  ),
);
