import assert from "node:assert/strict";
import { test } from "node:test";
import { compare } from "./compare.mjs";

function report(overrides = {}) {
  return {
    machineId: "machine-1",
    fixtures: { list: { sha256: "aaa", bytes: 10 } },
    tokens: {
      list: {
        full_page: { tokens_v1: 100, tokens_b4: 100 },
        only_within_viewport: { tokens_v1: 50 },
      },
    },
    metrics: {
      "snapshot.first.list": { n: 20, median: 10, p95: 20 },
      "goto.list": { n: 20, median: 5, p95: 10 },
    },
    ...overrides,
  };
}

function baseline(overrides = {}) {
  return {
    machineId: "machine-1",
    fixtures: { list: { sha256: "aaa", bytes: 10 } },
    tokens: {
      list: {
        full_page: { tokens_v1: 100, tokens_b4: 100 },
        only_within_viewport: { tokens_v1: 50 },
      },
    },
    latency: {
      "machine-1": {
        "snapshot.first.list": { median: 10, p95: 20 },
        "goto.list": { median: 5, p95: 10 },
      },
    },
    ...overrides,
  };
}

test("matching reports pass", () => {
  const result = compare(report(), baseline());
  assert.equal(result.exitCode, 0);
  assert.equal(result.failures.length, 0);
});

test("a token increase over 5% fails and names the entry", () => {
  const current = report();
  current.tokens.list.full_page.tokens_v1 = 110;
  const result = compare(current, baseline());
  assert.equal(result.exitCode, 1);
  assert.equal(result.failures[0].name, "tokens.list.full_page.tokens_v1");
});

test("snapshot p95 needs both the relative and absolute budget", () => {
  const slow = report();
  slow.metrics["snapshot.first.list"].p95 = 46;
  assert.equal(compare(slow, baseline()).exitCode, 1);

  const tiny = report();
  tiny.metrics["snapshot.first.list"].p95 = 30;
  const result = compare(tiny, baseline());
  assert.equal(result.exitCode, 0);
  assert.equal(result.failures.length, 0);
});

test("other metrics warn rather than fail, and small n is skipped", () => {
  const slow = report();
  slow.metrics["goto.list"].p95 = 70;
  const warning = compare(slow, baseline());
  assert.equal(warning.exitCode, 0);
  assert.equal(warning.warnings.length, 1);

  const few = report();
  few.metrics["goto.list"].n = 5;
  few.metrics["goto.list"].p95 = 100;
  const skipped = compare(few, baseline());
  assert.equal(skipped.exitCode, 0);
  assert.ok(skipped.skipped.some((entry) => entry.name === "goto.list"));
});

test("fixture hash mismatch exits 3 and machine mismatch skips latency", () => {
  const changed = report();
  changed.fixtures.list.sha256 = "bbb";
  assert.equal(compare(changed, baseline()).exitCode, 3);

  const otherMachine = report({ machineId: "machine-2" });
  otherMachine.metrics["goto.list"].p95 = 1000;
  const result = compare(otherMachine, baseline());
  assert.equal(result.exitCode, 0);
  assert.ok(result.skipped.some((entry) => entry.name === "machineId"));
});

test("a fixture missing from the baseline is skipped, not failed", () => {
  const current = report();
  current.fixtures.oopif = { sha256: "ccc", bytes: 20 };
  const result = compare(current, baseline());
  assert.equal(result.exitCode, 0);
  assert.ok(result.skipped.some((entry) => entry.name === "fixtures.oopif"));
});

test("nested token modes are compared per mode", () => {
  const current = report();
  current.tokens.list.full_page = {
    legacy: { tokens_v1: 100 },
    full: { tokens_v1: 110 },
  };
  const base = baseline();
  base.tokens.list.full_page = {
    legacy: { tokens_v1: 100 },
    full: { tokens_v1: 100 },
  };
  const result = compare(current, base);
  assert.equal(result.exitCode, 1);
  assert.equal(result.failures[0].name, "tokens.list.full_page.full.tokens_v1");
});
