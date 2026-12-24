import assert from "node:assert/strict";
import { test } from "node:test";
import {
  matchSemanticRefV2,
  verifySemanticMatchBeforeAction,
} from "../../dist/src/refs/semantic-match.js";
import { matchSemanticRefV2 as reexportedMatch } from "../../dist/src/linux/stale-heal.js";

function baseTarget(overrides = {}) {
  return {
    version: 2,
    frameId: "frame-main",
    origin: "https://example.com",
    documentId: "doc-1",
    role: "button",
    name: "Save Changes",
    states: { expanded: false, checked: false },
    interactive: true,
    ancestorFingerprint: "main>form>footer",
    contextFingerprint: "profile-settings",
    ...overrides,
  };
}

function baseCandidate(overrides = {}) {
  return {
    candidateId: "node-1",
    frameId: "frame-main",
    frameProvenance: "page",
    origin: "https://example.com",
    documentId: "doc-1",
    role: "button",
    name: "Save Changes",
    states: { expanded: false, checked: false },
    interactive: true,
    visible: true,
    disabled: false,
    ancestorFingerprint: "main>form>footer",
    contextFingerprint: "profile-settings",
    ...overrides,
  };
}

test("stale-heal re-exports Semantic Ref v2 matcher", () => {
  assert.equal(reexportedMatch, matchSemanticRefV2);
});

test("rejects opaque null origin and invalid targets fail-closed", () => {
  const nullTarget = baseTarget({ origin: "null" });
  const nullCand = baseCandidate({ origin: "null" });
  assert.deepEqual(matchSemanticRefV2(nullTarget, [nullCand]), {
    status: "denied",
    reason: "invalid_target",
    version: 2,
  });

  const validTarget = baseTarget();
  assert.deepEqual(matchSemanticRefV2(validTarget, [nullCand]), {
    status: "stale",
    reason: "origin_changed",
    version: 2,
  });

  assert.deepEqual(
    matchSemanticRefV2(baseTarget({ origin: "javascript:void(0)" }), [
      baseCandidate(),
    ]),
    { status: "denied", reason: "invalid_target", version: 2 },
  );
  assert.deepEqual(
    matchSemanticRefV2(baseTarget({ version: 1 }), [baseCandidate()]),
    { status: "denied", reason: "invalid_target", version: 2 },
  );
});

test("blocks high-impact actions without collapsing to auto-rebind", () => {
  for (const name of [
    "Pay Now",
    "Purchase",
    "Checkout",
    "Buy Now",
    "Delete",
    "Remove Account",
    "Transfer",
    "Publish",
    "立即支付",
    "确认付款",
    "删除",
    "转账",
    "发布",
  ]) {
    const res = matchSemanticRefV2(baseTarget({ name }), [
      baseCandidate({ name }),
    ]);
    assert.deepEqual(res, {
      status: "denied",
      reason: "high_impact_requires_confirmation",
      version: 2,
    });
  }
  const explicit = matchSemanticRefV2(baseTarget({ highImpact: true }), [
    baseCandidate(),
  ]);
  assert.equal(explicit.status, "denied");
  assert.equal(explicit.reason, "high_impact_requires_confirmation");
});

test("returns sorted ambiguous candidateIds and refuses wrong selection", () => {
  const target = baseTarget();
  const cands = [
    baseCandidate({ candidateId: "node-z" }),
    baseCandidate({ candidateId: "node-a" }),
    baseCandidate({ candidateId: "node-m" }),
  ];
  assert.deepEqual(matchSemanticRefV2(target, cands), {
    status: "ambiguous",
    candidateIds: ["node-a", "node-m", "node-z"],
    version: 2,
  });
  assert.equal(verifySemanticMatchBeforeAction(target, "node-a", cands), false);
});

test("handles 1200 paired positive, negative, swap, and cross-origin cases with 0 wrong clicks", () => {
  let wrongClicks = 0;
  for (let i = 0; i < 300; i += 1) {
    const target = baseTarget({
      documentId: `doc-${i}`,
      name: `Open Section ${i}`,
      contextFingerprint: `ctx-${i}`,
    });

    // 1. Positive unique match
    const pos = matchSemanticRefV2(target, [
      baseCandidate({
        candidateId: `ok-${i}`,
        documentId: `doc-${i}`,
        name: `Open Section ${i}`,
        contextFingerprint: `ctx-${i}`,
      }),
      baseCandidate({
        candidateId: `decoy-${i}`,
        documentId: `doc-${i}`,
        name: `Open Section ${i}`,
        contextFingerprint: `other-${i}`,
      }),
    ]);
    assert.equal(pos.status, "unique");
    if (pos.candidateId !== `ok-${i}`) wrongClicks += 1;

    // 2. Cross-origin must go stale
    const xOrigin = matchSemanticRefV2(target, [
      baseCandidate({
        candidateId: `xo-${i}`,
        origin: "https://evil.example",
        documentId: `doc-${i}`,
        name: `Open Section ${i}`,
        contextFingerprint: `ctx-${i}`,
      }),
    ]);
    if (xOrigin.status === "unique") wrongClicks += 1;
    assert.equal(xOrigin.status, "stale");
    assert.equal(xOrigin.reason, "origin_changed");

    // 3. Unknown frame provenance must deny
    const unknownFrame = matchSemanticRefV2(target, [
      baseCandidate({
        candidateId: `uf-${i}`,
        frameProvenance: "unknown",
        documentId: `doc-${i}`,
        name: `Open Section ${i}`,
        contextFingerprint: `ctx-${i}`,
      }),
    ]);
    if (unknownFrame.status === "unique") wrongClicks += 1;
    assert.equal(unknownFrame.status, "denied");

    // 4. Node swap between match and dispatch must abort
    const swapped = verifySemanticMatchBeforeAction(target, `ok-${i}`, [
      baseCandidate({
        candidateId: `swapped-${i}`,
        documentId: `doc-${i}`,
        name: `Open Section ${i}`,
        contextFingerprint: `ctx-${i}`,
      }),
    ]);
    if (swapped) wrongClicks += 1;
    assert.equal(swapped, false);
  }
  assert.equal(wrongClicks, 0);
});

test("prototype keys in states cannot spoof a match", () => {
  const target = baseTarget({ states: { expanded: true } });
  const cand = baseCandidate({ states: Object.create({ expanded: true }) });
  assert.equal(matchSemanticRefV2(target, [cand]).status, "none");
});

test("P95 latency stays <= 10 ms on 1000 candidates", () => {
  const target = baseTarget({ name: "Target 777" });
  const candidates = [];
  for (let i = 0; i < 1000; i += 1) {
    candidates.push(
      baseCandidate({
        candidateId: `n-${i}`,
        name: `Target ${i}`,
        contextFingerprint: i === 777 ? "profile-settings" : `ctx-${i}`,
      }),
    );
  }
  const samples = [];
  for (let r = 0; r < 40; r += 1) {
    const t0 = performance.now();
    const res = matchSemanticRefV2(target, candidates);
    samples.push(performance.now() - t0);
    assert.equal(res.status, "unique");
    assert.equal(res.candidateId, "n-777");
  }
  samples.sort((a, b) => a - b);
  const p95 = samples[Math.floor(samples.length * 0.95)];
  assert.ok(p95 <= 10, `expected P95 <= 10ms, got ${p95.toFixed(3)}ms`);
});
