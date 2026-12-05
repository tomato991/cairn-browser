import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { LinuxHost } from "../../dist/src/linux/host.js";

function hostWithChrome(options = {}) {
  let seq = 0;
  const targets = [];
  const chrome = {
    headless: true,
    bridge: {
      call: async (method, params = {}) => {
        if (method === "Target.createBrowserContext") {
          return { browserContextId: `ctx-${++seq}` };
        }
        if (method === "Target.createTarget") {
          const target = {
            targetId: `tab-${++seq}`,
            browserContextId: params.browserContextId,
            type: "page",
          };
          targets.push(target);
          return { targetId: target.targetId };
        }
        if (method === "Target.getTargets") return { targetInfos: targets };
        if (method === "Target.attachToTarget") {
          return { sessionId: `session-${++seq}` };
        }
        return {};
      },
      onEvent: null,
    },
  };
  return { instance: new LinuxHost(chrome, "", options), chrome };
}

function host(options = {}) {
  return hostWithChrome(options).instance;
}

function makeClient(instance) {
  const socket = new EventEmitter();
  socket.write = () => {};
  socket.destroyed = false;
  return instance.add(socket);
}

test("per-space lanes run independently while one space is busy", async () => {
  const instance = host();
  let release;
  instance.dispatch = async (_client, request) => {
    if (request.id === 1) await new Promise((resolve) => (release = resolve));
    return request.id;
  };
  const client = {};
  const first = instance.enqueue(client, {
    id: 1,
    method: "x",
    spaceId: 1,
    args: [],
  });
  const second = instance.enqueue(client, {
    id: 2,
    method: "x",
    spaceId: 2,
    args: [],
  });
  assert.equal(await second, 2);
  release();
  assert.equal(await first, 1);
});

test("a waiting workspace lock does not block release on the control lane", async () => {
  const instance = host();
  let release;
  instance.dispatch = async (_client, request) => {
    if (request.id === 1) await new Promise((resolve) => (release = resolve));
    return request.id;
  };
  const client = {};
  const waiting = instance.enqueue(client, {
    id: 1,
    method: "workspaceLockAcquire",
    spaceId: null,
    args: ["dataset-build", { waitMs: 20_000 }],
  });
  while (!release) await new Promise((resolve) => setTimeout(resolve, 1));
  const unlocked = instance.enqueue(client, {
    id: 2,
    method: "workspaceLockRelease",
    spaceId: null,
    args: ["lock-id"],
  });
  assert.equal(await unlocked, 2);
  release();
  assert.equal(await waiting, 1);
});

test("a queued request can be cancelled before it starts", async () => {
  const instance = host();
  let release;
  instance.dispatch = async (_client, request) => {
    await new Promise((resolve) => (release = resolve));
    return request.id;
  };
  const client = {};
  const blocker = instance.enqueue(client, {
    id: 1,
    method: "x",
    spaceId: 7,
    args: [],
  });
  while (!release) await new Promise((resolve) => setTimeout(resolve, 1));
  const queued = instance
    .enqueue(client, { id: 2, method: "x", spaceId: 7, args: [] })
    .catch((error) => error);
  const cancelled = instance.enqueue(client, {
    id: 3,
    method: "cancel",
    spaceId: 7,
    args: [2],
  });
  assert.deepEqual(await cancelled, { cancelled: true });
  release();
  assert.equal((await queued).error_code, "EGO_CANCELLED");
  await blocker;
});

async function setupSpaceSession(instance, client, name) {
  const space = await instance.enqueue(client, {
    id: Math.random(),
    method: "createTaskSpace",
    spaceId: null,
    args: [name],
  });
  const tabs = await instance.enqueue(client, {
    id: Math.random(),
    method: "listTabs",
    spaceId: space.id,
    args: [],
  });
  const targetId = tabs.tabs[0].targetId;
  const { sessionId } = await instance.enqueue(client, {
    id: Math.random(),
    method: "cdp",
    spaceId: space.id,
    args: [{ method: "Target.attachToTarget", params: { targetId } }],
  });
  return { spaceId: space.id, targetId, sessionId };
}

