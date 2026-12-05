import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  AccountLocks,
  PriorityAgedSemaphore,
  Semaphore,
  accountKey,
} from "../../dist/src/linux/locks.js";

test("account locks conflict, expire and advance the fence", async () => {
  const dir = await mkdtemp(join(tmpdir(), "locks-"));
  try {
    const locks = new AccountLocks(dir);
    const first = await locks.acquire("https://a.test", "alice", { ttlMs: 50 });
    await assert.rejects(
      locks.acquire("https://a.test", "alice"),
      (error) => error.error_code === "EGO_ACCOUNT_LOCKED",
    );
    await new Promise((resolve) => setTimeout(resolve, 70));
    const second = await locks.acquire("https://a.test", "alice", {
      ttlMs: 50,
    });
    assert.ok(second.fence > first.fence);
    await assert.rejects(
      locks.renew(first.lockId),
      (error) => error.error_code === "EGO_LOCK_LOST",
    );
    await locks.release(second.lockId);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("space locks verify expected lock ids and persist across reload", async () => {
  const dir = await mkdtemp(join(tmpdir(), "locks-"));
  try {
    const locks = new AccountLocks(dir);
    const lock = await locks.acquire("https://b.test", "bob", {
      spaceId: 7,
      ttlMs: 5000,
    });
    await locks.verify(7, [lock.lockId]);
    const reloaded = new AccountLocks(dir);
    await reloaded.load();
    await reloaded.verify(7, [lock.lockId]);
    await reloaded.release(lock.lockId);
    await assert.rejects(
      reloaded.verify(7, [lock.lockId]),
      (error) => error.error_code === "EGO_LOCK_LOST",
    );
    assert.equal(accountKey("x", " y "), accountKey("x", "y"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Semaphore backward compatibility, idempotent release, and stats baseline", async () => {
  assert.throws(() => new Semaphore(0), RangeError);
  assert.throws(() => new Semaphore({ permits: -2 }), RangeError);

  const sem = new PriorityAgedSemaphore(2);
  assert.ok(sem instanceof Semaphore);
  assert.equal(sem.permits, 2);
  assert.equal(sem.available, 2);
  assert.deepEqual(sem.stats(), {
    active: 0,
    queued: 0,
    byPriority: { interactive: 0, normal: 0, bulk: 0 },
    agedPromotions: 0,
  });

  const rel1 = await sem.acquire();
  const rel2 = await sem.acquire();
  assert.equal(sem.available, 0);
  assert.equal(sem.stats().active, 2);

  let thirdStarted = false;
  const thirdPromise = sem.acquire().then((release) => {
    thirdStarted = true;
    return release;
  });
  assert.equal(sem.stats().queued, 1);
  assert.deepEqual(sem.stats().byPriority, {
    interactive: 0,
    normal: 1,
    bulk: 0,
  });
  assert.equal(thirdStarted, false);

  // Double-release must be idempotent and never leak or over-credit permits.
  rel1();
  rel1();
  const rel3 = await thirdPromise;
  assert.equal(thirdStarted, true);
  assert.equal(sem.stats().active, 2);
  assert.equal(sem.stats().queued, 0);

  rel2();
  rel3();
  assert.equal(sem.stats().active, 0);
  assert.equal(sem.available, 2);

  const value = await sem.run(async () => 42);
  assert.equal(value, 42);
  assert.equal(sem.stats().active, 0);
});

test("Semaphore priority ordering: interactive preempts normal and bulk", async () => {
  const sem = new Semaphore(1);
  const holder = await sem.acquire();
  const order = [];

  const tasks = [
    sem.run(() => order.push("bulk-1"), { priority: "bulk" }),
    sem.run(() => order.push("normal-1"), { priority: "normal" }),
    sem.run(() => order.push("bulk-2"), { priority: "bulk" }),
    sem.run(() => order.push("interactive-1"), { priority: "interactive" }),
    sem.run(() => order.push("normal-2")),
    sem.run(() => order.push("interactive-2"), { priority: "interactive" }),
  ];

  assert.deepEqual(sem.stats(), {
    active: 1,
    queued: 6,
    byPriority: { interactive: 2, normal: 2, bulk: 2 },
    agedPromotions: 0,
  });

  holder();
  await Promise.all(tasks);

  assert.deepEqual(order, [
    "interactive-1",
    "interactive-2",
    "normal-1",
    "normal-2",
    "bulk-1",
    "bulk-2",
  ]);
  assert.equal(sem.stats().active, 0);
  assert.equal(sem.stats().queued, 0);
});

test("Semaphore per-tenant Round-Robin fairness across 3 spaces", async () => {
  const sem = new Semaphore(1);
  const holder = await sem.acquire();
  const order = [];

  // Space-1 floods 4 requests; space-2 sends 2; space-3 sends 1.
  const jobs = [
    sem.run(() => order.push("s1-1"), { tenantId: "space-1" }),
    sem.run(() => order.push("s1-2"), { tenantId: "space-1" }),
    sem.run(() => order.push("s1-3"), { tenantId: "space-1" }),
    sem.run(() => order.push("s1-4"), { tenantId: "space-1" }),
    sem.run(() => order.push("s2-1"), { tenantId: "space-2" }),
    sem.run(() => order.push("s3-1"), { tenantId: "space-3" }),
    sem.run(() => order.push("s2-2"), { tenantId: "space-2" }),
  ];

  holder();
  await Promise.all(jobs);

  assert.deepEqual(order, [
    "s1-1",
    "s2-1",
    "s3-1",
    "s1-2",
    "s2-2",
    "s1-3",
    "s1-4",
  ]);
});

test("Semaphore aging promotes bulk waiters to prevent starvation under continuous traffic", async () => {
  let clock = 1_000;
  const sem = new Semaphore({
    permits: 1,
    agingMs: 5_000,
    now: () => clock,
  });

  const holder = await sem.acquire();
  const order = [];

  // Enqueue bulk at t=1000.
  const agedBulk = sem.run(() => order.push("aged-bulk"), {
    priority: "bulk",
    tenantId: "space-bulk",
  });

  // Advance +5000ms: bulk promotes 1 tier (bulk -> normal).
  clock = 6_000;
  assert.deepEqual(sem.stats(), {
    active: 1,
    queued: 1,
    byPriority: { interactive: 0, normal: 1, bulk: 0 },
    agedPromotions: 1,
  });

  // Enqueue a normal waiter at t=7000 (waits only 4000ms by t=11_000, so it does not age).
  clock = 7_000;
  const freshNormal = sem.run(() => order.push("fresh-normal"), {
    priority: "normal",
    tenantId: "space-normal",
  });

  // Advance to t=11_000 (10_000ms total wait for bulk): bulk promotes to interactive.
  clock = 11_000;
  const freshInteractive = sem.run(() => order.push("fresh-interactive"), {
    priority: "interactive",
    tenantId: "space-interactive",
  });
  assert.deepEqual(sem.stats(), {
    active: 1,
    queued: 3,
    byPriority: { interactive: 2, normal: 1, bulk: 0 },
    agedPromotions: 2,
  });

  holder();
  await Promise.all([agedBulk, freshNormal, freshInteractive]);

  // agedBulk (promoted to interactive, cursor starts before space-bulk) runs first,
  // followed by freshInteractive (same interactive tier), then freshNormal.
  assert.deepEqual(order, ["aged-bulk", "fresh-interactive", "fresh-normal"]);
  assert.equal(sem.stats().agedPromotions, 2);

  // Also verify per-acquire agingMs override works independently.
  const holder2 = await sem.acquire();
  const customOrder = [];
  const fastAgingBulk = sem.run(() => customOrder.push("fast-bulk"), {
    priority: "bulk",
    agingMs: 1_000,
    tenantId: "t-fast",
  });
  clock += 2_000;
  const newerInteractive = sem.run(() => customOrder.push("newer-int"), {
    priority: "interactive",
    tenantId: "t-int",
  });
  holder2();
  await Promise.all([fastAgingBulk, newerInteractive]);
  assert.deepEqual(customOrder, ["fast-bulk", "newer-int"]);
});

test("Semaphore AbortSignal and timeoutMs cancel cleanly with zero permit leak", async () => {
  const sem = new Semaphore(2);

  // Pre-aborted signal must reject immediately without consuming a permit.
  const preAborted = new AbortController();
  preAborted.abort(new Error("already aborted"));
  await assert.rejects(
    sem.acquire({ signal: preAborted.signal }),
    (err) => err.name === "AbortError" && err.error_code === "EGO_CANCELLED",
  );
  assert.equal(sem.stats().active, 0);
  assert.equal(sem.available, 2);

  // Occupy both permits.
  const rel1 = await sem.acquire();
  const rel2 = await sem.acquire();

  // Zero timeout while saturated rejects immediately without queuing.
  await assert.rejects(
    sem.acquire({ timeoutMs: 0 }),
    (err) => err.name === "TimeoutError" && err.error_code === "EGO_TIMEOUT",
  );
  assert.equal(sem.stats().queued, 0);

  // Queue an abortable waiter and a timed-out waiter alongside a healthy waiter.
  const ac = new AbortController();
  const abortedWaiter = sem.acquire({
    signal: ac.signal,
    tenantId: "abort-space",
  });
  const timedOutWaiter = sem.acquire({
    timeoutMs: 25,
    tenantId: "timeout-space",
  });
  const healthyWaiter = sem.acquire({
    timeoutMs: 2_000,
    tenantId: "healthy-space",
  });
  assert.equal(sem.stats().queued, 3);

  ac.abort(new Error("client disconnected"));
  await assert.rejects(
    abortedWaiter,
    (err) => err.name === "AbortError" && err.error_code === "EGO_CANCELLED",
  );
  assert.equal(sem.stats().queued, 2);

  await assert.rejects(
    timedOutWaiter,
    (err) => err.name === "TimeoutError" && err.error_code === "EGO_TIMEOUT",
  );
  assert.equal(sem.stats().queued, 1);

  // Release permits and ensure healthy waiter acquires cleanly and all permits return.
  rel1();
  rel2();
  const rel3 = await healthyWaiter;
  assert.equal(sem.stats().active, 1);
  rel3();
  assert.equal(sem.stats().active, 0);
  assert.equal(sem.stats().queued, 0);

  // Verify full permit capacity is intact (zero permit leak).
  const check1 = await sem.acquire();
  const check2 = await sem.acquire();
  assert.equal(sem.available, 0);
  check1();
  check2();
  assert.equal(sem.available, 2);
});
