import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import * as hostApi from "../../dist/src/linux/host.js";

const { LinuxHost, SpaceScheduler, classifySpaceRequest } = hostApi;

test("host retains its public bindings and re-exports the policy functions", async () => {
  const policy = await import("../../dist/src/linux/space-policy.js");
  const functions = [
    "classifySpaceRequest",
    "normalizeSpacePriority",
    "resolveRequestPriority",
    "resolveSpaceReadConcurrency",
  ];
  for (const name of functions) assert.equal(hostApi[name], policy[name], name);
  assert.deepEqual(
    Object.keys(hostApi).sort(),
    [
      ...functions,
      "LinuxHost",
      "SpaceScheduler",
      "isBundledHomeUrl",
      "openHostChrome",
      "runLinuxHost",
      "shouldAutoRecoverChrome",
    ].sort(),
  );
});

test("space policy defaults to write and resolves priority in field order", () => {
  for (const request of [
    null,
    {},
    { method: "unknown", readOnly: true },
    { method: "cdp", args: [{ method: "DOM.unknown", readOnly: true }] },
    { method: "cdp", args: [{ method: "Runtime.evaluate", readOnly: 1 }] },
  ])
    assert.equal(classifySpaceRequest(request), "write");

  for (const [request, expected] of [
    [{ priority: "bulk", args: [{ priority: "interactive" }] }, "bulk"],
    [
      { args: [{ priority: "normal", params: { priority: "bulk" } }] },
      "normal",
    ],
    [
      { kind: "crawl", args: [{ params: { priority: "interactive" } }] },
      "interactive",
    ],
    [{ priority: "invalid", kind: "batch", foreground: true }, "bulk"],
    [{ args: [{ foreground: true, bulk: true }] }, "interactive"],
    [{}, "normal"],
  ])
    assert.equal(hostApi.resolveRequestPriority(request), expected);
  assert.equal(hostApi.normalizeSpacePriority("invalid"), "normal");
});

test("space read cap accepts only positive integer environment overrides", () => {
  for (const [value, cap] of [
    [undefined, 6],
    ["0", 6],
    ["-1", 6],
    ["2.5", 6],
    ["bad", 6],
    ["1", 1],
    ["12", 12],
  ]) {
    assert.equal(
      hostApi.resolveSpaceReadConcurrency({
        EGO_SPACE_READ_CONCURRENCY: value,
      }),
      cap,
    );
  }
});

test("unknown writes bar later reads of equal or lower priority", async () => {
  for (const [priority, expected] of [
    ["bulk", [1, 2, 3]],
    ["normal", [1, 2, 3]],
    ["interactive", [1, 3, 2]],
  ]) {
    const scheduler = new SpaceScheduler({ readConcurrency: 2, now: () => 0 });
    const gate = deferred();
    const starts = [];
    const jobs = [
      { method: "snapshot" },
      { method: "unknown" },
      { method: "listTabs", priority },
    ].map((request, i) =>
      scheduler.schedule(
        "lane",
        {
          kind: classifySpaceRequest(request),
          priority: hostApi.resolveRequestPriority(request),
        },
        async () => {
          starts.push(i + 1);
          if (i === 0) await gate.promise;
        },
      ),
    );
    assert.equal(
      scheduler.stats("lane").activeReaders,
      priority === "interactive" ? 2 : 1,
    );
    gate.resolve();
    await Promise.all(jobs);
    assert.deepEqual(starts, expected, priority);
  }
});

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeHostFixture() {
  const targets = [];
  let seq = 0;
  const chrome = {
    headless: true,
    bridge: {
      async call(method, params = {}) {
        if (method === "Target.createBrowserContext")
          return { browserContextId: `ctx-${++seq}` };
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
        if (method === "Target.attachToTarget")
          return { sessionId: `session-${++seq}` };
        return {};
      },
    },
  };
  const host = new LinuxHost(chrome);
  const socket = new EventEmitter();
  socket.write = () => {};
  socket.destroyed = false;
  const client = host.add(socket);
  return { host, client };
}

