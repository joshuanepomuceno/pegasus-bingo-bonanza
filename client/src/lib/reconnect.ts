/**
 * Reconnect delay policy (QA-P1-01). After a previously healthy session drops
 * (e.g. Vercel's maximum connection duration), the first retry is fast
 * (150–1000 ms). Consecutive failures escalate exponentially, 1–30 s plus jitter.
 */
export const FAST_MIN_MS = 150;
export const FAST_MAX_MS = 1000;
export const SLOW_BASE_MS = 1000;
export const SLOW_CAP_MS = 30_000;

/**
 * @param failures consecutive failed attempts since the last healthy connection (0 = first retry)
 * @param wasHealthy whether the socket had completed hydration before it dropped
 */
export function reconnectDelayMs(failures: number, wasHealthy: boolean, random: () => number = Math.random): number {
  if (wasHealthy && failures === 0) return FAST_MIN_MS + random() * (FAST_MAX_MS - FAST_MIN_MS);
  const step = Math.max(0, wasHealthy ? failures - 1 : failures);
  const base = Math.min(SLOW_CAP_MS, SLOW_BASE_MS * 2 ** Math.min(step, 15));
  return Math.min(SLOW_CAP_MS, base + random() * base * 0.5);
}
