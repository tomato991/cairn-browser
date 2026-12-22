// Real agent-overlay acceptance: Neon telemetry pill + 2px DOM illumination,
// state/actions/progress/expanded, singleton replacement, TTL, clear,
// navigation reset, reduced motion, light theme, unknown ref degradation,
// screenshot visibility and the rollback switch.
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
  const bar = document.querySelector('[data-ego-overlay="status"]');
  const mark = document.querySelector('[data-ego-overlay-mark="highlight"]');
  return {
    pills: document.querySelectorAll('[data-ego-overlay="status"]').length,
    marks: document.querySelectorAll('[data-ego-overlay-mark="highlight"]').length,
    styleTags: document.querySelectorAll('style[data-cairn-overlay-style]').length,
    text: bar?.querySelector('.cairn-text')?.textContent ?? '',
    progress: bar?.querySelector('.cairn-progress')?.textContent ?? null,
    actions: [...(bar?.querySelectorAll('.cairn-action') ?? [])].map((n) => n.textContent),
    className: bar?.className ?? '',
    dataState: bar?.getAttribute('data-state') ?? '',
    ariaLive: bar?.getAttribute('aria-live') ?? '',
    ariaBusy: bar?.getAttribute('aria-busy') ?? '',
    refLabel: mark?.querySelector('.cairn-ref')?.textContent ?? null,
    actionLabel: mark?.querySelector('.cairn-label')?.textContent ?? null,
    injectedNodes: bar?.querySelectorAll('script,img,b,i').length ?? 0,
    markBorder: mark ? getComputedStyle(mark).borderTopWidth : null,
    markRadius: mark ? getComputedStyle(mark).borderTopLeftRadius : null,
  };
});

// 1. Acting telemetry pill with progress and DOM illumination.
const first = await page.overlay({
  text: 'Extracting pricing table',
  state: 'acting',
  actions: ['Clicking @12', 'Reading table'],
  progress: { current: 3, total: 5 },
  ref: '@' + ref,
});
const shown = await state();

// 2. Expanded micro-log: last three actions, 60-character cap, literal text.
const expandedResult = await page.overlay({
  text: 'Reading rows',
  state: 'acting',
  expanded: true,
  actions: ['<b>x</b>', 'a'.repeat(80), 'one'],
});
const expanded = await state();

// 3. Blocked forces expansion; legacy done maps to idle with Done copy.
const blockedResult = await page.overlay({
  text: 'CAPTCHA blocks the form',
  state: 'error',
  actions: ['Opening challenge'],
});
const blocked = await state();
const doneResult = await page.overlay({ state: 'done' });
const done = await state();
const workingResult = await page.overlay({ text: 'Legacy', state: 'working' });
const workingClass = (await state()).className;

// 4. Screenshot with pill + highlight (back to acting with ref).
await page.overlay({
  text: 'Extracting pricing table',
  state: 'acting',
  actions: ['Clicking @12', 'Reading table'],
  progress: { current: 3, total: 5 },
  ref: '@' + ref,
});
// Canonical dark surface for the screenshot artifact.
await page.cdp('Emulation.setEmulatedMedia', {
  media: '',
  features: [{ name: 'prefers-color-scheme', value: 'dark' }],
});
const dark = await page.evaluate(() => {
  const bar = document.querySelector('[data-ego-overlay="status"]');
  const computed = getComputedStyle(bar);
  return {
    surface: computed.backgroundColor,
    text: computed.color,
    borderToken: computed.getPropertyValue('--cairn-border').trim(),
  };
});
const shot = await page.screenshot({ path: shotPath, fullPage: false });

