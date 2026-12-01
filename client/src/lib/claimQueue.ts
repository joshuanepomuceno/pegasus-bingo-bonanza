/**
 * Paced BINGO_CLAIM submission (QA-P1-06). Never sends a pair that is queued or
 * in flight, caps sends per rolling second, and retries retryable failures with
 * a fresh intent. Non-retryable failures are reported to the caller, which keeps
 * them out of auto-submission until the draw history grows.
 */
import type { BingoClaim, ErrorCode, Result } from '../../../shared/types.ts';
import type { ClaimCandidate } from './patternEngine.ts';

export interface ClaimQueueOptions {
  send(candidate: ClaimCandidate): Promise<Result<BingoClaim>>;
  onAccepted(claim: BingoClaim, candidate: ClaimCandidate): void;
  onFailed(candidate: ClaimCandidate, error: { code: ErrorCode; message: string }): void;
  maxPerSecond?: number;
  maxAttempts?: number;
  now?: () => number;
  schedule?: (fn: () => void, ms: number) => unknown;
}

export interface ClaimQueue {
  enqueue(candidates: readonly ClaimCandidate[]): void;
  has(key: string): boolean;
  readonly size: number;
  clear(): void;
}

export function createClaimQueue(opts: ClaimQueueOptions): ClaimQueue {
  const maxPerSecond = opts.maxPerSecond ?? 8;
  const maxAttempts = opts.maxAttempts ?? 4;
  const now = opts.now ?? Date.now;
  const schedule = opts.schedule ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const queue: { c: ClaimCandidate; attempt: number; notBefore: number }[] = [];
  const inFlight = new Set<string>();
  const sentAt: number[] = [];
  let timerArmed = false;
  let generation = 0;

  const arm = (ms: number) => {
    if (timerArmed) return;
    timerArmed = true;
    const gen = generation;
    schedule(() => { timerArmed = false; if (gen === generation) pump(); }, Math.max(0, ms));
  };

  function pump(): void {
    const t = now();
    while (sentAt.length && t - sentAt[0]! >= 1000) sentAt.shift();
    let wait = Number.POSITIVE_INFINITY;
    for (let i = 0; i < queue.length && sentAt.length < maxPerSecond;) {
      const item = queue[i]!;
      if (item.notBefore > t) { wait = Math.min(wait, item.notBefore - t); i++; continue; }
      queue.splice(i, 1);
      sentAt.push(t);
      dispatch(item);
    }
    if (queue.length) {
      if (sentAt.length >= maxPerSecond) wait = Math.min(wait, 1000 - (t - sentAt[0]!));
      arm(wait === Number.POSITIVE_INFINITY ? 250 : wait);
    }
  }

  function dispatch(item: { c: ClaimCandidate; attempt: number }): void {
    const gen = generation;
    inFlight.add(item.c.key);
    opts.send(item.c).then((res) => {
      if (gen !== generation) return;
      inFlight.delete(item.c.key);
      if (res.ok) { opts.onAccepted(res.data, item.c); return; }
      const attempt = item.attempt + 1;
      if (res.error.retryable && attempt < maxAttempts) {
        queue.push({ c: item.c, attempt, notBefore: now() + 1000 * 2 ** (attempt - 1) });
        pump();
        return;
      }
      opts.onFailed(item.c, res.error);
    }, (err: unknown) => {
      if (gen !== generation) return;
      inFlight.delete(item.c.key);
      opts.onFailed(item.c, { code: 'SERVICE_UNAVAILABLE', message: String(err) });
    });
  }

  return {
    enqueue(candidates) {
      for (const c of candidates) {
        if (inFlight.has(c.key) || queue.some((q) => q.c.key === c.key)) continue;
        queue.push({ c, attempt: 0, notBefore: 0 });
      }
      pump();
    },
    has: (key) => inFlight.has(key) || queue.some((q) => q.c.key === key),
    get size() { return queue.length + inFlight.size; },
    clear() { generation++; queue.length = 0; inFlight.clear(); sentAt.length = 0; timerArmed = false; },
  };
}