test("classifySpaceRequest separates read-only operations from mutations", () => {
  for (const method of [
    "snapshot",
    "listTabs",
    "listTaskSpaces",
    "getTaskSpace",
    "listProfiles",
    "getPolicy",
    "listCredentialNames",
    "quotaStatus",
  ]) {
    assert.equal(classifySpaceRequest({ method }), "read", method);
  }
  for (const cdpMethod of [
    "DOM.getDocument",
    "DOM.getBoxModel",
    "Accessibility.getFullAXTree",
    "Accessibility.enable",
    "Page.captureScreenshot",
    "Page.printToPDF",
    "Network.getResponseBody",
    "Target.getTargets",
  ]) {
    assert.equal(
      classifySpaceRequest({ method: "cdp", args: [{ method: cdpMethod }] }),
      "read",
      cdpMethod,
    );
  }
  assert.equal(
    classifySpaceRequest({
      method: "cdp",
      args: [{ method: "Runtime.evaluate", readOnly: true, params: {} }],
    }),
    "read",
  );
  assert.equal(
    classifySpaceRequest({
      method: "cdp",
      args: [{ method: "Runtime.evaluate", params: { expression: "1+1" } }],
    }),
    "write",
  );
  for (const cdpMethod of [
    "Input.dispatchMouseEvent",
    "Page.navigate",
    "DOM.focus",
  ]) {
    assert.equal(
      classifySpaceRequest({ method: "cdp", args: [{ method: cdpMethod }] }),
      "write",
      cdpMethod,
    );
  }
  for (const method of [
    "createTab",
    "closeTab",
    "activateTab",
    "adoptTab",
    "storageStateImport",
    "cookieBundleImport",
  ]) {
    assert.equal(classifySpaceRequest({ method }), "write", method);
  }
});

test("4 concurrent reads overlap in parallel (wall-clock ~1x not 4x)", async () => {
  const scheduler = new SpaceScheduler({ readConcurrency: 6 });
  let inFlight = 0;
  let maxInFlight = 0;
  const started = Date.now();
  const results = await Promise.all(
    [1, 2, 3, 4].map((id) =>
      scheduler.schedule("space:1", { kind: "read" }, async () => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await delay(60);
        inFlight -= 1;
        return id;
      }),
    ),
  );
  const elapsed = Date.now() - started;
  assert.deepEqual(results, [1, 2, 3, 4]);
  assert.equal(maxInFlight, 4);
  assert.ok(elapsed < 180, `expected parallel ~60ms, got ${elapsed}ms`);
});

test("write waits for active reads and blocks subsequent reads until complete", async () => {
  const scheduler = new SpaceScheduler({ readConcurrency: 6 });
  const r1Gate = deferred();
  const wGate = deferred();
  const events = [];

  const r1 = scheduler.schedule("space:1", { kind: "read" }, async () => {
    events.push("r1:start");
    await r1Gate.promise;
    events.push("r1:end");
    return "r1";
  });

  // r1 is active; enqueue a write then a subsequent read.
  const w1 = scheduler.schedule("space:1", { kind: "write" }, async () => {
    events.push("w1:start");
    assert.equal(scheduler.stats("space:1").activeReaders, 0);
    await wGate.promise;
    events.push("w1:end");
    return "w1";
  });

  const r2 = scheduler.schedule("space:1", { kind: "read" }, async () => {
    events.push("r2:start");
    assert.equal(scheduler.stats("space:1").activeWriter, false);
    events.push("r2:end");
    return "r2";
  });

  await delay(10);
  assert.deepEqual(events, ["r1:start"]);

  // Release r1: w1 starts exclusively, r2 stays blocked while w1 is running.
  r1Gate.resolve();
  assert.equal(await r1, "r1");
  await delay(10);
  assert.deepEqual(events, ["r1:start", "r1:end", "w1:start"]);

  // Release w1: r2 proceeds.
  wGate.resolve();
  assert.equal(await w1, "w1");
  assert.equal(await r2, "r2");
  assert.deepEqual(events, [
    "r1:start",
    "r1:end",
    "w1:start",
    "w1:end",
    "r2:start",
    "r2:end",
  ]);
});

test("interactive priority overtakes queued bulk requests and aging prevents starvation", async () => {
  let clock = 0;
  const scheduler = new SpaceScheduler({
    readConcurrency: 1,
    agingIntervalMs: 10_000,
    now: () => clock,
  });
  const blockerGate = deferred();
  const order = [];

  const blocker = scheduler.schedule("space:1", { kind: "write" }, async () => {
    await blockerGate.promise;
    order.push("blocker");
  });

  const b1 = scheduler.schedule(
    "space:1",
    { kind: "read", priority: "bulk" },
    async () => order.push("bulk-1"),
  );
  const b2 = scheduler.schedule(
    "space:1",
    { kind: "read", priority: "bulk" },
    async () => order.push("bulk-2"),
  );
  const n1 = scheduler.schedule(
    "space:1",
    { kind: "read", priority: "normal" },
    async () => order.push("normal-1"),
  );
  const i1 = scheduler.schedule(
    "space:1",
    { kind: "read", priority: "interactive" },
    async () => order.push("interactive-1"),
  );

  blockerGate.resolve();
  await Promise.all([blocker, b1, b2, n1, i1]);
  assert.deepEqual(order, [
    "blocker",
    "interactive-1",
    "normal-1",
    "bulk-1",
    "bulk-2",
  ]);

  // Verify anti-starvation aging: bulk queued at t=0 gains +2 tiers at t=20_000
  // and beats a freshly arrived interactive request at t=20_000.
  const blockerGate2 = deferred();
  const agedOrder = [];
  const blocker2 = scheduler.schedule(
    "space:1",
    { kind: "write" },
    async () => {
      await blockerGate2.promise;
    },
  );
  const oldBulk = scheduler.schedule(
    "space:1",
    { kind: "write", priority: "bulk" },
    async () => agedOrder.push("old-bulk"),
  );
  clock = 20_000;
  const freshInteractive = scheduler.schedule(
    "space:1",
    { kind: "write", priority: "interactive" },
    async () => agedOrder.push("fresh-interactive"),
  );
  blockerGate2.resolve();
  await Promise.all([blocker2, oldBulk, freshInteractive]);
  assert.deepEqual(agedOrder, ["old-bulk", "fresh-interactive"]);
});

