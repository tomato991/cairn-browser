import assert from "node:assert/strict";
import { test } from "node:test";
import { percentileNearestRank, summarize } from "./stats.mjs";

test("nearest-rank percentiles pick the expected order statistics", () => {
  const values = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  assert.equal(percentileNearestRank(values, 50), 5);
  assert.equal(percentileNearestRank(values, 95), 10);
  assert.equal(percentileNearestRank([7], 99), 7);
  assert.equal(percentileNearestRank([], 50), undefined);
  assert.equal(percentileNearestRank([10, 1, 5], 50), 5);
});

test("summarize reports spread and flags noisy samples", () => {
  const summary = summarize([1, 2, 3, 4, 100]);
  assert.equal(summary.n, 5);
  assert.equal(summary.min, 1);
  assert.equal(summary.median, 3);
  assert.equal(summary.p95, 100);
  assert.equal(summary.max, 100);
  assert.ok(summary.noise > 0.5);
  assert.equal(summary.unstable, true);
  const stable = summarize([10, 11, 12]);
  assert.equal(stable.unstable, false);
  assert.deepEqual(summarize([]), {
    n: 0,
    skipped: true,
    reason: "no samples",
  });
});
