// Real stale-ref healing acceptance: fingerprints must heal a moved unique
// element, refuse ambiguous duplicates, prefer id over name, and never match a
// node captured as non-unique.
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const cli = new URL("../dist/out/index.js", import.meta.url).pathname;

const page = (body) =>
  `<!doctype html><main aria-label="Board"><div id="slot">${body}</div></main><script>window.__hits = {}; function hit(key) { window.__hits[key] = (window.__hits[key] || 0) + 1; }</script>`;

const pages = {
  "/unique": page(
    `<button id="move-1" onclick="hit('moved')">Recover action</button>`,
  ),
  "/duplicate": page(
    `<button id="dup-1" onclick="hit('first')">Duplicate action</button><button id="dup-2" onclick="hit('second')">Duplicate action</button>`,
  ),
  "/priority": page(
    `<button id="keep-target" data-testid="keep-t" onclick="hit('id')">Twin action</button>`,
  ),
  "/nonunique": page(
    `<button id="twin-1" onclick="hit('one')">Twin action</button><button id="twin-2" onclick="hit('two')">Twin action</button>`,
  ),
};

const server = createServer((req, res) => {
  res.setHeader("content-type", "text/html");
  res.end(pages[req.url] ?? pages["/unique"]);
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const root = await mkdtemp(join(tmpdir(), "heal-e2e-"));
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
const refOf = (snapshot, name) => {
  const match = snapshot.match(new RegExp('button "' + name + '" \\\\[ref=(\\\\d+)\\\\]'));
  if (!match) throw new Error('missing ref for ' + name);
  return '@' + match[1];
};
const task = await taskSpace('heal');
const page = await task.newPage();
const out = {};

async function arm(url, name) {
  await page.goto(url);
  await page.snapshot({ scope: 'full_page', diff: true });
  const before = await page.snapshot({ scope: 'full_page' });
  return refOf(before, name);
}

// 1. A unique element that moved keeps its landmark ancestors.
{
  const ref = await arm(${JSON.stringify(base + "/unique")}, 'Recover action');
  await page.evaluate(() => {
    const slot = document.getElementById('slot');
    slot.innerHTML = '';
    const next = document.createElement('button');
    next.id = 'move-2';
    next.textContent = 'Recover action';
    next.addEventListener('click', () => hit('moved'));
    slot.appendChild(next);
  });
  await page.snapshot({ scope: 'full_page', diff: true });
  const receipt = await page.click(ref, { heal: true });
  out.unique = {
    healed: receipt.healed,
    hits: await page.evaluate(() => window.__hits),
  };
}

// 2. Two same-name buttons stay ambiguous and dispatch no click.
{
  const ref = await arm(${JSON.stringify(base + "/duplicate")}, 'Duplicate action');
  await page.evaluate(() => {
    const slot = document.getElementById('slot');
    slot.innerHTML = '';
    for (const [index, key] of ['left', 'right'].entries()) {
      const next = document.createElement('button');
      next.id = 'dup-new-' + index;
      next.textContent = 'Duplicate action';
      next.addEventListener('click', () => hit(key));
      slot.appendChild(next);
    }
  });
  await page.snapshot({ scope: 'full_page', diff: true });
  try {
    await page.click(ref, { heal: true });
    out.duplicate = { clicked: true };
  } catch (error) {
    out.duplicate = {
      clicked: false,
      code: error?.details?.code,
      reason: error?.details?.reason,
      candidates: error?.details?.candidates?.length,
      hits: await page.evaluate(() => window.__hits),
    };
  }
}

// 3. id wins over testid and name when same-name elements appear.
{
  const ref = await arm(${JSON.stringify(base + "/priority")}, 'Twin action');
  await page.evaluate(() => {
    const slot = document.getElementById('slot');
    slot.innerHTML = '';
    const byId = document.createElement('button');
    byId.id = 'keep-target';
    byId.textContent = 'Twin action';
    byId.addEventListener('click', () => hit('id'));
    const byTestid = document.createElement('button');
    byTestid.id = 'other';
    byTestid.dataset.testid = 'keep-t';
    byTestid.textContent = 'Twin action';
    byTestid.addEventListener('click', () => hit('testid'));
    slot.append(byId, byTestid);
  });
  await page.snapshot({ scope: 'full_page', diff: true });
  const receipt = await page.click(ref, { heal: true });
  out.priority = {
    healed: receipt.healed,
    hits: await page.evaluate(() => window.__hits),
  };
}

// 4. A node captured as non-unique never matches, even with one candidate.
{
  const ref = await arm(${JSON.stringify(base + "/nonunique")}, 'Twin action');
  await page.evaluate(() => {
    const slot = document.getElementById('slot');
    slot.innerHTML = '';
    const only = document.createElement('button');
    only.id = 'twin-only';
    only.textContent = 'Twin action';
    only.addEventListener('click', () => hit('solo'));
    slot.appendChild(only);
  });
  await page.snapshot({ scope: 'full_page', diff: true });
  try {
    await page.click(ref, { heal: true });
    out.nonunique = { clicked: true };
  } catch (error) {
    out.nonunique = {
      clicked: false,
      code: error?.details?.code,
      reason: error?.details?.reason,
      candidates: error?.details?.candidates?.length,
      hits: await page.evaluate(() => window.__hits),
    };
  }
}

console.log(JSON.stringify(out));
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
if (status !== 0) throw new Error(stderr.slice(-2000) || stdout.slice(-2000));
const result = JSON.parse(stdout.trim().split("\n").filter(Boolean).at(-1));

const fail = (message) => {
  throw new Error(`${message}: ${JSON.stringify(result)}`);
};
if (!result.unique.healed) fail("unique element did not heal");
if (result.unique.hits.moved !== 1) fail("healed click missed the target");
if (result.duplicate.clicked) fail("ambiguous ref dispatched a click");
if (result.duplicate.code !== "stale_ref") fail("ambiguous error code");
if (!(result.duplicate.candidates >= 2 && result.duplicate.candidates <= 20))
  fail("ambiguous candidate list");
if (Object.keys(result.duplicate.hits ?? {}).length !== 0)
  fail("ambiguous ref clicked an element");
if (!result.priority.healed) fail("id priority did not heal");
if (result.priority.hits.id !== 1 || (result.priority.hits.testid ?? 0) !== 0)
  fail("id priority clicked the wrong element");
if (result.nonunique.clicked) fail("non-unique capture dispatched a click");
if (!(result.nonunique.candidates >= 1 && result.nonunique.candidates <= 20))
  fail("non-unique candidate list");
if (Object.keys(result.nonunique.hits ?? {}).length !== 0)
  fail("non-unique ref clicked an element");

console.log(JSON.stringify(result, null, 2));
