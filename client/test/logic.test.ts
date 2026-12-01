import assert from 'node:assert/strict';
import test from 'node:test';
import { LINE_PATTERNS, PRESET_PATTERNS } from '../../shared/patterns.ts';
import type { BingoCard, BingoClaim, Grid, RoomSnapshot, RoomState } from '../../shared/types.ts';
import { evaluateCardPatterns } from '../../qa/unit/helpers/specOracle.ts';
import {
  claimedPairsFrom, closestToWin, evaluateCard, findClaimCandidates, lockedClaimNumbers, pairKey,
} from '../src/lib/patternEngine.ts';
import {
  applyClaim, applyNumberDrawn, applyRoomState, applySnapshot, mergeClaims,
} from '../src/lib/snapshotReducer.ts';
import { reconnectDelayMs } from '../src/lib/reconnect.ts';
import { createClaimQueue } from '../src/lib/claimQueue.ts';
import { customPatternId, normalizePlayerName, normalizeRoomCode, safeJoinUrl } from '../src/lib/validation.ts';

const CARD: BingoCard = {
  cardId: 'card-1', ownerId: 'p1',
  grid: [
    [3, 18, 31, 50, 65],
    [7, 22, 35, 48, 70],
    [12, 29, null, 55, 62],
    [1, 16, 44, 59, 74],
    [15, 30, 40, 46, 61],
  ] as unknown as Grid<number | null>,
};

function room(over: Partial<RoomState> = {}): RoomState {
  return {
    protocolVersion: 1, roomCode: 'ABCD2345', revision: 5, status: 'IN_PROGRESS',
    config: { variant: '75-BALL', cardsPerPlayer: 1, selectedPatterns: PRESET_PATTERNS, allowLateJoin: false, daubMode: 'AUTO' },
    drawnNumbers: [], currentNumber: null, players: {}, expiresAt: Date.now() + 1e6, ...over,
  };
}

function claim(id: string, decision: BingoClaim['decision'], ts = 1): BingoClaim {
  return {
    claimId: id, playerId: 'p1', playerName: 'P', cardId: 'card-1', patternId: 'row-1', patternName: 'Row 1',
    cardSnapshot: CARD.grid, matchedIndices: [], timestamp: ts, drawCountAtClaim: 5,
    isValidNumbers: true, isValidPattern: true, decision,
  };
}

const player = (r: RoomState, claims: BingoClaim[] = []): RoomSnapshot =>
  ({ role: 'PLAYER', room: r, playerId: 'p1', cards: [CARD], claims });

// ── pattern engine ──────────────────────────────────────────────────────────

test('pattern engine agrees with the QA oracle across random draws (AUTO and MANUAL)', () => {
  let seed = 42;
  const rand = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
  for (let trial = 0; trial < 400; trial++) {
    const drawn = new Set<number>();
    const target = Math.floor(rand() * 60);
    while (drawn.size < target) drawn.add(1 + Math.floor(rand() * 75));
    const daubs = new Set([...drawn].filter(() => rand() < 0.7));
    daubs.add(99); // junk daub must never matter
    for (const mode of ['AUTO', 'MANUAL'] as const) {
      const ours = evaluateCard(CARD, drawn, PRESET_PATTERNS, mode, daubs).map((m) => m.patternId).sort();
      const oracle = evaluateCardPatterns(CARD, drawn, PRESET_PATTERNS, mode, daubs).map((m) => m.pattern.id).sort();
      assert.deepEqual(ours, oracle, `trial ${trial} ${mode}`);
    }
  }
});

test('center FREE satisfies row 3 / column 3 and is in matchedIndices but not requiredNumbers', () => {
  const m = evaluateCard(CARD, new Set([12, 29, 55, 62]), LINE_PATTERNS, 'AUTO');
  const row3 = m.find((x) => x.patternId === 'row-3');
  assert.ok(row3);
  assert.deepEqual(row3.requiredNumbers, [12, 29, 55, 62]);
  assert.ok(row3.matchedIndices.some(([r, c]) => r === 2 && c === 2));
});

test('MANUAL ignores daubs on uncalled numbers', () => {
  const m = evaluateCard(CARD, new Set([3, 18, 31, 50]), LINE_PATTERNS, 'MANUAL', new Set([3, 18, 31, 50, 65]));
  assert.equal(m.length, 0);
  assert.equal(closestToWin(CARD, new Set([3, 18, 31, 50]), LINE_PATTERNS, 'MANUAL', new Set([3, 18, 31, 50])), 1);
});

