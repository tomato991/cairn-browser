// Real OOPIF snapshot acceptance: cross-origin nesting, click-through, nested
// frames, same-process non-duplication, legacy stability and the rollback flag.
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const cli = new URL("../dist/out/index.js", import.meta.url).pathname;
const hits = { frame: 0, deep: 0, same: 0, sameDeep: 0 };

const server = createServer((request, response) => {
  const url = request.url ?? "/";
  const port = server.address().port;
  if (url === "/hit-frame") {
    hits.frame += 1;
    response.end("ok");
    return;
  }
  if (url === "/hit-deep") {
    hits.deep += 1;
    response.end("ok");
    return;
  }
  if (url === "/hit-same") {
    hits.same += 1;
    response.end("ok");
    return;
  }
  if (url === "/hit-same-deep") {
    hits.sameDeep += 1;
    response.end("ok");
    return;
  }
  response.setHeader("content-type", "text/html");
  if (url === "/child") {
    response.end(
      `<!doctype html><button onclick="fetch('/hit-frame')">Frame action</button>`,
    );
    return;
  }
  if (url === "/inner") {
    response.end(
      `<!doctype html><a href="#" onclick="fetch('/hit-deep');return false">Deep link</a>`,
    );
    return;
  }
  if (url === "/inner-same") {
    response.end(
      `<!doctype html><a href="#" onclick="fetch('/hit-same-deep');return false">Deep link</a>`,
    );
    return;
  }
  if (url === "/outer") {
    response.end(
      `<!doctype html><p>Outer frame</p><iframe src="http://127.0.0.1:${port}/inner"></iframe>`,
    );
    return;
  }
  if (url === "/nested") {
    response.end(
      `<!doctype html><main><h1>Parent</h1><iframe src="http://localhost:${port}/outer"></iframe></main>`,
    );
    return;
  }
  if (url === "/same") {
    response.end(
      `<!doctype html><main><h1>Parent</h1><iframe src="/same-child"></iframe></main>`,
    );
    return;
  }
  if (url === "/same-child") {
    response.end(
      `<!doctype html><button onclick="fetch('/hit-same')">Same action</button>`,
    );
    return;
  }
  if (url === "/same-outer") {
    response.end(
      `<!doctype html><p>Same outer</p><iframe src="http://localhost:${port}/inner-same"></iframe>`,
    );
    return;
  }
  if (url === "/same-nested") {
    response.end(
      `<!doctype html><main><h1>Parent</h1><iframe src="/same-outer"></iframe></main>`,
    );
    return;
  }
  response.end(
    `<!doctype html><main><h1>Parent</h1><iframe id="f" src="http://localhost:${port}/child"></iframe></main>`,
  );
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}`;

async function run(code, extraEnv = {}) {
  const root = await mkdtemp(join(tmpdir(), "oopif-e2e-"));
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
  if (status !== 0) throw new Error(stderr.slice(-2000) || stdout.slice(-2000));
  return JSON.parse(stdout.trim().split("\n").filter(Boolean).at(-1));
}

const mainCode = `
const task = await taskSpace('oopif');
const page = await task.newPage();
const out = {};

await page.goto(${JSON.stringify(base + "/parent")});
await page.waitForTimeout(600);
const cross = await page.snapshot({ mode: 'full', scope: 'full_page' });
const frameRef = (cross.match(/button "Frame action" \\[ref=(\\d+)\\]/) || [])[1];
const crossInteractive = await page.snapshot({ mode: 'interactive', scope: 'full_page' });
const crossText = await page.snapshot({ mode: 'text', scope: 'full_page' });
out.cross = { snapshot: cross, ref: frameRef, interactive: crossInteractive, text: crossText };
if (frameRef) await page.click('@' + frameRef, { timeout: 5000 }).catch((e) => (out.clickError = String(e)));

const legacyA = await page.snapshot({});
const legacyB = await page.snapshot({});
out.legacy = { equal: legacyA === legacyB, text: legacyA };

await page.goto(${JSON.stringify(base + "/nested")});
await page.waitForTimeout(900);
const nested = await page.snapshot({ mode: 'full', scope: 'full_page' });
const deepRef = (nested.match(/link "Deep link" \\[ref=(\\d+)\\]/) || [])[1];
out.nested = { snapshot: nested, ref: deepRef };
if (deepRef) await page.click('@' + deepRef, { timeout: 5000 }).catch((e) => (out.deepClickError = String(e)));

await page.goto(${JSON.stringify(base + "/same")});
await page.waitForTimeout(600);
const same = await page.snapshot({ mode: 'full', scope: 'full_page' });
const sameRef = (same.match(/button "Same action" \\[ref=(\\d+)\\]/) || [])[1];
out.same = { snapshot: same, ref: sameRef };
if (sameRef) await page.click('@' + sameRef, { timeout: 5000 }).catch((e) => (out.sameClickError = String(e)));

await page.goto(${JSON.stringify(base + "/same-nested")});
await page.waitForTimeout(900);
const sameNested = await page.snapshot({ mode: 'full', scope: 'full_page' });
const sameNestedRef = (sameNested.match(/link "Deep link" \\[ref=(\\d+)\\]/) || [])[1];
out.sameNested = { snapshot: sameNested, ref: sameNestedRef };
if (sameNestedRef) await page.click('@' + sameNestedRef, { timeout: 5000 }).catch((e) => (out.sameNestedClickError = String(e)));

console.log(JSON.stringify(out));
await task.finish({ keep: [] });
`;

const rollbackCode = `
const task = await taskSpace('oopif-off');
const page = await task.newPage();
await page.goto(${JSON.stringify(base + "/parent")});
await page.waitForTimeout(600);
const snap = await page.snapshot({ mode: 'full', scope: 'full_page' });
console.log(JSON.stringify({ snapshot: snap }));
await task.finish({ keep: [] });
`;

const main = await run(mainCode);
const rollback = await run(rollbackCode, { EGO_OOPIF_SNAPSHOT: "0" });
server.close();

const fail = (message) => {
  throw new Error(`${message}: ${JSON.stringify({ main, rollback })}`);
};
const indented = (text, pattern) => new RegExp(pattern).test(text);

if (!main.cross.ref) fail("cross-origin frame ref missing");
if (
  !indented(
    main.cross.snapshot,
    `Iframe \\[ref=\\d+\\]\\n +root \\[ref=\\d+\\]\\n +button "Frame action"`,
  )
)
  fail("cross-origin frame is not nested under its owner");
if (main.cross.clickError)
  fail(`cross-origin click failed: ${main.cross.clickError}`);
if (main.cross.snapshot.includes("Same action"))
  fail("unexpected same-frame content");
if (!main.legacy.equal) fail("legacy snapshots are not stable");
if (/Frame action/.test(main.legacy.text))
  fail("legacy snapshot recursed into an OOPIF");
if (!main.nested.ref) fail("nested deep link missing");
if (
  !indented(
    main.nested.snapshot,
    `Iframe \\[ref=\\d+\\]\\n +root \\[ref=\\d+\\]\\n(?: +[^\\n]*\\n)*? +Iframe \\[ref=\\d+\\]\\n +root \\[ref=\\d+\\]\\n +link "Deep link"`,
  )
)
  fail("nested OOPIF is not two levels deep");
if (main.deepClickError) fail(`nested click failed: ${main.deepClickError}`);
if ((main.same.snapshot.match(/Same action/g) ?? []).length !== 1)
  fail("same-process iframe content was duplicated or missing");
if (!main.same.ref) fail("same-process button ref missing");
if (
  !indented(
    main.same.snapshot,
    `Iframe \\[ref=\\d+\\]\\n +root \\[ref=\\d+\\]\\n +button "Same action"`,
  )
)
  fail("same-process frame is not nested under its owner");
if (main.sameClickError)
  fail(`same-process click failed: ${main.sameClickError}`);
if ((main.sameNested.snapshot.match(/Deep link/g) ?? []).length !== 1)
  fail("OOPIF inside a same-process frame is missing or duplicated");
if (!main.sameNested.ref) fail("same-process nested deep link ref missing");
if (
  !indented(
    main.sameNested.snapshot,
    `Iframe \\[ref=\\d+\\]\\n +root \\[ref=\\d+\\]\\n(?: +[^\\n]*\\n)*? +Iframe \\[ref=\\d+\\]\\n +root \\[ref=\\d+\\]\\n +link "Deep link"`,
  )
)
  fail("same-process -> OOPIF nesting is not two levels deep");
if (main.sameNestedClickError)
  fail(`same-process nested click failed: ${main.sameNestedClickError}`);
if (/Frame action/.test(rollback.snapshot))
  fail("EGO_OOPIF_SNAPSHOT=0 still recursed");
for (const [mode, text] of [
  ["interactive", main.cross.interactive],
  ["text", main.cross.text],
]) {
  if (/orphan frame/.test(text)) fail(`${mode} snapshot orphaned the OOPIF`);
  if (
    !indented(
      text,
      `Iframe \\[ref=\\d+\\]\\n +root \\[ref=\\d+\\]\\n +button "Frame action"`,
    )
  )
    fail(`${mode} snapshot lost the OOPIF nesting`);
}
if (hits.frame !== 1) fail(`cross-origin click hits=${hits.frame}`);
if (hits.deep !== 1) fail(`nested click hits=${hits.deep}`);
if (hits.same !== 1) fail(`same-process click hits=${hits.same}`);
if (hits.sameDeep !== 1)
  fail(`same-process nested click hits=${hits.sameDeep}`);

console.log(
  JSON.stringify(
    {
      crossFrameRef: main.cross.ref,
      crossHits: hits.frame,
      nestedDeepRef: main.nested.ref,
      nestedHits: hits.deep,
      legacyEqual: main.legacy.equal,
      legacyHasFrameAction: /Frame action/.test(main.legacy.text),
      rollbackHasFrameAction: /Frame action/.test(rollback.snapshot),
      sameHits: hits.same,
      sameDeepHits: hits.sameDeep,
      sameRef: main.same.ref,
      sameIframeLines: (main.same.snapshot.match(/Iframe/g) ?? []).length,
      sameSnapshot: main.same.snapshot,
      sameNestedRef: main.sameNested.ref,
      sameNestedSnapshot: main.sameNested.snapshot,
      crossSnapshot: main.cross.snapshot,
      interactiveSnapshot: main.cross.interactive,
      textSnapshot: main.cross.text,
      nestedSnapshot: main.nested.snapshot,
    },
    null,
    2,
  ),
);
