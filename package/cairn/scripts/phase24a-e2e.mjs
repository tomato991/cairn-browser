// Phase 2.4a acceptance against a real Linux host: shared/ephemeral isolation,
// quotas, account locks, cookie bundles and cross-space queue isolation.
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, readdir, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = await mkdtemp(join(tmpdir(), "phase24a-"));
Object.assign(process.env, {
  EGO_LINUX: "1",
  EGO_LINUX_HEADLESS: "1",
  EGO_LINUX_STATE_DIR: join(root, "linux"),
  EGO_BROWSER_STATE_DIR: join(root, "state"),
  EGO_BROWSER_AGENT_WORKSPACE: join(root, "workspace"),
  EGO_CHROME_PROXY: "http://127.0.0.1:9",
  EGO_CHROME_PROXY_BYPASS: "127.0.0.1,localhost",
  EGO_CONFIRM_ALLOW: "1",
});
const { connectHost, stopAllHosts } =
  await import("../dist/src/linux/client.js");

const server = createServer((req, res) => {
  if (req.url === "/slow") {
    setTimeout(() => {
      res.setHeader("content-type", "text/html");
      res.end(`<h1>slow</h1><button id=b>slow</button>`);
    }, 2000);
    return;
  }
  if (req.url === "/file") {
    res.setHeader("content-type", "application/octet-stream");
    res.setHeader("content-disposition", "attachment; filename=big.dat");
    res.end(Buffer.alloc(2 * 1024 * 1024, 1));
    return;
  }
  res.setHeader("content-type", "text/html");
  res.end(
    `<!doctype html><h1>${req.url}</h1><button id=b>B</button>` +
      `<a id=dl href="/file" download="big.dat">download</a>`,
  );
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const client = await connectHost(true);
const results = {};
async function create(name, options = {}) {
  return client.call("createTaskSpace", null, [name, undefined, options]);
}
async function tabs(spaceId) {
  return (await client.call("listTabs", spaceId, [])).tabs;
}
async function attach(spaceId, targetId) {
  return (
    await client.call("cdp", spaceId, [
      { method: "Target.attachToTarget", params: { targetId, flatten: true } },
    ])
  ).sessionId;
}
async function evaluate(spaceId, sessionId, expression) {
  return (
    await client.call("cdp", spaceId, [
      {
        method: "Runtime.evaluate",
        params: { expression, returnByValue: true },
        sessionId,
      },
    ])
  ).result?.value;
}
async function navigate(spaceId, sessionId, url) {
  await client.call("cdp", spaceId, [
    { method: "Page.navigate", params: { url }, sessionId },
  ]);
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const codeOf = (error) =>
  error?.error_code ?? error?.code ?? String(error?.message);
async function expectCode(action, expected) {
  try {
    await action();
  } catch (error) {
    if (codeOf(error) !== expected)
      throw new Error(
        `expected ${expected}, got ${codeOf(error)}: ${error.message}`,
      );
    return codeOf(error);
  }
  throw new Error(`expected ${expected}, call succeeded`);
}
try {
  // 1. shared isolation -----------------------------------------------------
  const sharedA = await create("shared-a", { isolation: "shared" });
  const sharedB = await create("shared-b", { isolation: "shared" });
  const tabA = (await tabs(sharedA.id)).find((tab) => tab.type === "page");
  const tabB = (await tabs(sharedB.id)).find((tab) => tab.type === "page");
  const sessionA = await attach(sharedA.id, tabA.targetId);
  const sessionB = await attach(sharedB.id, tabB.targetId);
  await navigate(sharedA.id, sessionA, `${base}/a`);
  await navigate(sharedB.id, sessionB, `${base}/b`);
  await sleep(300);
  await evaluate(sharedA.id, sessionA, "document.cookie='sid=shared; path=/'");
  const sharedCookie = await evaluate(sharedB.id, sessionB, "document.cookie");
  const ownedByOther = await expectCode(
    () =>
      client.call("cdp", sharedB.id, [
        {
          method: "Target.attachToTarget",
          params: { targetId: tabA.targetId, flatten: true },
        },
      ]),
    "EGO_TAB_OWNED_BY_OTHER",
  );
  const aStillWorks = await evaluate(sharedA.id, sessionA, "location.pathname");
  results.shared = { sharedCookie, ownedByOther, aStillWorks };

  // 2. ephemeral cookie bundle ---------------------------------------------
  const bundle = await client.call("cookieBundleImport", null, [
    {
      bundleId: "bundle-ephemeral",
      cookies: [
        {
          name: "egobundle",
          value: "bundle-secret",
          domain: "127.0.0.1",
          path: "/",
        },
      ],
    },
  ]);
  const ephA = await create("eph-a", { cookieBundleId: "bundle-ephemeral" });
  const ephB = await create("eph-b");
  const ephATab = (await tabs(ephA.id)).find((tab) => tab.type === "page");
  const ephBTab = (await tabs(ephB.id)).find((tab) => tab.type === "page");
  const ephASession = await attach(ephA.id, ephATab.targetId);
  const ephBSession = await attach(ephB.id, ephBTab.targetId);
  await navigate(ephA.id, ephASession, `${base}/ea`);
  await navigate(ephB.id, ephBSession, `${base}/eb`);
  await sleep(300);
  const cookieA = await evaluate(ephA.id, ephASession, "document.cookie");
  const cookieB = await evaluate(ephB.id, ephBSession, "document.cookie");
  let leaked = false;
  async function scan(dir) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        await scan(path).catch(() => {});
        continue;
      }
      const info = await stat(path).catch(() => undefined);
      if (!info || info.size > 8 * 1024 * 1024) continue;
      const raw = await readFile(path).catch(() => undefined);
      if (raw && (raw.includes("bundle-secret") || raw.includes("egobundle")))
        leaked = true;
    }
  }
  for (const dir of await readdir(join(process.env.EGO_LINUX_STATE_DIR)))
    await scan(join(process.env.EGO_LINUX_STATE_DIR, dir)).catch(() => {});
  results.ephemeral = {
    bundle: bundle.bundleId,
    cookieA,
    cookieB,
    leakedToProfile: leaked,
  };
  if (!cookieA.includes("egobundle=bundle-secret"))
    throw new Error(`bundle cookie missing: ${cookieA}`);
  if (cookieB.includes("egobundle"))
    throw new Error("ephemeral spaces shared cookies");
  if (leaked) throw new Error("ephemeral cookie leaked into profile files");

  // 3. quotas ---------------------------------------------------------------
  const quotaSpace = await create("quota-tabs");
  await sleep(300);
  let tabError;
  for (let index = 0; index < 8; index++) {
    try {
      await client.call("createTab", quotaSpace.id, [`${base}/t${index}`]);
    } catch (error) {
      tabError = codeOf(error);
      break;
    }
  }
  const memorySpace = await create("quota-memory", {
    quota: { memoryBytes: 1 },
  });
  const memoryError = await expectCode(
    () => client.call("snapshot", memorySpace.id, [{}]),
    "EGO_QUOTA_EXCEEDED",
  );
  const downloadSpace = await create("quota-download", {
    quota: { downloadBytes: 10 },
  });
  const downloadTab = (await tabs(downloadSpace.id)).find(
    (tab) => tab.type === "page",
  );
  const downloadSession = await attach(downloadSpace.id, downloadTab.targetId);
  await navigate(downloadSpace.id, downloadSession, `${base}/download`);
  await sleep(300);
  await evaluate(
    downloadSpace.id,
    downloadSession,
    "document.getElementById('dl').click()",
  );
  await sleep(1200);
  const downloadQuota = await client.call("quota", downloadSpace.id, []);
  const stats = await client.call("downloadStats", downloadSpace.id, []);
  results.quota = {
    tabError,
    memoryError,
    downloadState: downloadQuota.state.state,
    downloadUsed: downloadQuota.downloadBytes,
    downloadDenied: stats.denied,
    limits: downloadQuota.limits,
  };
  if (tabError !== "EGO_QUOTA_EXCEEDED")
    throw new Error(`tab quota: ${tabError}`);
  if (memoryError !== "EGO_QUOTA_EXCEEDED")
    throw new Error("memory quota missing");

  // 4. account locks --------------------------------------------------------
  await client.call("cookieBundleImport", null, [
    {
      bundleId: "bundle-lock",
      account: "alice@example.test",
      origin: "https://example.test",
      cookies: [],
    },
  ]);
  const lockSpace = await create("lock-a", { cookieBundleId: "bundle-lock" });
  const lockedError = await expectCode(
    () => create("lock-b", { cookieBundleId: "bundle-lock" }),
    "EGO_ACCOUNT_LOCKED",
  );
  const first = await client.call("acquireAccountLock", null, [
    { origin: "https://ttl.test", account: "bob", ttlMs: 150 },
  ]);
  await sleep(300);
  const second = await client.call("acquireAccountLock", null, [
    { origin: "https://ttl.test", account: "bob", ttlMs: 150 },
  ]);
  const lost = await expectCode(
    () => client.call("renewAccountLock", null, [first.lockId]),
    "EGO_LOCK_LOST",
  );
  await client.call("releaseAccountLock", null, [second.lockId]);
  results.locks = {
    lockedError,
    fenceBefore: first.fence,
    fenceAfter: second.fence,
    lost,
    lockSpace: lockSpace.id,
  };
  if (second.fence <= first.fence)
    throw new Error("lock fence did not advance");

  // 5. cross-space queue isolation -----------------------------------------
  const queueA = await create("queue-a");
  const queueB = await create("queue-b");
  const qaTab = (await tabs(queueA.id)).find((tab) => tab.type === "page");
  const qaSession = await attach(queueA.id, qaTab.targetId);
  const slow = client.call("cdp", queueA.id, [
    {
      method: "Page.navigate",
      params: { url: `${base}/slow` },
      sessionId: qaSession,
    },
  ]);
  const started = Date.now();
  const fastTab = await client.call("createTab", queueB.id, [`${base}/fast`]);
  const fastMs = Date.now() - started;
  await slow;
  results.queue = { fastMs, fastTarget: fastTab.targetId };
  if (fastMs > 1000) throw new Error(`cross-space call blocked ${fastMs}ms`);

  console.log(JSON.stringify(results, null, 2));
} finally {
  await client.call("stop").catch(() => {});
  client.close();
  await stopAllHosts();
  server.close();
}
