// Phase 2.4b acceptance: profile cookie isolation/restart, crash isolation and
// profile deletion. Requires EGO_PROFILE_ISOLATION=1 (set below).
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = await mkdtemp(join(tmpdir(), "phase24b-"));
Object.assign(process.env, {
  EGO_LINUX: "1",
  EGO_LINUX_HEADLESS: "1",
  EGO_LINUX_STATE_DIR: join(root, "linux"),
  EGO_BROWSER_STATE_DIR: join(root, "state"),
  EGO_BROWSER_AGENT_WORKSPACE: join(root, "workspace"),
  EGO_CHROME_PROXY: "http://127.0.0.1:9",
  EGO_CHROME_PROXY_BYPASS: "127.0.0.1,localhost",
  EGO_PROFILE_ISOLATION: "1",
  EGO_PROFILE_DIR: join(root, "profiles"),
  EGO_CONFIRM_ALLOW: "1",
  EGO_SUPERVISOR_MAX_RESTARTS: "2",
});
const { connectHost, stopAllHosts } =
  await import("../dist/src/linux/client.js");
const server = createServer((req, res) => {
  res.setHeader("content-type", "text/html");
  res.end(`<!doctype html><h1>${req.url}</h1>`);
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let client = await connectHost(true);
const results = {};
const profileData = (id) => join(root, "profiles", id, "data");
function chromePidFor(path) {
  try {
    const out = execFileSync("ps", ["-eo", "pid=,args="], {
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
    });
    const line = out
      .split("\n")
      .find(
        (item) =>
          item.includes(`--user-data-dir=${path}`) && !item.includes("--type="),
      );
    return line ? Number(line.trim().split(/\s+/)[0]) : undefined;
  } catch {
    return undefined;
  }
}
const tabs = async (spaceId) =>
  (await client.call("listTabs", spaceId, [])).tabs;
async function attach(spaceId, targetId) {
  return (
    await client.call("cdp", spaceId, [
      { method: "Target.attachToTarget", params: { targetId, flatten: true } },
    ])
  ).sessionId;
}
async function evaluate(spaceId, sessionId, expression) {
  const result = await client.call("cdp", spaceId, [
    {
      method: "Runtime.evaluate",
      params: { expression, returnByValue: true },
      sessionId,
    },
  ]);
  return result.result?.value;
}
async function open(profileId, name, url) {
  if (
    !(await client.call("listProfiles")).profiles.some(
      (p) => p.id === profileId,
    )
  )
    await client.call("profileCreate", null, [profileId]);
  const space = await client.call("createTaskSpace", null, [
    name,
    undefined,
    { isolation: "profile", profileId },
  ]);
  await sleep(350);
  const tab = (await tabs(space.id)).find((item) => item.type === "page");
  const sessionId = await attach(space.id, tab.targetId);
  await client.call("cdp", space.id, [
    { method: "Page.navigate", params: { url }, sessionId },
  ]);
  await sleep(400);
  return { space, sessionId };
}
async function reattach(spaceId) {
  for (let i = 0; i < 120; i++) {
    await sleep(100);
    try {
      const tab = (await tabs(spaceId)).find((item) => item.type === "page");
      if (tab) return { tab, sessionId: await attach(spaceId, tab.targetId) };
    } catch {}
  }
  throw new Error("no page after restart");
}
try {
  await client.call("profileCreate", null, ["a"]);
  await client.call("profileCreate", null, ["b"]);
  results.profiles = (await client.call("listProfiles")).profiles.map((p) => ({
    id: p.id,
    kind: p.kind,
    running: p.running,
  }));

  // A. cookie isolation + graceful instance restart.
  const a = await open("a", "profile-a", `${base}/a`);
  await evaluate(
    a.space.id,
    a.sessionId,
    "document.cookie='pcookie=yes; Max-Age=3600; path=/'",
  );
  await sleep(1500);
  const b = await open("b", "profile-b", `${base}/b`);
  const dSpace = await client.call("createTaskSpace", null, ["default-space"]);
  await sleep(200);
  const dTab = (await tabs(dSpace.id)).find((item) => item.type === "page");
  const dSession = await attach(dSpace.id, dTab.targetId);
  await client.call("cdp", dSpace.id, [
    {
      method: "Page.navigate",
      params: { url: `${base}/d` },
      sessionId: dSession,
    },
  ]);
  await sleep(300);
  const aCookie = await evaluate(a.space.id, a.sessionId, "document.cookie");
  const bCookie = await evaluate(b.space.id, b.sessionId, "document.cookie");
  const dCookie = await evaluate(dSpace.id, dSession, "document.cookie");
  await client.call("profileRestart", null, ["a"]);
  const restored = await reattach(a.space.id);
  await client.call("cdp", a.space.id, [
    {
      method: "Page.navigate",
      params: { url: `${base}/a` },
      sessionId: restored.sessionId,
    },
  ]);
  await sleep(500);
  const restartedCookie = await evaluate(
    a.space.id,
    restored.sessionId,
    "document.cookie",
  );
  results.cookies = {
    aCookie,
    bCookie,
    defaultCookie: dCookie,
    restartedCookie,
  };
  if (!aCookie.includes("pcookie=yes"))
    throw new Error("profile a cookie missing");
  if (bCookie.includes("pcookie") || dCookie.includes("pcookie"))
    throw new Error("profile cookie leaked");
  if (!restartedCookie.includes("pcookie=yes"))
    throw new Error("profile cookie lost after restart");

  // B. kill a; b/default stay alive; over budget marks a down.
  const bBefore = await evaluate(b.space.id, b.sessionId, "location.pathname");
  const dBefore = await evaluate(dSpace.id, dSession, "location.pathname");
  for (let attempt = 0; attempt < 6; attempt++) {
    let pid;
    for (let wait = 0; wait < 30 && !pid; wait++) {
      pid = chromePidFor(profileData("a"));
      if (!pid) {
        await client.call("listProfiles");
        await sleep(100);
      }
    }
    if (!pid) continue;
    process.kill(pid, "SIGKILL");
    await sleep(900);
    await client.call("listProfiles");
  }
  for (let wait = 0; wait < 40; wait++) {
    const profiles = (await client.call("listProfiles")).profiles;
    if (profiles.find((p) => p.id === "a")?.running === false) break;
    await sleep(250);
  }
  await sleep(500);
  const bAfter = await evaluate(b.space.id, b.sessionId, "location.pathname");
  const dAfter = await evaluate(dSpace.id, dSession, "location.pathname");
  const helloAlive = await client.call("hello");
  const aProfile = (await client.call("listProfiles")).profiles.find(
    (p) => p.id === "a",
  );
  let aError;
  try {
    await tabs(a.space.id);
  } catch (error) {
    aError = error.error_code ?? error.code;
  }
  results.kill = {
    bBefore,
    bAfter,
    dBefore,
    dAfter,
    hostAlive: Boolean(helloAlive?.instanceId),
    aRunning: aProfile?.running,
    aError,
  };
  if (bBefore !== bAfter || dBefore !== dAfter)
    throw new Error("other profile windows were affected");
  if (!helloAlive?.instanceId)
    throw new Error("host did not survive profile crash");

  // C. delete empty and running profiles.
  await client.call("profileCreate", null, ["c"]);
  await client.call("profileDelete", null, ["c"]);
  const bPid = chromePidFor(profileData("b"));
  await client.call("profileDelete", null, ["b"]);
  await sleep(500);
  const gone = {};
  for (const id of ["b", "c"])
    gone[id] = !existsSync(join(root, "profiles", id));
  const deleting = (
    await readdir(join(root, "profiles")).catch(() => [])
  ).filter((entry) => entry.startsWith(".deleting-"));
  const bProcess = chromePidFor(profileData("b"));
  const listed = (await client.call("listProfiles")).profiles
    .filter((p) => p.id === "b" || p.id === "c")
    .map((p) => p.id);
  results.delete = {
    dirsGone: gone,
    deletingDirs: deleting,
    bPidExists: Boolean(bPid),
    chromeProcessExists: Boolean(bProcess),
    stillListed: listed,
  };
  if (!gone.b || !gone.c || deleting.length || bProcess || listed.length)
    throw new Error("profile deletion left state behind");

  await client.call("stop");
  client.close();
  await stopAllHosts();
  client = await connectHost(true);
  const afterRestart = (await client.call("listProfiles")).profiles
    .filter((p) => p.id === "b" || p.id === "c")
    .map((p) => p.id);
  results.restart = { stillListed: afterRestart };
  if (afterRestart.length) throw new Error("deleted profile returned");
  console.log(JSON.stringify(results, null, 2));
} finally {
  await client.call("stop").catch(() => {});
  client.close();
  await stopAllHosts();
  server.close();
  await rm(root, { recursive: true, force: true }).catch(() => {});
}
