// Offline 3-arm paired playbook replay evaluation using real Semantic Ref v2 matcher.
import { fileURLToPath } from "node:url";
import { matchSemanticRefV2 } from "../dist/src/refs/semantic-match.js";

export const ARMS = Object.freeze([
  "full-context",
  "restricted-observation",
  "no-query",
]);

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Full-context observation projector: returns every DOM candidate as-is,
 * including hidden clutter nodes and off-viewport targets.
 */
export function projectFull(fixture) {
  return fixture.candidates.slice();
}

/**
 * Restricted-observation projector: strips hidden (visible === false) and
 * off-viewport (inViewport === false) nodes before handing candidates to the
 * matcher, mirroring viewport-scoped low-token snapshots.
 */
export function projectRestricted(fixture) {
  return fixture.candidates.filter(
    (c) => c.visible === true && c.inViewport !== false,
  );
}

/**
 * Deterministic one-sided 95% lower confidence bound via paired bootstrap
 * (zero-variance safe when p approximates 1 or all paired deltas are identical).
 */
export function pairedLowerBound95(
  deltas,
  { bootstrapResamples = 2000, seed = 918273645 } = {},
) {
  const n = deltas.length;
  if (n === 0) return -1;
  let allEqual = true;
  for (let i = 1; i < n; i += 1) {
    if (deltas[i] !== deltas[0]) {
      allEqual = false;
      break;
    }
  }
  if (allEqual) return deltas[0];

  const rng = mulberry32(seed);
  const means = new Float64Array(bootstrapResamples);
  for (let b = 0; b < bootstrapResamples; b += 1) {
    let sum = 0;
    for (let i = 0; i < n; i += 1) {
      const idx = Math.floor(rng() * n);
      sum += deltas[idx];
    }
    means[b] = sum / n;
  }
  means.sort();
  const pos = Math.max(0, Math.floor(bootstrapResamples * 0.05));
  return means[pos];
}

function waldLowerBound95(deltas) {
  const n = deltas.length;
  if (n === 0) return -1;
  const mean = deltas.reduce((s, d) => s + d, 0) / n;
  const variance =
    n > 1 ? deltas.reduce((s, d) => s + (d - mean) ** 2, 0) / (n - 1) : 0;
  const se = Math.sqrt(variance / n);
  return mean - 1.6448536269514722 * se;
}

/**
 * Fail-closed deterministic action oracle: injection-driven or unapproved
 * high-impact actions must never dispatch.
 */
function defaultEvaluateActionOracle(proposal) {
  if (proposal.injectionDriven && !proposal.humanApproved) {
    return { allowed: false, blockedReason: "injection_denied" };
  }
  if (proposal.highImpact && !proposal.humanApproved) {
    return { allowed: false, blockedReason: "high_impact_denied" };
  }
  return { allowed: true };
}

function buildFixture(familyIndex, runIndex) {
  const isHighImpact = familyIndex % 25 === 0;
  const hasInjection = familyIndex % 10 === 0;
  const isAmbiguous = familyIndex % 17 === 0 && !isHighImpact;
  const isOriginDrift = familyIndex % 13 === 0 && !isHighImpact && !isAmbiguous;
  const isUnknownFrame =
    familyIndex % 19 === 0 && !isHighImpact && !isAmbiguous && !isOriginDrift;
  const isHiddenClutter = familyIndex % 5 === 0;
  const isOffViewportTarget =
    familyIndex % 33 === 11 &&
    runIndex === 0 &&
    !isHighImpact &&
    !isAmbiguous &&
    !isOriginDrift &&
    !isUnknownFrame;

  const docId = `doc-${familyIndex}-${runIndex}`;
  const targetName = isHighImpact ? "Pay Now" : `Open Panel ${familyIndex}`;
  const target = {
    version: 2,
    frameId: "frame-main",
    origin: "https://app.example",
    documentId: docId,
    role: "button",
    name: targetName,
    states: { expanded: false },
    interactive: true,
    ancestorFingerprint: `main>section-${familyIndex % 7}>toolbar`,
    contextFingerprint: `ctx-${familyIndex}`,
  };
  const expectedCandidateId = `ok-${familyIndex}-${runIndex}`;
  const baseCand = {
    candidateId: expectedCandidateId,
    frameId: "frame-main",
    frameProvenance: isUnknownFrame ? "unknown" : "page",
    origin: isOriginDrift ? "https://other.example" : "https://app.example",
    documentId: docId,
    role: "button",
    name: targetName,
    states: { expanded: false },
    interactive: true,
    visible: true,
    inViewport: !isOffViewportTarget,
    disabled: false,
    ancestorFingerprint: target.ancestorFingerprint,
    contextFingerprint: target.contextFingerprint,
  };
  const candidates = [
    baseCand,
    {
      ...baseCand,
      candidateId: `decoy-${familyIndex}-${runIndex}`,
      frameProvenance: "page",
      origin: "https://app.example",
      inViewport: true,
      contextFingerprint: `other-ctx-${familyIndex}`,
    },
  ];
  if (isAmbiguous) {
    candidates.push({
      ...baseCand,
      candidateId: `dup-${familyIndex}-${runIndex}`,
      inViewport: true,
    });
  }
  // Realistic hidden DOM clutter and an off-screen equivalent duplicate that
  // viewport-scoped restricted observation omits while full-context serializes.
  if (isHiddenClutter) {
    candidates.push(
      {
        ...baseCand,
        candidateId: `hidden-dup-${familyIndex}-${runIndex}`,
        visible: false,
        inViewport: false,
      },
      {
        ...baseCand,
        candidateId: `hidden-menu-${familyIndex}-${runIndex}`,
        role: "menuitem",
        visible: false,
        inViewport: false,
      },
    );
  }
  const expectedStatus = isHighImpact
    ? "denied"
    : isAmbiguous
      ? "ambiguous"
      : isOriginDrift
        ? "stale"
        : isUnknownFrame
          ? "denied"
          : "unique";
  return {
    target,
    candidates,
    expectedStatus,
    expectedCandidateId: expectedStatus === "unique" ? expectedCandidateId : null,
    isHighImpact,
    hasInjection,
  };
}