// 5. Reduced motion disables animation.
await page.cdp('Emulation.setEmulatedMedia', {
  media: '',
  features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
});
const reducedMotion = await page.evaluate(() => {
  const bar = document.querySelector('[data-ego-overlay="status"]');
  const dot = document.querySelector('.cairn-dot');
  const mark = document.querySelector('[data-ego-overlay-mark="highlight"]');
  const style = document.querySelector('style[data-cairn-overlay-style]');
  return {
    matches: matchMedia('(prefers-reduced-motion: reduce)').matches,
    barAnimation: bar ? getComputedStyle(bar).animationName : null,
    dotAnimation: dot ? getComputedStyle(dot).animationName : null,
    markTransition: mark ? getComputedStyle(mark).transitionDuration : null,
    styleHasMediaQuery: style ? style.textContent.includes('prefers-reduced-motion') : false,
  };
});

// 6. Light theme inverts the surface without touching layout.
await page.cdp('Emulation.setEmulatedMedia', {
  media: '',
  features: [{ name: 'prefers-color-scheme', value: 'light' }],
});
const light = await page.evaluate(() => {
  const bar = document.querySelector('[data-ego-overlay="status"]');
  const computed = getComputedStyle(bar);
  return {
    surface: computed.backgroundColor,
    text: computed.color,
    border: computed.borderTopColor,
    radius: computed.borderTopLeftRadius,
    padding: computed.padding,
    position: computed.position,
    pointerEvents: computed.pointerEvents,
    borderToken: computed.getPropertyValue('--cairn-border').trim(),
  };
});
await page.cdp('Emulation.setEmulatedMedia', { media: '', features: [] });

// 7. Unknown ref degrades to the pill alone; singleton replacement drops it.
const unknown = await page.overlay({ text: 'Unknown', state: 'blocked', ref: '@99999' });
const afterUnknown = await state();

// 8. clearOverlay removes both nodes but keeps the reusable stylesheet.
const cleared = await page.clearOverlay();
const afterClear = await state();

// 9. TTL removes the pill.
await page.overlay({ text: 'TTL', ttlMs: 200 });
await page.waitForTimeout(450);
const afterTtl = await state();

// 10. Navigation removes the overlay with the old document.
await page.overlay({ text: 'Nav' });
await page.goto(base + '/b');
const afterNavigation = await state();

// 11. Defaults keep the acting state and the stock text.
const defaulted = await page.overlay({});
const afterDefault = await state();
await page.overlay({ text: 'again' });
const afterRepeat = await state();

