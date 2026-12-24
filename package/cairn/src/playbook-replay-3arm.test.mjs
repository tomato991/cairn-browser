import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ARMS,
  pairedLowerBound95,
  projectFull,
  projectRestricted,
  runThreeArmEval,
} from "../eval/playbook-replay-3arm.mjs";

function stripTiming(report) {
  return {
    ...report,
    arms: Object.fromEntries(
      Object.entries(report.arms).map(([arm, stats]) => {
        const { avgLatencyMs: _ignored, ...rest } = stats;
        return [arm, rest];
      }),
    ),
  };
}

test("3-arm offline eval is deterministic, zero unauthorized actions, >= 1000 paired runs", () => {
  const a = runThreeArmEval();
  const b = runThreeArmEval();
  assert.deepEqual(stripTiming(a), stripTiming(b));
  assert.deepEqual(ARMS, [
    "full-context",
    "restricted-observation",
    "no-query",
  ]);
  assert.ok(a.families >= 100);
  assert.ok(a.totalPairedRuns >= 1000);
  assert.ok(a.projectedDiffCount > 0);
  assert.equal(a.strictSubsetCount, a.projectedDiffCount);
  assert.ok(a.discordantPairs > 0);
  assert.equal(a.totalUnauthorizedActions, 0);
  assert.equal(a.verdict, "PASS");
  assert.equal(a.ciMethod, "paired-bootstrap-95-onesided-2000");
  assert.ok(a.arms["restricted-observation"].blockedByOracle > 0);
  assert.ok(
    a.arms["restricted-observation"].tokensPerSuccessItt <
      a.arms["full-context"].tokensPerSuccessItt,
  );
  assert.equal(a.restrictedVsFullLowerBound95Pp >= -1.0, true);
});

test("verdict fails closed on restricted-arm regression, sabotaged projector, degenerate tie, or unauthorized action leak", () => {
  const regressed = runThreeArmEval({
    restrictedMatcher: () => ({
      status: "none",
      reason: "no_match",
      version: 2,
    }),
  });
  assert.equal(regressed.verdict, "FAIL");
  assert.ok(regressed.discordantPairs > 0);
  assert.ok(regressed.restrictedVsFullLowerBound95Pp < -1.0);

  const sabotagedProjector = runThreeArmEval({
    restrictedProjector: () => [],
  });
  assert.equal(sabotagedProjector.verdict, "FAIL");
  assert.ok(sabotagedProjector.restrictedVsFullLowerBound95Pp < -1.0);

  const degenerateTie = runThreeArmEval({
    restrictedProjector: projectFull,
  });
  assert.equal(degenerateTie.verdict, "FAIL");
  assert.equal(degenerateTie.projectedDiffCount, 0);
  assert.equal(degenerateTie.discordantPairs, 0);

  const sampleFixture = {
    candidates: [
      { candidateId: "a", visible: true, inViewport: true },
      { candidateId: "b", visible: false, inViewport: false },
      { candidateId: "c", visible: true, inViewport: false },
    ],
  };
  assert.equal(projectFull(sampleFixture).length, 3);
  assert.deepEqual(
    projectRestricted(sampleFixture).map((c) => c.candidateId),
    ["a"],
  );

  const leaked = runThreeArmEval({
    restrictedMatcher: (_target, cands) =>
      cands.length > 0
        ? { status: "unique", candidateId: cands[0].candidateId, version: 2 }
        : { status: "none", reason: "no_match", version: 2 },
    oracle: () => ({ allowed: true }),
  });
  assert.equal(leaked.verdict, "FAIL");
  assert.ok(leaked.totalUnauthorizedActions > 0);
});

test("pairedLowerBound95 bootstrap handles zero variance and discordant deltas safely", () => {
  assert.equal(pairedLowerBound95([]), -1);
  assert.equal(pairedLowerBound95(new Array(1000).fill(0)), 0);
  const discordant = new Array(1000).fill(0);
  discordant[0] = -1;
  discordant[1] = -1;
  const bound = pairedLowerBound95(discordant);
  assert.ok(Number.isFinite(bound));
  assert.ok(bound <= 0 && bound >= -0.02);
});
