// Compare a current benchmark report with a committed baseline.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const defaultThresholds = {
  token: 0.05,
  snapshot: { relative: 0.2, absoluteMs: 25 },
  other: { relative: 0.3, absoluteMs: 50 },
};

function percent(current, baseline) {
  if (!baseline) return Infinity;
  return (current - baseline) / baseline;
}

/**
 * Pure comparison. Returns { ok, exitCode, failures, warnings, skipped }.
 * Exit codes: 0 ok, 1 regression, 3 fixture hash mismatch.
 */
export function compare(current, baseline, thresholds = defaultThresholds) {
  const failures = [];
  const warnings = [];
  const skipped = [];

  for (const [name, fixture] of Object.entries(current.fixtures ?? {})) {
    const expected = baseline.fixtures?.[name];
    if (!expected) {
      // A new fixture has nothing to compare against; skip it until the
      // baseline is refreshed instead of failing the whole run.
      skipped.push({
        kind: "fixture",
        name: `fixtures.${name}`,
        reason: "no baseline entry",
      });
      continue;
    }
    if (expected.sha256 !== fixture.sha256) {
      failures.push({
        kind: "fixture",
        name: `fixtures.${name}.sha256`,
        current: fixture.sha256,
        baseline: expected?.sha256,
      });
      return {
        ok: false,
        exitCode: 3,
        failures,
        warnings,
        skipped,
        reason: "fixture hash mismatch",
      };
    }
  }

  for (const [fixture, scopes] of Object.entries(current.tokens ?? {}))
    for (const [scope, entry] of Object.entries(scopes)) {
      const baseEntry = baseline.tokens?.[fixture]?.[scope];
      if (!baseEntry) {
        skipped.push({ kind: "token", name: `tokens.${fixture}.${scope}` });
        continue;
      }
      const flat = entry.tokens_v1 !== undefined;
      const modes = flat
        ? [[null, entry, baseEntry]]
        : Object.entries(entry).map(([mode, stats]) => [
            mode,
            stats,
            baseEntry[mode],
          ]);
      for (const [mode, stats, base] of modes) {
        if (!base || base.tokens_v1 === undefined) {
          skipped.push({
            kind: "token",
            name: `tokens.${fixture}.${scope}${mode ? `.${mode}` : ""}`,
          });
          continue;
        }
        for (const key of ["tokens_v1", "tokens_external"]) {
          if (stats[key] == null || base[key] == null) continue;
          const change = percent(stats[key], base[key]);
          if (change > thresholds.token)
            failures.push({
              kind: "token",
              name: `tokens.${fixture}.${scope}${mode ? `.${mode}` : ""}.${key}`,
              current: stats[key],
              baseline: base[key],
              change,
            });
        }
      }
    }

  if (current.machineId !== baseline.machineId) {
    skipped.push({
      kind: "latency",
      name: "machineId",
      current: current.machineId,
      baseline: baseline.machineId,
    });
  } else {
    for (const [key, value] of Object.entries(current.metrics ?? {})) {
      if (!value || value.skipped || value.p95 === undefined) continue;
      const base = baseline.latency?.[current.machineId]?.[key];
      if (!base) {
        skipped.push({
          kind: "latency",
          name: key,
          reason: "no baseline entry",
        });
        continue;
      }
      if (value.n < 10) {
        skipped.push({ kind: "latency", name: key, reason: `n=${value.n}` });
        continue;
      }
      const delta = value.p95 - base.p95;
      const change = percent(value.p95, base.p95);
      const snapshot = key.startsWith("snapshot.");
      const rule = snapshot ? thresholds.snapshot : thresholds.other;
      if (delta > rule.absoluteMs && change > rule.relative) {
        const entry = {
          kind: "latency",
          name: key,
          current: value.p95,
          baseline: base.p95,
          change,
          deltaMs: delta,
        };
        if (snapshot) failures.push(entry);
        else warnings.push(entry);
      }
    }
  }

  return {
    ok: failures.length === 0,
    exitCode: failures.length ? 1 : 0,
    failures,
    warnings,
    skipped,
  };
}

function formatEntry(entry) {
  const change =
    entry.change === undefined ? "" : ` (${(entry.change * 100).toFixed(1)}%)`;
  return `${entry.name}: ${entry.current} vs ${entry.baseline}${change}`;
}

function main() {
  const [currentPath, baselinePath] = process.argv.slice(2);
  if (!currentPath || !baselinePath) {
    process.stderr.write(
      "usage: node compare.mjs <current.json> <baseline.json>\n",
    );
    process.exit(2);
  }
  const current = JSON.parse(readFileSync(currentPath, "utf8"));
  const baseline = JSON.parse(readFileSync(baselinePath, "utf8"));
  const result = compare(current, baseline);
  for (const failure of result.failures)
    process.stdout.write(`FAIL ${formatEntry(failure)}\n`);
  for (const warning of result.warnings)
    process.stdout.write(`WARN ${formatEntry(warning)}\n`);
  for (const skip of result.skipped)
    process.stdout.write(
      `SKIP ${skip.name}${skip.reason ? ` (${skip.reason})` : ""}\n`,
    );
  process.exit(result.exitCode);
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
)
  main();