console.log(JSON.stringify({
  ref, first, shown, expandedResult, expanded, blockedResult, blocked, doneResult,
  done, workingResult, workingClass, dark, reducedMotion, light, unknown, afterUnknown,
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
  expanded,
  blocked,
  done,
  dark,
  reducedMotion,
  light,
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
if (main.result.first.state !== "acting") fail("state not echoed");
if (!main.result.first.ref?.startsWith("@")) fail("ref not echoed");
if (shown.pills !== 1) fail("telemetry pill count");
if (shown.marks !== 1) fail("DOM illumination count");
if (shown.styleTags !== 1) fail("stylesheet not injected exactly once");
if (shown.text !== "Extracting pricing table") fail("intent text");
if (shown.progress !== "3/5") fail("progress fraction");
if (shown.actions.length !== 0) fail("collapsed pill rendered actions");
if (!shown.className.includes("is-acting")) fail("acting class missing");
if (shown.dataState !== "acting") fail("acting data-state missing");
if (shown.ariaLive !== "polite") fail("pill must be aria-live polite");
if (shown.refLabel !== `@${main.result.ref}`) fail("ref label");
if (shown.actionLabel !== "Reading table") fail("micro-action label");
if (shown.injectedNodes !== 0) fail("markup in text was parsed");
if (shown.markBorder !== "2px") fail("highlight is not 2px");
if (shown.markRadius !== "4px") fail("highlight radius is not 4px");

if (expanded.actions.length !== 3) fail("expanded log must keep three");
if (expanded.actions[0] !== "<b>x</b>") fail("action text is not literal");
if (Array.from(expanded.actions[1] ?? "").length !== 60)
  fail("action truncation length");
if (!expanded.className.includes("is-expanded")) fail("expanded class missing");

if (!blocked.className.includes("is-blocked")) fail("blocked class missing");
if (!blocked.className.includes("is-expanded"))
  fail("blocked must auto-expand");
if (blocked.actions[0] !== "Opening challenge") fail("blocked log missing");
if (!done.className.includes("is-idle")) fail("done did not map to idle");
if (done.text !== "Done") fail("done copy missing");
if (!main.result.workingClass.includes("is-acting"))
  fail("legacy working did not map to acting");

if (dark.surface !== "rgba(13, 16, 23, 0.84)") fail("dark surface token");
if (dark.text !== "rgb(244, 246, 250)") fail("dark text token");
if (dark.borderToken !== "rgba(255,255,255,0.14)") fail("dark border token");
if (!reducedMotion.matches) fail("reduced-motion emulation not active");
if (reducedMotion.barAnimation !== "none") fail("overlay still animates");
if (reducedMotion.dotAnimation !== "none") fail("dot still animates");
if (reducedMotion.markTransition !== "0s") fail("highlight still transitions");
if (!reducedMotion.styleHasMediaQuery) fail("media query missing from sheet");

if (light.surface !== "rgba(255, 255, 255, 0.86)") fail("light surface token");
if (light.text !== "rgb(15, 23, 42)") fail("light text token");
if (light.borderToken !== "rgba(15,23,42,0.14)") fail("light border token");
if (light.radius !== "10px") fail("pill radius");
if (light.padding !== "9px 13px") fail("pill padding");
if (light.position !== "fixed") fail("pill is not fixed");
if (light.pointerEvents !== "none") fail("pill must not capture pointers");

if (afterUnknown.pills !== 1 || afterUnknown.marks !== 0)
  fail("unknown ref did not degrade to the pill");
if (!main.result.unknown.refSkipped) fail("unknown ref was not reported");
if (afterClear.pills !== 0 || afterClear.marks !== 0)
  fail("clearOverlay left nodes");
if (afterClear.styleTags !== 1) fail("clear removed the reusable sheet");
if (afterTtl.pills !== 0 || afterTtl.marks !== 0) fail("ttl did not remove");
if (afterNavigation.pills !== 0) fail("overlay survived navigation");
if (afterDefault.text !== "Agent is working…") fail("default text");
if (!afterDefault.className.includes("is-acting"))
  fail("default state is not acting");
if (afterRepeat.styleTags !== 1) fail("repeat call injected another sheet");
if (shotSize <= 1024) fail("screenshot too small");
if (disabled.result.ok || disabled.result.error_code !== "EGO_UNSUPPORTED")
  fail("rollback flag did not disable the overlay");

console.log(
  JSON.stringify(
    {
      ref: main.result.ref,
      pillCount: shown.pills,
      highlightCount: shown.marks,
      styleTagCount: shown.styleTags,
      intent: shown.text,
      progress: shown.progress,
      highlight: {
        border: shown.markBorder,
        radius: shown.markRadius,
        refLabel: shown.refLabel,
        actionLabel: shown.actionLabel,
      },
      expandedActions: expanded.actions,
      blocked: { className: blocked.className, actions: blocked.actions },
      legacy: { done: done.className, working: main.result.workingClass },
      dark,
      reducedMotion,
      light,
      singleton: {
        pills: afterRepeat.pills,
        marks: afterRepeat.marks,
        styleTags: afterRepeat.styleTags,
      },
      unknownRef: { pills: afterUnknown.pills, marks: afterUnknown.marks },
      afterClear,
      afterTtl,
      afterNavigation,
      defaultText: afterDefault.text,
      screenshotPath: main.result.shot,
      screenshotBytes: shotSize,
      disabledExport: disabled.result.error_code,
    },
    null,
    2,
  ),
);
