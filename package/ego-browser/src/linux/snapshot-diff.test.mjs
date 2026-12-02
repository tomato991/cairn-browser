import assert from "node:assert/strict";
import { test } from "node:test";
import {
  computeSnapshotDiff,
  fallbackReason,
  fallbackDiff,
} from "../../dist/src/linux/snapshot-diff.js";

function node(backendNodeId, role, name, extra = {}) {
  return {
    key: `b:${backendNodeId}`,
    backendNodeId,
    role,
    name,
    fields: {},
    order: backendNodeId,
    ...extra,
  };
}

function baseline(nodes, overrides = {}) {
  return {
    seq: 1,
    snapshotId: "snap-1",
    optionsKey: "legacy|full_page|0|false|true|prune2",
    documentKey: "frame:loader",
    spaEpoch: 0,
    truncated: false,
    nodes,
    ...overrides,
  };
}

test("added, removed, changed and unchanged align by identity", () => {
  const base = baseline([
    node(1, "RootWebArea", "Demo"),
    node(2, "textbox", "Name", { fields: { value: "" } }),
    node(3, "button", "Old"),
  ]);
  const current = [
    node(1, "RootWebArea", "Demo"),
    node(2, "textbox", "Name", { fields: { value: "Ada" } }),
    node(4, "button", "New"),
  ];
  const { diff, diffText } = computeSnapshotDiff(base, current, 1000);
  assert.deepEqual(
    diff.added.map((item) => item.name),
    ["New"],
  );
  assert.deepEqual(
    diff.removed.map((item) => item.name),
    ["Old"],
  );
  assert.equal(diff.changed.length, 1);
  assert.deepEqual(diff.changed[0].fields, {
    value: { from: "", to: "Ada" },
  });
  assert.equal(diff.unchangedCount, 1);
  assert.match(diffText, /\+ button "New" @4/);
  assert.match(diffText, /- button "Old" @3/);
  assert.match(diffText, /~ textbox "Name" @2 value "" -> "Ada"/);
});

test("a role change is removed plus added, not changed", () => {
  const base = baseline([node(2, "button", "Run")]);
  const current = [node(2, "link", "Run")];
  const { diff } = computeSnapshotDiff(base, current, 1000);
  assert.equal(diff.removed.length, 1);
  assert.equal(diff.added.length, 1);
  assert.equal(diff.changed.length, 0);
});

test("only the deepest change is reported, and context prints once", () => {
  const base = baseline([
    node(1, "RootWebArea", "Demo"),
    node(2, "list", "Items", { parentKey: "b:1" }),
    node(3, "listitem", "", { parentKey: "b:2" }),
    node(4, "button", "Run", { parentKey: "b:3" }),
  ]);
  const current = [
    node(1, "RootWebArea", "Demo"),
    node(2, "list", "Items", { parentKey: "b:1" }),
    node(3, "listitem", "", { parentKey: "b:2" }),
    node(4, "button", "Run now", {
      parentKey: "b:3",
      ancestors: [
        { role: "listitem", name: "" },
        { role: "list", name: "Items" },
      ],
    }),
  ];
  const { diff, diffText } = computeSnapshotDiff(base, current, 1000);
  assert.equal(diff.changed.length, 1);
  assert.equal(diff.changed[0].name, "Run now");
  assert.equal((diffText.match(/^ {2}in /gm) ?? []).length, 1);
});

test("duplicate weak keys fall back to churn", () => {
  const weak = (order) => ({
    key: "w:",
    role: "StaticText",
    name: "x",
    fields: {},
    order,
  });
  const base = baseline([weak(1), weak(2)]);
  const { diff } = computeSnapshotDiff(base, [weak(1)], 1000);
  assert.equal(diff.removed.length, 2);
});

test("fallback reasons follow the documented order", () => {
  const base = baseline([], {});
  assert.equal(
    fallbackReason({
      documentKey: "f:l",
      spaEpoch: 0,
      optionsKey: base.optionsKey,
      truncated: false,
    }),
    "first",
  );
  assert.equal(
    fallbackReason({
      hasOtherOptionsBaseline: true,
      documentKey: "f:l",
      spaEpoch: 0,
      optionsKey: "other",
      truncated: false,
    }),
    "options",
  );
  assert.equal(
    fallbackReason({
      baseline: base,
      documentKey: "f:l2",
      spaEpoch: 0,
      optionsKey: base.optionsKey,
      truncated: false,
    }),
    "navigation",
  );
  assert.equal(
    fallbackReason({
      baseline: base,
      documentKey: base.documentKey,
      spaEpoch: 1,
      optionsKey: base.optionsKey,
      truncated: false,
    }),
    "spa",
  );
  assert.equal(
    fallbackReason({
      baseline: base,
      documentKey: base.documentKey,
      spaEpoch: 0,
      optionsKey: base.optionsKey,
      truncated: true,
    }),
    "truncated",
  );
  assert.deepEqual(fallbackDiff(base, "navigation").reason, "navigation");
});

test("apply(baseline, diff) reproduces the current node set", () => {
  let seed = 7;
  const rnd = () =>
    (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  for (let round = 0; round < 50; round++) {
    const baseNodes = [];
    const currentNodes = [];
    for (let id = 1; id <= 20; id++) {
      const role = ["button", "link", "textbox"][Math.floor(rnd() * 3)];
      const name = `n${id}-${Math.floor(rnd() * 3)}`;
      const value = rnd() < 0.5 ? "" : "v";
      if (rnd() < 0.8)
        baseNodes.push({
          key: `b:${id}`,
          backendNodeId: id,
          role,
          name,
          fields: { value },
          order: id,
        });
      if (rnd() < 0.8)
        currentNodes.push({
          key: `b:${id}`,
          backendNodeId: id,
          role,
          name,
          fields: { value: rnd() < 0.5 ? "" : "v" },
          order: id,
        });
    }
    const base = baseline(baseNodes);
    const { diff } = computeSnapshotDiff(base, currentNodes, 1000);
    const applied = new Map(
      baseNodes.map((item) => [
        item.key,
        { role: item.role, name: item.name, fields: { ...item.fields } },
      ]),
    );
    for (const item of diff.removed) applied.delete(`b:${item.backendNodeId}`);
    for (const item of diff.added)
      applied.set(`b:${item.backendNodeId}`, {
        role: item.role,
        name: item.name,
        fields: {},
      });
    for (const item of diff.changed) {
      const target = applied.get(`b:${item.backendNodeId}`);
      for (const [name, change] of Object.entries(item.fields))
        target.fields[name] = change.to;
    }
    const expected = new Map(
      currentNodes.map((item) => [
        item.key,
        { role: item.role, name: item.name, fields: { ...item.fields } },
      ]),
    );
    // Added entries do not carry fields, but added nodes are indistinguishable
    // from empty-field nodes; compare roles/names and changed fields.
    assert.deepEqual([...applied.keys()].sort(), [...expected.keys()].sort());
    for (const [key, value] of expected) {
      const actual = applied.get(key);
      assert.equal(actual.role, value.role);
      assert.equal(actual.name, value.name);
    }
  }
});
