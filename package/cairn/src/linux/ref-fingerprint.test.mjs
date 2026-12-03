import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildFingerprints,
  indexAmongSiblings,
  landmarkPath,
  matchFingerprint,
  normalizeName,
} from "../../dist/src/linux/ref-fingerprint.js";

const n = (depth, role, name, extra = {}) => ({ depth, role, name, ...extra });

function cands(fps, refPrefix = "e") {
  return [...fps.entries()].map(([id, fp]) => ({
    ...fp,
    refId: `${refPrefix}${id}`,
  }));
}

test("normalizeName trims, folds whitespace, NFC, strips zero-width, lowercases", () => {
  assert.equal(normalizeName("  Hello \n\t  World  "), "hello world");
  assert.equal(normalizeName("Cafe\u0301"), "caf\u00e9");
  assert.equal(normalizeName("Sa\u200Bve\uFEFF"), "save");
  assert.equal(normalizeName(undefined), "");
  assert.equal(normalizeName("x".repeat(2000)).length, 512);
});

test("landmarkPath is nearest-first and capped at 3", () => {
  const nodes = [
    n(0, "banner", "Top"),
    n(1, "main", ""),
    n(2, "form", "Login"),
    n(3, "dialog", "Confirm"),
    n(4, "generic", "wrap"),
    n(5, "button", "OK"),
  ];
  assert.deepEqual(landmarkPath(nodes, 5), [
    "dialog:confirm",
    "form:login",
    "main",
  ]);
  assert.deepEqual(landmarkPath(nodes, 2), ["main", "banner:top"].slice(0, 2));
  assert.deepEqual(landmarkPath(nodes, 0), []);
  assert.deepEqual(landmarkPath(nodes, 99), []);
});

test("landmarkPath ignores landmark siblings that are not ancestors", () => {
  const nodes = [
    n(0, "navigation", "A"),
    n(1, "link", "x"),
    n(0, "main", "B"),
    n(1, "button", "go"),
  ];
  assert.deepEqual(landmarkPath(nodes, 3), ["main:b"]);
});

test("indexAmongSiblings counts same-role siblings and skips descendants", () => {
  const nodes = [
    n(0, "list", ""),
    n(1, "button", "a"),
    n(2, "button", "inner"),
    n(1, "link", "l"),
    n(1, "button", "b"),
    n(1, "button", "c"),
    n(0, "list", ""),
    n(1, "button", "d"),
  ];
  assert.equal(indexAmongSiblings(nodes, 1), 0);
  assert.equal(indexAmongSiblings(nodes, 2), 0);
  assert.equal(indexAmongSiblings(nodes, 4), 1);
  assert.equal(indexAmongSiblings(nodes, 5), 2);
  assert.equal(indexAmongSiblings(nodes, 7), 0);
  assert.equal(indexAmongSiblings(nodes, 6), 1);
});

test("uniqueAtCapture reflects same frame/role/name/landmarkPath groups", () => {
  const nodes = [
    n(0, "main", ""),
    n(1, "button", "Save", { backendNodeId: 1 }),
    n(1, "button", " save ", { backendNodeId: 2 }),
    n(1, "button", "Cancel", { backendNodeId: 3 }),
    n(0, "form", "F"),
    n(1, "button", "Save", { backendNodeId: 4 }),
  ];
  const fps = buildFingerprints(nodes);
  assert.equal(fps.size, 4);
  assert.equal(fps.get(1).uniqueAtCapture, false);
  assert.equal(fps.get(2).uniqueAtCapture, false);
  assert.equal(fps.get(3).uniqueAtCapture, true);
  assert.equal(fps.get(4).uniqueAtCapture, true);
  assert.equal(fps.get(2).name, " save ");
});

test("nodes without backendNodeId count for uniqueness but get no fingerprint", () => {
  const nodes = [
    n(0, "button", "Go", { backendNodeId: 1 }),
    n(0, "button", "Go"),
  ];
  const fps = buildFingerprints(nodes);
  assert.equal(fps.size, 1);
  assert.equal(fps.get(1).uniqueAtCapture, false);
});

test("attributes are captured on the fingerprint", () => {
  const fps = buildFingerprints([
    n(0, "textbox", "Email", {
      backendNodeId: 7,
      frameId: "F1",
      attrs: { id: "em", testid: "t-em", name: "email" },
    }),
  ]);
  const fp = fps.get(7);
  assert.equal(fp.id, "em");
  assert.equal(fp.testid, "t-em");
  assert.equal(fp.attrName, "email");
  assert.equal(fp.frameId, "F1");
});

test("id beats testid beats attrName beats name+path beats name", () => {
  const target = {
    role: "button",
    normalizedName: "ok",
    landmarkPath: ["main"],
    id: "i1",
    testid: "t1",
    attrName: "a1",
    index: 0,
    uniqueAtCapture: true,
  };
  const base = { role: "button", index: 0, uniqueAtCapture: true };
  const c = [
    { ...base, refId: "byName", normalizedName: "ok", landmarkPath: ["other"] },
    { ...base, refId: "byPath", normalizedName: "ok", landmarkPath: ["main"] },
    {
      ...base,
      refId: "byAttr",
      normalizedName: "x",
      landmarkPath: [],
      attrName: "a1",
    },
    {
      ...base,
      refId: "byTid",
      normalizedName: "y",
      landmarkPath: [],
      testid: "t1",
    },
    { ...base, refId: "byId", normalizedName: "z", landmarkPath: [], id: "i1" },
  ];
  assert.equal(matchFingerprint(target, c).refId, "byId");
  assert.equal(matchFingerprint(target, c.slice(0, 4)).refId, "byTid");
  assert.equal(matchFingerprint(target, c.slice(0, 3)).refId, "byAttr");
  assert.equal(matchFingerprint(target, c.slice(0, 2)).refId, "byPath");
  assert.equal(matchFingerprint(target, c.slice(0, 1)).refId, "byName");
  assert.equal(matchFingerprint(target, []).status, "none");
});