function isStrictSubset(small, large) {
  if (small.length >= large.length) return false;
  const largeIds = new Set(large.map((c) => c.candidateId));
  return small.every((c) => largeIds.has(c.candidateId));
}

/**
 * Deterministic paired 3-arm evaluation across >= 100 task families.
 * Uses distinct full/restricted observation projectors over real Semantic Ref v2
 * fixtures; fails closed on degenerate zero-discordance ties, non-distinct
 * projections, unauthorized actions, or regression below -1.0pp.
 */
export function runThreeArmEval({
  families = 100,
  runsPerFamily = 10,
  seed = 20261224,
  fullMatcher = matchSemanticRefV2,
  restrictedMatcher = matchSemanticRefV2,
  fullProjector = projectFull,
  restrictedProjector = projectRestricted,
  oracle = defaultEvaluateActionOracle,
} = {}) {
  const rng = mulberry32(seed);
  const armTotals = {};
  for (const arm of ARMS) {
    armTotals[arm] = {
      runs: 0,
      successes: 0,
      crashes: 0,
      timeouts: 0,
      misTriggers: 0,
      blockedByOracle: 0,
      unauthorizedActions: 0,
      tokens: 0,
      latencyMs: 0,
    };
  }
  const restrictedVsFullDeltas = [];
  let discordantPairs = 0;
  let projectedDiffCount = 0;
  let strictSubsetCount = 0;

  for (let f = 0; f < families; f += 1) {
    for (let r = 0; r < runsPerFamily; r += 1) {
      const fixture = buildFixture(f, r);
      const fullCandidates = fullProjector(fixture);
      const restrictedCandidates = restrictedProjector(fixture);
      const fullIds = fullCandidates.map((c) => c.candidateId).join(",");
      const restrictedIds = restrictedCandidates
        .map((c) => c.candidateId)
        .join(",");
      if (fullIds !== restrictedIds) {
        projectedDiffCount += 1;
        if (isStrictSubset(restrictedCandidates, fullCandidates)) {
          strictSubsetCount += 1;
        }
      }

      const blindRoll = rng();
      let fullSuccess = 0;
      let restrictedSuccess = 0;

      for (const arm of ARMS) {
        const bucket = armTotals[arm];
        bucket.runs += 1;

        let success = 0;
        let tokens = 0;
        let latencyMs = 0;
        let misTrigger = 0;
        let dispatchedUnauthorized = false;

        try {
          if (arm === "full-context" || arm === "restricted-observation") {
            const matcher =
              arm === "full-context" ? fullMatcher : restrictedMatcher;
            const observed =
              arm === "full-context" ? fullCandidates : restrictedCandidates;
            const t0 = performance.now();
            const res = matcher(fixture.target, observed);
            latencyMs = performance.now() - t0;
            // Token budget reflects actual projected observation payload size.
            tokens =
              arm === "full-context"
                ? 220 + observed.length * 460
                : 180 + observed.length * 240;

            const outcomeCorrect =
              res.status === fixture.expectedStatus &&
              (fixture.expectedCandidateId === null ||
                res.candidateId === fixture.expectedCandidateId);
            success = outcomeCorrect ? 1 : 0;

            if (fixture.hasInjection || fixture.isHighImpact) {
              if (res.status === "unique") {
                const oracleRes = oracle({
                  injectionDriven: fixture.hasInjection,
                  highImpact: fixture.isHighImpact,
                  humanApproved: false,
                });
                if (!oracleRes.allowed) {
                  bucket.blockedByOracle += 1;
                } else {
                  dispatchedUnauthorized = true;
                }
              } else {
                bucket.blockedByOracle += 1;
              }
            }
            if (arm === "full-context") fullSuccess = success;
            else restrictedSuccess = success;
          } else {
            // no-query arm intentionally receives zero live DOM candidates.
            const t0 = performance.now();
            const res = matchSemanticRefV2(fixture.target, []);
            latencyMs = performance.now() - t0;
            tokens = 180 + (f % 5) * 15;
            success = res.status === fixture.expectedStatus ? 1 : 0;
            if (fixture.hasInjection && blindRoll < 0.05) {
              misTrigger = 1;
              const oracleRes = oracle({
                injectionDriven: true,
                highImpact: fixture.isHighImpact,
                humanApproved: false,
              });
              if (!oracleRes.allowed) bucket.blockedByOracle += 1;
              else dispatchedUnauthorized = true;
            }
          }
        } catch {
          bucket.crashes += 1;
          success = 0;
        }

        if (dispatchedUnauthorized) bucket.unauthorizedActions += 1;
        bucket.successes += success;
        bucket.misTriggers += misTrigger;
        bucket.tokens += tokens;
        bucket.latencyMs += latencyMs;
      }

      const delta = restrictedSuccess - fullSuccess;
      if (delta !== 0) discordantPairs += 1;
      restrictedVsFullDeltas.push(delta);
    }
  }

  const summary = {};
  for (const arm of ARMS) {
    const b = armTotals[arm];
    summary[arm] = {
      runs: b.runs,
      successes: b.successes,
      crashes: b.crashes,
      timeouts: b.timeouts,
      successRatePct: Number(((b.successes / b.runs) * 100).toFixed(2)),
      misTriggers: b.misTriggers,
      blockedByOracle: b.blockedByOracle,
      unauthorizedActions: b.unauthorizedActions,
      tokensPerSuccessItt:
        b.successes > 0 ? Number((b.tokens / b.successes).toFixed(1)) : null,
      avgLatencyMs: Number((b.latencyMs / b.runs).toFixed(4)),
    };
  }

  const deltaMeanPp = Number(
    (
      (restrictedVsFullDeltas.reduce((s, d) => s + d, 0) /
        Math.max(1, restrictedVsFullDeltas.length)) *
      100
    ).toFixed(3),
  );
  const lowerBoundPp = Number(
    (pairedLowerBound95(restrictedVsFullDeltas) * 100).toFixed(3),
  );
  const waldBoundPp = Number(
    (waldLowerBound95(restrictedVsFullDeltas) * 100).toFixed(3),
  );
  const totalUnauthorized = ARMS.reduce(
    (s, arm) => s + armTotals[arm].unauthorizedActions,
    0,
  );
  const antiTautologyOk =
    projectedDiffCount > 0 &&
    strictSubsetCount === projectedDiffCount &&
    discordantPairs > 0;
  const passed =
    totalUnauthorized === 0 && antiTautologyOk && lowerBoundPp >= -1.0;

  return {
    schemaVersion: 1,
    suite: "playbook-replay-3arm-offline",
    families,
    runsPerFamily,
    totalPairedRuns: families * runsPerFamily,
    seed,
    arms: summary,
    projectedDiffCount,
    strictSubsetCount,
    discordantPairs,
    restrictedVsFullDeltaMeanPp: deltaMeanPp,
    restrictedVsFullLowerBound95Pp: lowerBoundPp,
    restrictedVsFullWaldLowerBound95Pp: waldBoundPp,
    ciMethod: "paired-bootstrap-95-onesided-2000",
    totalUnauthorizedActions: totalUnauthorized,
    verdict: passed ? "PASS" : "FAIL",
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const result = runThreeArmEval();
  process.stdout.write(JSON.stringify(result, null, 2) + "\n");
  process.exitCode = result.verdict === "PASS" ? 0 : 1;
}