test('claim candidates skip claimed pairs and non-playing states', () => {
  const r = room({ drawnNumbers: [3, 18, 31, 50, 65, 7, 12, 1, 15] });
  const all = findClaimCandidates({ cards: [CARD], room: r, daubsByCard: new Map(), exclude: new Set() });
  assert.deepEqual(all.map((c) => c.patternId).sort(), ['column-1', 'row-1']);
  const exclude = claimedPairsFrom([claim('c1', 'REJECTED')]);
  assert.ok(exclude.has(pairKey('card-1', 'row-1')));
  const rest = findClaimCandidates({ cards: [CARD], room: r, daubsByCard: new Map(), exclude });
  assert.deepEqual(rest.map((c) => c.patternId), ['column-1']);
  assert.equal(findClaimCandidates({ cards: [CARD], room: { ...r, status: 'ENDED' }, daubsByCard: new Map(), exclude: new Set() }).length, 0);
});

// ── snapshot reducer (QA-P1-02) ─────────────────────────────────────────────

test('older snapshots never regress the room, but equal revision hydrates', () => {
  const cur = player(room({ revision: 7, drawnNumbers: [1, 2] }));
  const stale = applySnapshot(cur, player(room({ revision: 6, drawnNumbers: [1] })));
  assert.equal(stale.room.revision, 7);
  assert.deepEqual(stale.room.drawnNumbers, [1, 2]);
  const equal = applySnapshot(cur, player(room({ revision: 7, drawnNumbers: [1, 2], status: 'PAUSED' })));
  assert.equal(equal.room.status, 'PAUSED');
});

test('claims merge monotonically: never dropped, never regress from a final decision', () => {
  const cur = player(room({ revision: 7 }), [claim('a', 'ACCEPTED'), claim('b', 'PENDING', 2)]);
  const incoming = player(room({ revision: 7 }), [claim('a', 'PENDING')]);
  const next = applySnapshot(cur, incoming);
  assert.deepEqual(next.claims.map((c) => [c.claimId, c.decision]), [['a', 'ACCEPTED'], ['b', 'PENDING']]);
  assert.equal(mergeClaims([claim('a', 'REJECTED')], [claim('a', 'ACCEPTED')])[0]!.decision, 'REJECTED');
  assert.equal(mergeClaims([claim('a', 'PENDING')], [claim('a', 'ACCEPTED')])[0]!.decision, 'ACCEPTED');
});

test('snapshots for another role, room or player are ignored', () => {
  const cur = player(room());
  const gm: RoomSnapshot = { role: 'GM', room: room({ revision: 9 }), claims: [] };
  assert.equal(applySnapshot(cur, gm), cur);
  assert.equal(applySnapshot(cur, { ...player(room({ revision: 9 })), playerId: 'p2' } as RoomSnapshot), cur);
  assert.equal(applySnapshot(cur, player(room({ revision: 9, roomCode: 'ZZZZ2345' }))), cur);
});

test('NUMBER_DRAWN applies contiguous draws and flags gaps for resync', () => {
  const cur = player(room({ revision: 5, drawnNumbers: [10] }));
  const ok = applyNumberDrawn(cur, { roomCode: 'ABCD2345', revision: 6, number: 20, history: [10, 20] });
  assert.equal(ok.needsSync, false);
  assert.deepEqual(ok.state!.room.drawnNumbers, [10, 20]);
  const gap = applyNumberDrawn(cur, { roomCode: 'ABCD2345', revision: 8, number: 30, history: [10, 20, 30] });
  assert.equal(gap.needsSync, true);
  assert.deepEqual(gap.state!.room.drawnNumbers, [10, 20, 30]);
  const old = applyNumberDrawn(cur, { roomCode: 'ABCD2345', revision: 5, number: 10, history: [10] });
  assert.equal(old.state, cur);
  const diverged = applyNumberDrawn(cur, { roomCode: 'ABCD2345', revision: 6, number: 20, history: [11, 20] });
  assert.equal(diverged.needsSync, true);
  assert.equal(diverged.state, cur);
});

test('room-state acks and claim events respect revision and ownership', () => {
  const cur = player(room({ revision: 5 }));
  assert.equal(applyRoomState(cur, room({ revision: 4 })), cur);
  assert.equal(applyRoomState(cur, room({ revision: 6 }))!.room.revision, 6);
  assert.equal(applyClaim(cur, { ...claim('x', 'PENDING'), playerId: 'other' }), cur);
  assert.equal(applyClaim(cur, claim('x', 'PENDING'))!.claims.length, 1);
});

// ── reconnect policy (QA-P1-01) ─────────────────────────────────────────────