test("cancellation while queued rejects cleanly with EGO_CANCELLED without deadlocking the lane", async () => {
  const { host, client } = makeHostFixture();
  const blockerGate = deferred();
  let seq = 0;

  host.dispatch = async (_client, request) => {
    seq += 1;
    if (request.id === 1) {
      await blockerGate.promise;
      return "read-1";
    }
    if (request.id === 2) {
      return "write-2-should-not-run";
    }
    return `ok-${request.id}-${seq}`;
  };

  // Active reader #1 holds the read lock.
  const activeRead = host.enqueue(client, {
    id: 1,
    method: "snapshot",
    spaceId: 9,
    args: [],
  });
  // Write #2 queues behind active reader #1, blocking read #3 behind it.
  const queuedWrite = host
    .enqueue(client, {
      id: 2,
      method: "cdp",
      spaceId: 9,
      args: [{ method: "Page.navigate", params: { url: "https://a.test" } }],
    })
    .catch((err) => err);
  const queuedReadBehindWrite = host.enqueue(client, {
    id: 3,
    method: "listTabs",
    spaceId: 9,
    args: [],
  });

  // Cancel queued write #2: it must reject with EGO_CANCELLED and unblock read #3 immediately!
  const cancelRes = await host.enqueue(client, {
    id: 4,
    method: "cancel",
    spaceId: 9,
    args: [2],
  });
  assert.deepEqual(cancelRes, { cancelled: true });

  const cancelledError = await queuedWrite;
  assert.equal(cancelledError.error_code, "EGO_CANCELLED");

  // Read #3 can now proceed in parallel with activeRead even before blockerGate resolves!
  assert.match(await queuedReadBehindWrite, /^ok-3-/);

  blockerGate.resolve();
  assert.equal(await activeRead, "read-1");

  // Lane remains healthy for subsequent writes.
  const afterWrite = await host.enqueue(client, {
    id: 5,
    method: "createTab",
    spaceId: 9,
    args: ["about:blank"],
  });
  assert.match(afterWrite, /^ok-5-/);
});

test("LinuxHost.enqueue runs multiple space reads concurrently while EGO_QUEUE_MODE=global serializes", async () => {
  const { host, client } = makeHostFixture();
  let concurrent = 0;
  let peak = 0;
  host.dispatch = async (_client, request) => {
    concurrent += 1;
    peak = Math.max(peak, concurrent);
    await delay(40);
    concurrent -= 1;
    return request.id;
  };

  const parallelReads = await Promise.all([
    host.enqueue(client, { id: 1, method: "snapshot", spaceId: 5, args: [] }),
    host.enqueue(client, { id: 2, method: "listTabs", spaceId: 5, args: [] }),
    host.enqueue(client, {
      id: 3,
      method: "cdp",
      spaceId: 5,
      args: [{ method: "DOM.getDocument" }],
    }),
    host.enqueue(client, {
      id: 4,
      method: "cdp",
      spaceId: 5,
      args: [{ method: "Runtime.evaluate", readOnly: true }],
    }),
  ]);
  assert.deepEqual(parallelReads, [1, 2, 3, 4]);
  assert.equal(peak, 4);

  const saved = process.env.EGO_QUEUE_MODE;
  process.env.EGO_QUEUE_MODE = "global";
  try {
    let globalPeak = 0;
    let globalActive = 0;
    host.dispatch = async (_client, request) => {
      globalActive += 1;
      globalPeak = Math.max(globalPeak, globalActive);
      await delay(20);
      globalActive -= 1;
      return request.id;
    };
    const serial = await Promise.all([
      host.enqueue(client, {
        id: 10,
        method: "listTabs",
        spaceId: 5,
        args: [],
      }),
      host.enqueue(client, {
        id: 11,
        method: "listTabs",
        spaceId: 6,
        args: [],
      }),
    ]);
    assert.deepEqual(serial, [10, 11]);
    assert.equal(globalPeak, 1);
  } finally {
    if (saved === undefined) delete process.env.EGO_QUEUE_MODE;
    else process.env.EGO_QUEUE_MODE = saved;
  }
});