test("heavy CDP operations use Semaphore priority ordering, max concurrency, and queue stats", async () => {
  const { instance, chrome } = hostWithChrome();
  const client = makeClient(instance);
  const s1 = await setupSpaceSession(instance, client, "s1");

  const originalCall = chrome.bridge.call;
  const blockers = [];
  const startedOrder = [];
  let inFlight = 0;
  let maxInFlight = 0;
  let seq = 0;
  chrome.bridge.call = async (method, params, sessionId) => {
    if (method === "Page.captureScreenshot" || method === "Page.printToPDF") {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      const label = params?.tag ?? `${method}-${++seq}`;
      startedOrder.push(label);
      await new Promise((resolve) => blockers.push(resolve));
      inFlight -= 1;
      return { data: label };
    }
    return originalCall(method, params, sessionId);
  };

  let reqId = 100;
  const runHeavy = (method, tag, extra = {}) =>
    instance.enqueue(client, {
      id: ++reqId,
      method: "cdp",
      spaceId: s1.spaceId,
      ...extra,
      args: [
        {
          method,
          sessionId: s1.sessionId,
          params: { tag },
          ...(extra.argExtra ?? {}),
        },
      ],
    });

  // Fill the 2 heavy semaphore permits.
  const active1 = runHeavy("Page.captureScreenshot", "active-1");
  const active2 = runHeavy("Page.printToPDF", "active-2");
  while (blockers.length < 2) {
    await new Promise((resolve) => setTimeout(resolve, 2));
  }

  // Enqueue bulk, normal, and interactive waiters while permits are saturated.
  const bulk1 = runHeavy("Page.printToPDF", "bulk-1", {
    argExtra: { bulk: true },
  });
  const normal1 = runHeavy("Page.captureScreenshot", "normal-1");
  const interactive1 = runHeavy("Page.captureScreenshot", "interactive-1", {
    priority: "interactive",
  });
  const bulk2 = runHeavy("Page.captureScreenshot", "bulk-2", {
    argExtra: { priority: "bulk" },
  });
  while (instance.queueStats().heavy.queued < 4) {
    await new Promise((resolve) => setTimeout(resolve, 2));
  }

  const statsMid = await instance.enqueue(client, {
    id: ++reqId,
    method: "queueStats",
    spaceId: null,
    args: [],
  });
  assert.deepEqual(statsMid.heavy, {
    active: 2,
    queued: 4,
    byPriority: { interactive: 1, normal: 1, bulk: 2 },
    agedPromotions: 0,
  });

  const hello = await instance.enqueue(client, {
    id: ++reqId,
    method: "hello",
    spaceId: null,
    args: [],
  });
  assert.deepEqual(hello.queues.heavy, statsMid.heavy);

  // Release slots in waves until all finish.
  while (startedOrder.length < 6 || blockers.length > 0) {
    const release = blockers.shift();
    if (release) release();
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  await Promise.all([active1, active2, bulk1, normal1, interactive1, bulk2]);

  assert.equal(maxInFlight, 2);
  assert.deepEqual(startedOrder, [
    "active-1",
    "active-2",
    "interactive-1",
    "normal-1",
    "bulk-1",
    "bulk-2",
  ]);
  assert.deepEqual(instance.queueStats().heavy, {
    active: 0,
    queued: 0,
    byPriority: { interactive: 0, normal: 0, bulk: 0 },
    agedPromotions: 0,
  });
});

test("heavy CDP semaphore enforces per-space Round-Robin fairness and aging anti-starvation", async () => {
  let clock = 1_000;
  const { instance, chrome } = hostWithChrome({
    heavyConcurrency: 1,
    heavyAgingMs: 100,
    now: () => clock,
  });
  const client = makeClient(instance);
  const sA = await setupSpaceSession(instance, client, "tenant-a");
  const sB = await setupSpaceSession(instance, client, "tenant-b");
  const sC = await setupSpaceSession(instance, client, "tenant-c");

  const originalCall = chrome.bridge.call;
  const gates = [];
  const order = [];
  chrome.bridge.call = async (method, params, sessionId) => {
    if (method === "Page.captureScreenshot" || method === "Page.printToPDF") {
      order.push(params.tag);
      await new Promise((resolve) => gates.push(resolve));
      return { data: params.tag };
    }
    return originalCall(method, params, sessionId);
  };

  let id = 200;
  const enqueueShot = (space, tag, priority) =>
    instance.enqueue(client, {
      id: ++id,
      method: "cdp",
      spaceId: space.spaceId,
      priority,
      args: [
        {
          method: "Page.captureScreenshot",
          sessionId: space.sessionId,
          params: { tag },
        },
      ],
    });

  // Occupy single heavy permit.
  const head = enqueueShot(sA, "head", "normal");
  while (gates.length < 1) {
    await new Promise((resolve) => setTimeout(resolve, 1));
  }

  // Space A floods 2 bulk requests; Space B and Space C each enqueue 1 bulk request.
  const a1 = enqueueShot(sA, "A-1", "bulk");
  const a2 = enqueueShot(sA, "A-2", "bulk");
  const b1 = enqueueShot(sB, "B-1", "bulk");
  const c1 = enqueueShot(sC, "C-1", "bulk");
  while (instance.queueStats().heavy.queued < 4) {
    await new Promise((resolve) => setTimeout(resolve, 1));
  }

  // Advance clock by 200ms (2x agingMs) so queued bulk tasks promote to interactive.
  clock += 200;
  // Fresh interactive task in Space A arrives after aging.
  const aInteractive = enqueueShot(sA, "A-fresh-interactive", "interactive");
  while (instance.queueStats().heavy.queued < 5) {
    await new Promise((resolve) => setTimeout(resolve, 1));
  }

  assert.ok(instance.queueStats().heavy.agedPromotions >= 4);

  while (order.length < 6 || gates.length > 0) {
    const release = gates.shift();
    if (release) release();
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  await Promise.all([head, a1, a2, b1, c1, aInteractive]);

  // Round-robin across spaces A -> B -> C before A's remaining items.
  assert.equal(order[0], "head");
  assert.deepEqual(order.slice(1, 4), ["A-1", "B-1", "C-1"]);
  assert.deepEqual(
    order.slice(4).sort(),
    ["A-2", "A-fresh-interactive"].sort(),
  );
});