test("same-name buttons are ambiguous and never guessed", () => {
  const before = buildFingerprints([
    n(0, "button", "Delete", { backendNodeId: 1 }),
    n(0, "button", "Delete", { backendNodeId: 2 }),
  ]);
  const after = buildFingerprints([
    n(0, "button", "Delete", { backendNodeId: 11 }),
    n(0, "button", "Delete", { backendNodeId: 12 }),
  ]);
  const r = matchFingerprint(before.get(1), cands(after));
  assert.equal(r.status, "ambiguous");
  assert.equal(r.refId, undefined);
  assert.deepEqual(
    r.candidates.map((x) => x.refId),
    ["e11", "e12"],
  );
  assert.equal(r.candidates[0].name, "Delete");
});

test("uniqueAtCapture=false never yields matched, even with a single hit or id hit", () => {
  const target = {
    role: "button",
    normalizedName: "ok",
    landmarkPath: [],
    id: "x",
    index: 0,
    uniqueAtCapture: false,
  };
  const one = [{ ...target, refId: "r1", uniqueAtCapture: true }];
  assert.equal(matchFingerprint(target, one).status, "ambiguous");
  assert.equal(matchFingerprint(target, []).status, "none");
});

test("different role never matches", () => {
  const target = {
    role: "button",
    normalizedName: "ok",
    landmarkPath: [],
    index: 0,
    uniqueAtCapture: true,
    id: "a",
  };
  const c = [{ ...target, role: "link", refId: "r" }];
  assert.equal(matchFingerprint(target, c).status, "none");
});

test("frames are isolated in uniqueness and matching", () => {
  const nodes = [
    n(0, "button", "Pay", { backendNodeId: 1, frameId: "A" }),
    n(0, "button", "Pay", { backendNodeId: 2, frameId: "B" }),
  ];
  const fps = buildFingerprints(nodes);
  assert.equal(fps.get(1).uniqueAtCapture, true);
  assert.equal(fps.get(2).uniqueAtCapture, true);
  const r = matchFingerprint(fps.get(1), cands(fps));
  assert.deepEqual([r.status, r.refId], ["matched", "e1"]);
});

test("OOPIF frameId: same structure in another frame does not cross-match", () => {
  const target = buildFingerprints([
    n(0, "button", "Buy", { backendNodeId: 1, frameId: "oopif-1" }),
  ]).get(1);
  const other = buildFingerprints([
    n(0, "button", "Buy", { backendNodeId: 5, frameId: "oopif-2" }),
  ]);
  assert.equal(matchFingerprint(target, cands(other)).status, "none");
  const same = buildFingerprints([
    n(0, "button", "Buy", { backendNodeId: 9, frameId: "oopif-1" }),
    n(0, "button", "Buy", { backendNodeId: 5, frameId: "oopif-2" }),
  ]);
  const r = matchFingerprint(target, cands(same));
  assert.deepEqual([r.status, r.refId], ["matched", "e9"]);
});

test("empty and missing names are handled", () => {
  const fps = buildFingerprints([
    n(0, "button", undefined, { backendNodeId: 1 }),
    n(0, "button", "", { backendNodeId: 2 }),
    n(0, "img", "  ", { backendNodeId: 3 }),
  ]);
  assert.equal(fps.get(1).normalizedName, "");
  assert.equal(fps.get(1).uniqueAtCapture, false);
  assert.equal(fps.get(3).uniqueAtCapture, true);
  assert.deepEqual(landmarkPath([n(0, "form", ""), n(1, "button", "x")], 1), [
    "form",
  ]);
});

test("repeated landmarks with same name differ only by being non-unique", () => {
  const nodes = [
    n(0, "form", "Row"),
    n(1, "button", "Edit", { backendNodeId: 1 }),
    n(0, "form", "Row"),
    n(1, "button", "Edit", { backendNodeId: 2 }),
  ];
  const fps = buildFingerprints(nodes);
  assert.deepEqual(fps.get(1).landmarkPath, ["form:row"]);
  assert.equal(fps.get(1).uniqueAtCapture, false);
  assert.equal(fps.get(1).index, 0);
  assert.equal(fps.get(2).index, 0);
  const r = matchFingerprint(fps.get(1), cands(fps));
  assert.equal(r.status, "ambiguous");
  assert.equal(r.candidates.length, 2);
});

test("10k nodes (flat and deep) build and match under 200ms", () => {
  const nodes = [];
  for (let i = 0; i < 10000; i++) {
    nodes.push(
      n(
        i % 2 === 0 ? 0 : 1,
        i % 50 === 0 ? "form" : "button",
        `item ${i % 500}`,
        {
          backendNodeId: i + 1,
        },
      ),
    );
  }
  const deep = Array.from({ length: 10000 }, (_, i) =>
    n(i, i % 3 === 0 ? "region" : "button", `n${i}`, { backendNodeId: i + 1 }),
  );
  const t0 = performance.now();
  const fps = buildFingerprints(nodes);
  const c = cands(fps);
  matchFingerprint(fps.get(2), c);
  buildFingerprints(deep);
  const ms = performance.now() - t0;
  assert.equal(fps.size, 10000);
  assert.ok(ms < 200, `took ${ms}ms`);
});