test("SpaceScheduler releases lane lock even if onStart hook throws", async () => {
  const scheduler = new SpaceScheduler({ readConcurrency: 2 });
  await assert.rejects(
    () =>
      scheduler.schedule(
        "space:onstart-err",
        {
          kind: "write",
          onStart: () => {
            throw new Error("boom in onStart");
          },
        },
        async () => "never",
      ),
    /boom in onStart/,
  );
  // Subsequent write must acquire cleanly without deadlock.
  const out = await scheduler.schedule(
    "space:onstart-err",
    { kind: "write" },
    async () => "ok",
  );
  assert.equal(out, "ok");
});

// The first write acquires immediately. All others wait until the first microtask.
async function checkWriteBurst(rows, releaseAt) {
  let now = 0;
  const q = new SpaceScheduler({ now: () => now, agingIntervalMs: 10 });
  let scores = 0;
  const rank = q.effectivePriority.bind(q);
  q.effectivePriority = (waiter, at) => {
    scores++;
    return rank(waiter, at);
  };
  const starts = [];
  const jobs = rows.map(([priority, at], i) => {
    now = at;
    return q.schedule("burst", { kind: "write", priority }, async () =>
      starts.push(i),
    );
  });
  now = releaseAt;
  await Promise.all(jobs);

  // Independent old full scan: retain the lower sequence on equal scores.
  const pending = rows.map((_, i) => i).slice(1);
  const expected = [0];
  const base = { bulk: 0, normal: 1, interactive: 2 };
  let scans = 1;
  while (pending.length) {
    let winner = 0;
    let best = -1;
    for (const [j, i] of pending.entries()) {
      const [priority, at] = rows[i];
      const score = base[priority] + Math.floor(Math.max(0, now - at) / 10);
      scans++;
      if (score > best) {
        winner = j;
        best = score;
      }
    }
    expected.push(pending.splice(winner, 1)[0]);
  }
  assert.deepEqual(starts, expected);
  return { starts, scores, scans };
}

test("interleaved writes match legacy grants with at most three scores per pick", async (t) => {
  const tiers = ["interactive", "normal", "bulk"];
  for (const n of [1024, 8]) {
    const rows = Array.from({ length: n }, (_, i) => [tiers[i % 3], 0]);
    const { scores, scans } = await checkWriteBurst(rows, 0);
    t.diagnostic(`n=${n} scores: ${scans} -> ${scores}`);
    assert.equal(scans, n === 8 ? 29 : 523777);
    assert.ok(scores >= n && scores <= n * 3);
  }
});

test("aging ties across tiers use sequence; clock rollback scans until empty", async () => {
  const rows = [
    ["normal", 0],
    ["bulk", 10],
    ["normal", 20],
    ["interactive", 30],
    ["bulk", 30],
  ];
  const tied = await checkWriteBurst(rows, 30);
  assert.deepEqual(tied.starts, [0, 1, 2, 3, 4]);
  rows.push(["bulk", 0]);
  const rolled = await checkWriteBurst(rows, 30);
  assert.deepEqual(rolled.starts, [0, 5, 1, 2, 3, 4]);
  assert.equal(rolled.scores, rolled.scans);
});

test("head and middle cancellation plus queued onStart failure release the lane", async () => {
  const q = new SpaceScheduler({ now: () => 0 });
  const starts = [];
  const cancel = [];
  const failure = new Error("hook failed");
  const jobs = Array.from({ length: 6 }, (_, i) =>
    q.schedule(
      "lane",
      {
        kind: "write",
        onCancelHook(fn) {
          cancel[i] = fn;
        },
        onStart() {
          if (i === 2) throw failure;
        },
      },
      async () => starts.push(i),
    ),
  );
  cancel[1]();
  cancel[1]();
  const reason = new Error("removed middle");
  cancel[4](reason);
  assert.equal(q.stats("lane").queued, 3);
  const results = await Promise.allSettled(jobs);
  assert.equal(results[1].reason.error_code, "EGO_CANCELLED");
  assert.equal(results[4].reason, reason);
  assert.equal(results[2].reason, failure);
  assert.deepEqual(starts, [0, 3, 5]);
  assert.deepEqual(q.stats("lane"), {
    activeReaders: 0,
    activeWriter: false,
    queued: 0,
  });
});

test("reentrant enqueue at the same time uses sequence, not link order", async () => {
  const q = new SpaceScheduler({ now: () => 0 });
  const starts = [];
  const write = (i, onCancelHook) =>
    q.schedule("lane", { kind: "write", onCancelHook }, async () =>
      starts.push(i),
    );
  const blocker = write(0);
  let inner;
  const outer = write(1, () => {
    inner = write(2);
  });
  await Promise.all([blocker, outer, inner]);
  assert.deepEqual(starts, [0, 1, 2]);
});
