// scraper/src/ratings/stats.ts
// Small deterministic statistics helpers shared by the rating methods.
// No randomness anywhere in this module (or the rest of ratings/) — the
// pipeline must produce identical output on repeated runs against the same
// data, since that's what lets a human trust a "manual_override" is the
// only thing that changed a race's number.

// Trims the top/bottom `fraction` of sorted values before averaging, to
// reduce the influence of one outlier performance (an injury-hobbled
// runner, a blowup) on a race-level estimate. Falls back to a plain mean
// below MIN_FOR_TRIM, where trimming would throw away too much signal.
const MIN_FOR_TRIM = 8;

export function trimmedMean(values: number[], fraction = 0.15): number | null {
  if (values.length === 0) return null;
  if (values.length < MIN_FOR_TRIM) {
    return values.reduce((a, b) => a + b, 0) / values.length;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const cut = Math.floor(sorted.length * fraction);
  const kept = sorted.slice(cut, sorted.length - cut);
  return kept.reduce((a, b) => a + b, 0) / kept.length;
}

export function weightedAverage(entries: Array<{ value: number; weight: number }>): number | null {
  const totalWeight = entries.reduce((sum, e) => sum + e.weight, 0);
  if (totalWeight === 0) return null;
  return entries.reduce((sum, e) => sum + e.value * e.weight, 0) / totalWeight;
}

// Scale a race's raw time to its 5000m-equivalent by distance ratio — the
// "percentage of a 5K" normalization. A 3-mile (4828m) race scales by
// 5000/4828 ≈ 1.0356 (~+32s at 15:00). Unknown distances and already-5K
// races scale by 1 (no change).
export function distanceScale(distanceMeters: number | null): number {
  return distanceMeters && distanceMeters !== 5000 ? 5000 / distanceMeters : 1;
}
