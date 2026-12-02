import assert from "node:assert/strict";
import { test } from "node:test";
import {
  healVerdict,
  matchStaleCandidates,
} from "../../dist/src/linux/stale-heal.js";

const entry = { role: "button", name: "Recover action" };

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
