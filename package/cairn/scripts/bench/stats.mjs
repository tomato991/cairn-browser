// Latency aggregation: nearest-rank percentiles and a simple noise signal.

export function percentileNearestRank(values, percentile) {
  if (!values.length) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((percentile / 100) * sorted.length);
  const index = Math.min(sorted.length - 1, Math.max(0, rank - 1));
  return sorted[index];
}

export function round(value, digits = 3) {
  if (!Number.isFinite(value)) return value;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

/**
 * Summarize raw samples. `noise` is the relative range (max-min)/median;
 * anything above the threshold is flagged `unstable`.
 */
export function summarize(samples, { noiseThreshold = 0.5 } = {}) {
  const values = samples
    .map(Number)
    .filter((value) => Number.isFinite(value))
    .sort((a, b) => a - b);
  if (!values.length) return { n: 0, skipped: true, reason: "no samples" };
  const min = values[0];
  const max = values.at(-1);
  const median = percentileNearestRank(values, 50);
  const p95 = percentileNearestRank(values, 95);
  const noise = median > 0 ? (max - min) / median : 0;
  return {
    n: values.length,
    min: round(min),
    median: round(median),
    p95: round(p95),
    max: round(max),
    noise: round(noise),
    unstable: noise > noiseThreshold,
    samples: values.map((value) => round(value)),
  };
}
