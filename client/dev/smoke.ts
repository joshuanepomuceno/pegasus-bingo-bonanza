/**
 * Protocol smoke test using the real client library against any v1 server.
 *   node --experimental-strip-types client/dev/smoke.ts [http://localhost:3001]
 * Exercises create, join (incl. idempotent replay on a new socket), resume, start,
 * draw, stale-revision CONFLICT, premature + valid claim, review, pause/resume, end.
 */
import assert from 'node:assert/strict';
import { DEFAULT_ROOM_CONFIG, PRESET_PATTERNS } from '../../shared/patterns.ts';
import type { BingoClaim, RoomSnapshot } from '../../shared/types.ts';
import { BingoClient, uuid } from '../src/lib/connection.ts';
import { cardNumbers, findClaimCandidates } from '../src/lib/patternEngine.ts';
import { applyClaim, applyNumberDrawn, applySnapshot } from '../src/lib/snapshotReducer.ts';

const URL_ = process.argv[2] ?? process.env.SMOKE_URL ?? 'http://localhost:3001';
const ORIGIN = process.env.APP_ORIGIN ?? 'http://localhost:5173';
const OPTS = { extraHeaders: { Origin: ORIGIN } };
const step = (s: string) => console.log(`• ${s}`);

function track() {
  const box: { snap: RoomSnapshot | null; claims: BingoClaim[]; drawnEvents: number } = { snap: null, claims: [], drawnEvents: 0 };
  const client = new BingoClient(URL_, {
    snapshot: (s) => { box.snap = applySnapshot(box.snap, s); },
    numberDrawn: (e) => { box.drawnEvents++; box.snap = applyNumberDrawn(box.snap, e).state; },
    claim: (c) => { box.claims.push(c); box.snap = applyClaim(box.snap, c); },
  }, OPTS);
  return { client, box };
}
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, what: string, ms = 3000) {
  const end = Date.now() + ms;
  while (!cond()) { if (Date.now() > end) throw new Error(`timeout waiting for ${what}`); await wait(20); }
}
function must<T>(r: { ok: true; data: T } | { ok: false; error: { code: string; message: string } }, what: string): T {
  if (!r.ok) throw new Error(`${what} failed: ${r.error.code} ${r.error.message}`);
  return r.data;
}

const gm = track();
gm.client.connect();
const config = { ...DEFAULT_ROOM_CONFIG, cardsPerPlayer: 3, allowLateJoin: true,
  selectedPatterns: [...DEFAULT_ROOM_CONFIG.selectedPatterns, PRESET_PATTERNS.find((p) => p.id === 'four-corners')!] };
const created = must(await gm.client.command('ROOM_CREATE', { config }), 'ROOM_CREATE');
const code = created.snapshot.room.roomCode;
gm.client.adoptSession(code, created.gmToken);
gm.box.snap = created.snapshot;
assert.equal(created.snapshot.role, 'GM');
assert.match(code, /^[A-HJ-NP-Z2-9]{8}$/);
step(`created room ${code} (rev ${created.snapshot.room.revision}), joinUrl ${created.joinUrl}`);

// Player A joins; then replays the same requestId on a brand-new socket (QA-P1-03).
const a = track();
a.client.connect();
const joinId = uuid();
const joinA = must(await a.client.command('PLAYER_JOIN', { roomCode: code, playerName: 'Ada 🎯' }, joinId), 'PLAYER_JOIN');
a.client.adoptSession(code, joinA.playerToken);
a.box.snap = joinA.snapshot;
assert.equal(joinA.snapshot.role, 'PLAYER');
if (joinA.snapshot.role !== 'PLAYER') throw new Error();
assert.equal(joinA.snapshot.cards.length, 3);
step(`player A joined with ${joinA.snapshot.cards.length} cards`);

const replay = track();
replay.client.connect();
const again = must(await replay.client.command('PLAYER_JOIN', { roomCode: code, playerName: 'Ada 🎯' }, joinId), 'PLAYER_JOIN replay');
assert.equal(again.playerToken, joinA.playerToken, 'replay returns the original token');
replay.client.close();
step('idempotent join replay on a new socket returned the same credentials');

const b = track();
b.client.connect();
const joinB = must(await b.client.command('PLAYER_JOIN', { roomCode: code, playerName: 'Bo' }), 'PLAYER_JOIN B');
b.client.adoptSession(code, joinB.playerToken);
b.box.snap = joinB.snapshot;
await until(() => Object.keys(gm.box.snap!.room.players).length === 2, 'GM sees 2 players');
step('GM received ROOM_SYNC with both players');

// Stale revision → CONFLICT
const stale = await gm.client.command('GAME_START', { roomCode: code, expectedRevision: 1 });
assert.equal(stale.ok, false);
if (!stale.ok) assert.equal(stale.error.code, 'CONFLICT');
step('stale expectedRevision rejected with CONFLICT');

const rev = () => gm.box.snap!.room.revision;
gm.box.snap = { ...gm.box.snap!, room: must(await gm.client.command('GAME_START', { roomCode: code, expectedRevision: rev() }), 'GAME_START') };
step('game started');

// Premature claim must fail without poisoning the (card, pattern) pair.
const cardA = (joinA.snapshot.cards)[0]!;
const premature = await a.client.command('BINGO_CLAIM', { roomCode: code, cardId: cardA.cardId, patternId: 'row-1', daubedNumbers: [] });
assert.equal(premature.ok, false);
step(`premature claim rejected (${!premature.ok ? premature.error.code : ''})`);

