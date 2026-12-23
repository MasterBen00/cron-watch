// "Slower than usual" decision: pure, so the thresholds are easy to test.

/** Timed successful runs the baseline looks at, and how many it needs before it says anything. */
export const BASELINE_RUNS = 20
export const MIN_BASELINE_RUNS = 5
/** Newest history rows searched for those runs, so the query stays small on busy checks. */
export const BASELINE_SCAN = 100
/** A run must also be at least this much longer than usual, so short jobs don't alert on jitter. */
export const MIN_EXTRA_MS = 30_000

export const MIN_MULTIPLIER = 1.5
export const MAX_MULTIPLIER = 20

export function median(values: number[]): number {
  const v = [...values].sort((a, b) => a - b)
  const mid = v.length >> 1
  return v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2
}

/** The usual duration if this run was much slower than it, else null. */
export function slowerThanUsual(durationMs: number, previousMs: number[], multiplier: number): number | null {
  if (previousMs.length < MIN_BASELINE_RUNS) return null
  const usual = median(previousMs)
  return durationMs >= usual * multiplier && durationMs - usual >= MIN_EXTRA_MS ? usual : null
}
