import assert from "node:assert/strict";
import { test } from "node:test";
import {
  preflightDataIr,
  validateIrResourceCounts,
  DEFAULT_PREFLIGHT_BUDGET,
} from "../../dist/src/worker/preflight.js";

test("accepts valid pure data IR and returns recursively frozen null-proto object", () => {
  const res = preflightDataIr(
    '({ version: 1, vertices: 120, name: "cube", offset: -1.5, zero: -0, flags: [true, false, null], textures: [{ width: 64, height: 64, channels: 4 }] })',
  );
  assert.equal(res.ok, true);
  assert.equal(Object.getPrototypeOf(res.ir), null);
  assert.equal(Object.isFrozen(res.ir), true);
  assert.equal(Object.isFrozen(res.ir.flags), true);
  assert.equal(Object.isFrozen(res.ir.textures[0]), true);
  assert.equal(Object.is(res.ir.zero, 0), true);
  assert.equal(res.ir.offset, -1.5);
  assert.equal(res.stats.astNodes > 0, true);
});

test("rejects directives, unsafe integer literals, duplicate keys, and forbidden keys", () => {
  const cases = [
    '"use strict"',
    '"use strict"; ({ a: 1 })',
    "({ n: 9007199254740993 })",
    "({ n: 9007199254740993.0 })",
    "({ n: -9007199254740993 })",
    "({ n: 0x20000000000001 })",
    "({ n: 1_000_000_000_000_000_000 })",
    "({ a: 1, a: 2 })",
    '({ a: 1, "a": 2 })',
    "({ a: 1, \\u0061: 2 })",
    '({ 1e3: 1, "1000": 2 })',
    '({ "__proto__": { polluted: true } })',
    "({ constructor: {} })",
    "({ prototype: {} })",
    "({ get x() { return 1; } })",
    "({ set x(v) {} })",
    "({ m() { return 1; } })",
    "({ [foo]: 1 })",
    "({ ...bar })",
    "[,1]",
    "[...a]",
    "({ r: /abc/g })",
    "({ b: 10n })",
    "({ t: `hello ${1}` })",
    "(() => 1)()",
    "process.exit(1)",
    "import('node:fs')",
    "globalThis",
    "({ a: 1 + 2 })",
    "({ a: !false })",
    "",
    "   ",
  ];
  for (const src of cases) {
    const res = preflightDataIr(src);
    assert.equal(res.ok, false, `expected reject for: ${src}`);
  }
});

test("rejects deep nesting and returns PREFLIGHT_DEPTH_EXCEEDED without crashing", () => {
  const depth = 60;
  const src = "[".repeat(depth) + "1" + "]".repeat(depth);
  const res = preflightDataIr(src);
  assert.equal(res.ok, false);
  assert.equal(res.code, "PREFLIGHT_DEPTH_EXCEEDED");

  const hugeDepth = 5000;
  const hugeSrc = "[".repeat(hugeDepth) + "1" + "]".repeat(hugeDepth);
  const res2 = preflightDataIr(hugeSrc, { maxInputBytes: 50_000 });
  assert.equal(res2.ok, false);
  assert.equal(res2.code, "PREFLIGHT_DEPTH_EXCEEDED");
});

test("enforces overflow-safe resource budgets", () => {
  const overflow = validateIrResourceCounts(
    { textures: [{ width: 2 ** 30, height: 2 ** 30, channels: 4 }] },
    DEFAULT_PREFLIGHT_BUDGET,
  );
  assert.equal(overflow.ok, false);
  assert.equal(overflow.code, "PREFLIGHT_TEXTURE_OVERFLOW");

  const verts = preflightDataIr("({ vertices: 1000001 })");
  assert.equal(verts.ok, false);
  assert.equal(verts.code, "PREFLIGHT_VERTEX_BUDGET_EXCEEDED");

  const tooManyNodes = preflightDataIr(`[${"0,".repeat(50)}0]`, {
    maxAstNodes: 20,
  });
  assert.equal(tooManyNodes.ok, false);
  assert.equal(tooManyNodes.code, "PREFLIGHT_NODE_BUDGET_EXCEEDED");

  const tooLargeInput = preflightDataIr(`"${"a".repeat(300)}"`, {
    maxInputBytes: 100,
  });
  assert.equal(tooLargeInput.ok, false);
  assert.equal(tooLargeInput.code, "PREFLIGHT_INPUT_TOO_LARGE");
});

test("rejects >= 1000 adversarial AST, arithmetic, call, and budget payloads with 0 leaks", () => {
  const templates = [
    (i) => `globalThis.pwn${i}()`,
    (i) => `({ fn: () => ${i} })`,
    (i) => `({ val: 1 + ${i} })`,
    (i) => `({ ["k${i}"]: ${i} })`,
    (i) => `({ a: \`x${i}\` })`,
    (i) => `({ n: ${9007199254740992n + BigInt(i + 1)} })`,
    (i) => `({ b: ${i}n })`,
    (i) => `({ r: /re${i}/ })`,
    (i) => `({ __proto__: { id: ${i} } })`,
    (i) => `({ a: ${i}, "a": ${i + 1} })`,
  ];
  let rejected = 0;
  for (let i = 0; i < 105; i += 1) {
    for (const tpl of templates) {
      const payload = tpl(i);
      const res = preflightDataIr(payload);
      assert.equal(res.ok, false, `unexpectedly accepted: ${payload}`);
      rejected += 1;
    }
  }
  assert.ok(rejected >= 1000);
});
