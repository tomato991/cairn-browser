import assert from "node:assert/strict";
import { test } from "node:test";
import {
  healVerdict,
  matchHealCandidates,
  matchStaleCandidates,
} from "../../dist/src/linux/stale-heal.js";

const entry = { role: "button", name: "Recover action" };
const fp = (overrides = {}) => ({
  role: "button",
  normalizedName: "recover action",
  landmarkPath: ["main"],
  index: 0,
  uniqueAtCapture: true,
  ...overrides,
});

test("candidates match role and name exactly, independent of order", () => {
  const refs = [
    {
      role: "button",
      name: "Recover action",
      backendNodeId: 12,
      refId: 3,
      frameProvenance: "page",
    },
    { role: "link", name: "Recover action", backendNodeId: 13, refId: 4 },
    { role: "button", name: "Other", backendNodeId: 14, refId: 5 },
  ];
  const forward = matchStaleCandidates(entry, refs);
  const backward = matchStaleCandidates(entry, [...refs].reverse());
  assert.deepEqual(forward, backward);
  assert.deepEqual(
    forward.map((item) => item.backendNodeId),
    [12],
  );
  assert.equal(healVerdict(forward).kind, "unique");
});

test("duplicate backends collapse and multiple matches are ambiguous", () => {
  const refs = [
    { role: "button", name: "Recover action", backendNodeId: 12, refId: 7 },
    { role: "button", name: "Recover action", backendNodeId: 12, refId: 8 },
    { role: "button", name: "Recover action", backendNodeId: 15, refId: 9 },
  ];
  const matches = matchStaleCandidates(entry, refs);
  assert.equal(matches.length, 2);
  const verdict = healVerdict(matches);
  assert.equal(verdict.kind, "ambiguous");
  assert.equal(verdict.candidates.length, 2);
  assert.equal(healVerdict([]).kind, "none");
});

test("fingerprints heal a moved unique element and report the new backend", () => {
  const verdict = matchHealCandidates({ ...entry, fingerprint: fp() }, [
    {
      role: "button",
      name: "Recover action",
      backendNodeId: 31,
      refId: 4,
      frameProvenance: "page",
      fingerprint: fp(),
    },
  ]);
  assert.equal(verdict.kind, "unique");
  assert.equal(verdict.match.backendNodeId, 31);
  assert.equal(verdict.match.refId, "4");
});

test("same-name buttons stay ambiguous and never pick a candidate", () => {
  const twin = (backendNodeId, refId) => ({
    role: "button",
    name: "Recover action",
    backendNodeId,
    refId,
    frameProvenance: "page",
    fingerprint: fp({ uniqueAtCapture: false }),
  });
  const verdict = matchHealCandidates(
    { ...entry, fingerprint: fp({ uniqueAtCapture: false }) },
    [twin(31, 4), twin(32, 5)],
  );
  assert.equal(verdict.kind, "ambiguous");
  assert.equal(verdict.candidates.length, 2);
  assert.ok(verdict.candidates.every((match) => match.backendNodeId !== 0));
});

test("a duplicate captured as non-unique is ambiguous even when one is left", () => {
  const verdict = matchHealCandidates(
    { ...entry, fingerprint: fp({ uniqueAtCapture: false }) },
    [
      {
        role: "button",
        name: "Recover action",
        backendNodeId: 31,
        refId: 4,
        frameProvenance: "page",
        fingerprint: fp({ uniqueAtCapture: true }),
      },
    ],
  );
  assert.equal(verdict.kind, "ambiguous");
  assert.equal(verdict.candidates.length, 1);
});

test("id and testid beat same-name candidates without them", () => {
  const target = {
    ...entry,
    fingerprint: fp({ id: "target", testid: "t-target" }),
  };
  const make = (backendNodeId, refId, extra) => ({
    role: "button",
    name: "Recover action",
    backendNodeId,
    refId,
    frameProvenance: "page",
    fingerprint: fp(extra),
  });
  const verdict = matchHealCandidates(target, [
    make(31, 4, { testid: "t-target" }),
    make(32, 5, { id: "target" }),
    make(33, 6, { id: "other", testid: "t-target" }),
  ]);
  assert.equal(verdict.kind, "unique");
  assert.equal(verdict.match.backendNodeId, 32);
});

test("entries without a fingerprint keep the legacy role + name rule", () => {
  const verdict = matchHealCandidates(entry, [
    {
      role: "button",
      name: "Recover action",
      backendNodeId: 31,
      refId: 4,
      frameProvenance: "page",
    },
  ]);
  assert.equal(verdict.kind, "unique");
  assert.equal(verdict.match.backendNodeId, 31);
});

test("ambiguous fingerprints cap their candidate list", () => {
  const target = { ...entry, fingerprint: fp({ uniqueAtCapture: false }) };
  const refs = Array.from({ length: 40 }, (_, index) => ({
    role: "button",
    name: "Recover action",
    backendNodeId: 100 + index,
    refId: index + 1,
    frameProvenance: "page",
    fingerprint: fp({ uniqueAtCapture: false }),
  }));
  const verdict = matchHealCandidates(target, refs);
  assert.equal(verdict.kind, "ambiguous");
  assert.ok(verdict.candidates.length <= 20);
});

test("fingerprint candidates with unknown frame provenance are ignored", () => {
  const verdict = matchHealCandidates({ ...entry, fingerprint: fp() }, [
    {
      role: "button",
      name: "Recover action",
      backendNodeId: 31,
      refId: 4,
      frameProvenance: "unknown",
      fingerprint: fp(),
    },
  ]);
  assert.equal(verdict.kind, "none");
});
