import assert from "node:assert/strict";
import { test } from "node:test";
import { normalizeQuota } from "../../dist/src/linux/task-spaces.js";

test("quota values only lower host caps", () => {
  const defaults = normalizeQuota();
  assert.deepEqual(defaults, {
    tabs: 8,
    memoryBytes: 1024 * 1024 * 1024,
    downloadBytes: 500 * 1024 * 1024,
    taskMs: 30 * 60_000,
    idleMs: 10 * 60_000,
  });
  assert.deepEqual(normalizeQuota({ tabs: 3, memoryBytes: 10 }), {
    ...defaults,
    tabs: 3,
    memoryBytes: 10,
  });
  assert.equal(normalizeQuota({ tabs: 99 }).tabs, 8);
  assert.equal(normalizeQuota({ tabs: 0 }).tabs, 8);
});
