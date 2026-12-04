import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  WorkspaceLocks,
  workspaceLockKey,
} from "../../dist/src/linux/workspace-lock.js";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function withDirectory(fn) {
  const dir = await mkdtemp(join(tmpdir(), "workspace-lock-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("workspace locks conflict, report the holder and release", async () => {
  await withDirectory(async (dir) => {
    const locks = new WorkspaceLocks(dir, "host-a");
    const first = await locks.acquire("dataset-build", { ttlMs: 5_000 });
    assert.equal(first.fence, 1);
    assert.equal(first.hostInstanceId, "host-a");
    assert.equal(first.name, "dataset-build");

    await assert.rejects(
      () => locks.acquire("dataset-build"),
      (error) => {
        assert.equal(error.error_code, "EGO_WORKSPACE_LOCKED");
        assert.equal(error.details.holder, first.lockId);
        assert.equal(error.details.name, "dataset-build");
        assert.ok(error.details.retryAfter > 0);
        return true;
      },
    );

    assert.deepEqual(await locks.release(first.lockId), { released: true });
    assert.deepEqual(await locks.release(first.lockId), { released: false });

    const relocked = await locks.acquire("dataset-build", { ttlMs: 5_000 });
    assert.ok(relocked.fence > first.fence);
    await locks.release(relocked.lockId);
  });
});

test("waitMs polls until an expiring lock is reclaimed", async () => {
  await withDirectory(async (dir) => {
    const locks = new WorkspaceLocks(dir, "host-a");
    const first = await locks.acquire("slow-build", { ttlMs: 40 });
    const started = Date.now();
    const second = await locks.acquire("slow-build", {
      ttlMs: 5_000,
      waitMs: 2_000,
    });
    assert.ok(Date.now() - started >= 20);
    assert.notEqual(second.lockId, first.lockId);
    assert.ok(second.fence > first.fence);
    await locks.release(second.lockId);
  });
});

test("expired locks can be re-acquired and renew extends the TTL", async () => {
  await withDirectory(async (dir) => {
    const locks = new WorkspaceLocks(dir, "host-a");
    const first = await locks.acquire("ttl", { ttlMs: 30 });
    await sleep(60);
    const second = await locks.acquire("ttl", { ttlMs: 5_000 });
    assert.ok(second.fence > first.fence);
    await locks.release(second.lockId);

    const renewed = await locks.acquire("renew", { ttlMs: 40 });
    const extended = await locks.renew(renewed.lockId, 5_000);
    assert.ok(extended.expiresAt > renewed.expiresAt);
    await sleep(80);
    await assert.rejects(
      () => locks.acquire("renew"),
      (error) => error.error_code === "EGO_WORKSPACE_LOCKED",
    );
    await locks.release(renewed.lockId);
    await assert.rejects(
      () => locks.renew(renewed.lockId, 5_000),
      (error) => error.error_code === "EGO_LOCK_LOST",
    );
  });
});

test("a stale holder pid is reclaimed and the fence stays monotonic", async () => {
  await withDirectory(async (dir) => {
    const locks = new WorkspaceLocks(dir, "host-a");
    const key = workspaceLockKey("stale-workspace");
    await mkdir(join(dir, "locks"), { recursive: true, mode: 0o700 });
    await writeFile(
      join(dir, "locks", `ws-${key}.json`),
      JSON.stringify({
        lockId: "dead-lock",
        pid: 2 ** 31 - 1,
        hostInstanceId: "host-zombie",
        expiresAt: Date.now() + 60_000,
        fence: 7,
        createdAt: Date.now(),
      }),
      { mode: 0o600 },
    );

    const lock = await locks.acquire("stale-workspace", { ttlMs: 5_000 });
    assert.notEqual(lock.lockId, "dead-lock");
    assert.ok(lock.fence > 7);
    const info = await stat(join(dir, "locks", `ws-${key}.json`));
    assert.equal(info.mode & 0o777, 0o600);
    await locks.release(lock.lockId);
  });
});

test("list returns live locks and drops expired entries", async () => {
  await withDirectory(async (dir) => {
    const locks = new WorkspaceLocks(dir, "host-a");
    const first = await locks.acquire("alpha", { ttlMs: 5_000 });
    const second = await locks.acquire("beta", { ttlMs: 30 });
    assert.deepEqual(
      (await locks.list()).map((lock) => lock.lockId).sort(),
      [first.lockId, second.lockId].sort(),
    );
    await sleep(60);
    assert.deepEqual(
      (await locks.list()).map((lock) => lock.lockId),
      [first.lockId],
    );
    await locks.release(first.lockId);
    assert.deepEqual(await locks.list(), []);
  });
});

test("invalid names and lock ids are rejected", async () => {
  await withDirectory(async (dir) => {
    const locks = new WorkspaceLocks(dir, "host-a");
    await assert.rejects(() => locks.acquire(""), TypeError);
    await assert.rejects(() => locks.acquire("   "), TypeError);
    await assert.rejects(() => locks.renew(""), TypeError);
    await assert.rejects(() => locks.release(""), TypeError);
  });
});
