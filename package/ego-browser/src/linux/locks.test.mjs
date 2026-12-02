import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AccountLocks, accountKey } from "../../dist/src/linux/locks.js";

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