// Resume player A on a fresh client and check cards are identical.
const a2 = track();
a2.client.setSession(code, joinA.playerToken);
a2.client.connect();
await until(() => a2.box.snap !== null, 'resume snapshot');
assert.deepEqual(a2.box.snap!.role === 'PLAYER' && a2.box.snap!.cards.map((c) => c.cardId), joinA.snapshot.cards.map((c) => c.cardId));
step('SESSION_RESUME on a second tab restored the same cards');

// Draw until someone has a win.
let winner: { who: ReturnType<typeof track>; name: string } | null = null;
for (let i = 0; i < 75 && !winner; i++) {
  await wait(80); // stay under 20 commands/sec/principal
  gm.box.snap = { ...gm.box.snap!, room: must(await gm.client.command('NUMBER_DRAW', { roomCode: code, expectedRevision: rev() }), 'NUMBER_DRAW') };
  await until(() => a.box.snap!.room.drawnNumbers.length === i + 1 && b.box.snap!.room.drawnNumbers.length === i + 1, 'players see draw');
  for (const [who, name] of [[a, 'A'], [b, 'B']] as const) {
    const s = who.box.snap!;
    if (s.role !== 'PLAYER') continue;
    if (findClaimCandidates({ cards: s.cards, room: s.room, daubsByCard: new Map(), exclude: new Set() }).length) { winner = { who, name }; break; }
  }
}
assert.ok(winner, 'someone wins within 75 draws');
const ws = winner.who.box.snap!;
if (ws.role !== 'PLAYER') throw new Error();
const cand = findClaimCandidates({ cards: ws.cards, room: ws.room, daubsByCard: new Map(), exclude: new Set() })[0]!;
step(`player ${winner.name} has ${cand.patternName} after ${ws.room.drawnNumbers.length} calls`);

// Superset daubs (all called numbers on the card) must also be accepted (QA-P1-05).
const card = ws.cards.find((c) => c.cardId === cand.cardId)!;
const superset = cardNumbers(card).filter((n) => ws.room.drawnNumbers.includes(n)).slice(0, 24);
const claim = must(await winner.who.client.command('BINGO_CLAIM', { roomCode: code, cardId: cand.cardId, patternId: cand.patternId, daubedNumbers: superset }), 'BINGO_CLAIM');
assert.equal(claim.decision, 'PENDING');
assert.equal(claim.drawCountAtClaim, ws.room.drawnNumbers.length);
const dup = must(await winner.who.client.command('BINGO_CLAIM', { roomCode: code, cardId: cand.cardId, patternId: cand.patternId, daubedNumbers: [...cand.requiredNumbers] }), 'dup claim');
assert.equal(dup.claimId, claim.claimId, 'duplicate claim returns original');
await until(() => gm.box.claims.some((c) => c.claimId === claim.claimId), 'GM CLAIM_RECEIVED');
step('claim accepted for review; GM got CLAIM_RECEIVED; duplicate returned original');

gm.box.snap = { ...gm.box.snap!, room: must(await gm.client.command('GAME_PAUSE', { roomCode: code, expectedRevision: rev() }), 'GAME_PAUSE') };
const reviewed = must(await gm.client.command('CLAIM_REVIEW', { roomCode: code, expectedRevision: rev(), claimId: claim.claimId, decision: 'ACCEPTED' }), 'CLAIM_REVIEW');
assert.equal(reviewed.decision, 'ACCEPTED');
await until(() => winner!.who.box.claims.some((c) => c.claimId === claim.claimId && c.decision === 'ACCEPTED'), 'player CLAIM_UPDATED');
const opposite = await gm.client.command('CLAIM_REVIEW', { roomCode: code, expectedRevision: rev(), claimId: claim.claimId, decision: 'REJECTED' });
assert.ok(!opposite.ok && opposite.error.code === 'CONFLICT' && !opposite.error.retryable);
step('claim reviewed while paused; player got CLAIM_UPDATED; opposite decision → CONFLICT (non-retryable)');

// Late join while paused.
const late = track();
late.client.connect();
const joinLate = must(await late.client.command('PLAYER_JOIN', { roomCode: code, playerName: 'Late' }), 'late join');
assert.equal(joinLate.snapshot.room.drawnNumbers.length, ws.room.drawnNumbers.length, 'late joiner gets full history');
step('late joiner received full draw history');

gm.box.snap = { ...gm.box.snap!, room: must(await gm.client.command('GAME_RESUME', { roomCode: code, expectedRevision: rev() }), 'GAME_RESUME') };
gm.box.snap = { ...gm.box.snap!, room: must(await gm.client.command('GAME_END', { roomCode: code, expectedRevision: rev() }), 'GAME_END') };
assert.equal(gm.box.snap.room.status, 'ENDED');
const afterEnd = await gm.client.command('NUMBER_DRAW', { roomCode: code, expectedRevision: rev() });
assert.ok(!afterEnd.ok && afterEnd.error.code === 'INVALID_STATE');
step('game ended; further draws rejected');

async function resumeFails(token: string): Promise<string> {
  let reason = '';
  const c = new BingoClient(URL_, { sessionLost: (r) => { reason = r; } }, OPTS);
  c.setSession(code, token);
  c.connect();
  await until(() => reason !== '', 'bad token rejected');
  c.close();
  return reason;
}
assert.equal(await resumeFails('not-a-real-token'), 'UNAUTHORIZED');
assert.equal(await resumeFails(Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url')), 'UNAUTHORIZED');
step('resume with a malformed or unknown token ends the session instead of looping');

for (const c of [gm, a, a2, b, late]) c.client.close();
console.log('\nSMOKE PASS');
process.exit(0);