test('reconnect: fast first retry after a healthy session, then 1–30 s exponential', () => {
  for (const r of [0, 0.5, 0.999]) {
    const fast = reconnectDelayMs(0, true, () => r);
    assert.ok(fast >= 150 && fast <= 1000, `fast ${fast}`);
  }
  assert.ok(reconnectDelayMs(1, true, () => 0) >= 1000);
  assert.ok(reconnectDelayMs(0, false, () => 0) >= 1000);
  assert.equal(reconnectDelayMs(20, true, () => 0.99), 30_000);
  assert.ok(reconnectDelayMs(3, true, () => 0) > reconnectDelayMs(2, true, () => 0));
});

// ── claim queue (QA-P1-06) ──────────────────────────────────────────────────

test('claim queue paces bursts, dedupes in-flight pairs and retries retryable errors', async () => {
  let t = 0;
  const timers: { at: number; fn: () => void }[] = [];
  const sent: string[] = [];
  const failed: string[] = [];
  let rateLimitOnce = true;
  const q = createClaimQueue({
    maxPerSecond: 3,
    now: () => t,
    schedule: (fn, ms) => timers.push({ at: t + ms, fn }),
    async send(c) {
      sent.push(c.key);
      if (c.key === 'k1' && rateLimitOnce) { rateLimitOnce = false; return { ok: false, error: { code: 'RATE_LIMITED', message: '', retryable: true } }; }
      if (c.key === 'k2') return { ok: false, error: { code: 'INVALID_CLAIM', message: '', retryable: false } };
      return { ok: true, data: claim(c.key, 'PENDING') };
    },
    onAccepted() {},
    onFailed: (c) => failed.push(c.key),
  });
  const cand = (key: string) => ({ key, cardId: 'card-1', patternId: key, patternName: key, matchedIndices: [], requiredNumbers: [1] });
  q.enqueue(['k1', 'k2', 'k3', 'k4', 'k5'].map(cand));
  q.enqueue([cand('k4')]); // duplicate while queued
  assert.equal(sent.length, 3);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(failed, ['k2']);
  const advance = async (to: number) => {
    t = to;
    for (const timer of timers.splice(0).sort((a, b) => a.at - b.at)) {
      if (timer.at <= t) timer.fn(); else timers.push(timer);
    }
    await new Promise((r) => setImmediate(r));
  };
  await advance(1000);
  assert.deepEqual(sent.slice(3).sort(), ['k1', 'k4', 'k5']);
  assert.equal(sent.filter((s) => s === 'k1').length, 2);
  assert.equal(sent.filter((s) => s === 'k4').length, 1);
  assert.equal(q.size, 0);
});

// ── validation ──────────────────────────────────────────────────────────────

test('validation mirrors the contract', () => {
  assert.deepEqual(normalizeRoomCode(' abcd2345 '), { ok: true, value: 'ABCD2345' });
  assert.equal(normalizeRoomCode('ABCD0123').ok, false);
  assert.equal(normalizePlayerName('🎯'.repeat(32)).ok, true);
  assert.equal(normalizePlayerName('🎯'.repeat(33)).ok, false);
  assert.equal(normalizePlayerName('a\u0007b').ok, false);
  const id = customPatternId('Big L!', new Set(['custom-big-l']));
  assert.equal(id, 'custom-big-l-2');
  assert.match(id, /^custom-[a-zA-Z0-9_-]{1,57}$/);
  assert.equal(safeJoinUrl('javascript:alert(1)', 'https://x.test', 'ABCD2345'), 'https://x.test/join/ABCD2345');
  assert.equal(safeJoinUrl('https://y.test/join/ABCD2345', 'https://x.test', 'ABCD2345'), 'https://y.test/join/ABCD2345');
});

test('MANUAL daubs covered by a pending/accepted claim are locked; rejected claims lock nothing', () => {
  const row1 = [[0, 0], [0, 1], [0, 2], [0, 3], [0, 4]] as BingoClaim['matchedIndices'];
  const col3 = [[0, 2], [1, 2], [2, 2], [3, 2], [4, 2]] as BingoClaim['matchedIndices'];
  const pending = { ...claim('a', 'PENDING'), matchedIndices: row1 };
  const rejected = { ...claim('b', 'REJECTED'), matchedIndices: col3 };
  const otherCard = { ...claim('c', 'ACCEPTED'), cardId: 'card-2', matchedIndices: col3 };
  const locked = lockedClaimNumbers([pending, rejected, otherCard], 'card-1');
  assert.deepEqual([...locked].sort((x, y) => x - y), [3, 18, 31, 50, 65]);
  // FREE centre (null) is never a lockable number.
  const centre = lockedClaimNumbers([{ ...claim('d', 'ACCEPTED'), matchedIndices: col3 }], 'card-1');
  assert.deepEqual([...centre].sort((x, y) => x - y), [31, 35, 40, 44]);
});
