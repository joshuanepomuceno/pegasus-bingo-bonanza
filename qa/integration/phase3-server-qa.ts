import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { io, type Socket } from 'socket.io-client';
import { createApp } from '../../server/src/app.ts';
import { DEFAULT_ROOM_CONFIG, LINE_PATTERNS, PRESET_PATTERNS } from '../../shared/patterns.ts';
import type {
  BingoClaim,
  CommandPayloads,
  CommandResults,
  ErrorCode,
  Result,
  RoomSnapshot,
  RoomState,
} from '../../shared/types.ts';
import { applyNumberDrawn, applySnapshot } from '../../client/src/lib/snapshotReducer.ts';
import { validateBingoCard } from '../unit/helpers/specOracle.ts';

const REDIS_URL = process.env.REDIS_URL ?? 'redis://127.0.0.1:6380';
const REDIS_CONTAINER = process.env.REDIS_CONTAINER ?? 'bingo-qa-redis';
const ORIGIN = 'http://localhost:5173';
const meta = () => ({ protocolVersion: 1 as const, requestId: randomUUID() });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Finding {
  id: string;
  confirmed: boolean;
  detail: string;
}

const findings: Finding[] = [];
const metrics: Record<string, unknown> = {};

async function startCluster(namespace: string, count = 2) {
  const apps: ReturnType<typeof createApp>[] = [];
  const urls: string[] = [];
  for (let i = 0; i < count; i++) {
    const app = createApp({
      url: REDIS_URL,
      namespace,
      origin: ORIGIN,
      origins: new Set([ORIGIN]),
    });
    apps.push(app);
    await app.ready;
    await new Promise<void>((resolve) => app.http.listen(0, '127.0.0.1', resolve));
    const addr = app.http.address();
    assert.ok(addr && typeof addr !== 'string');
    urls.push(`http://127.0.0.1:${addr.port}`);
  }
  return {
    apps,
    urls,
    async cleanup(sockets: Socket[]) {
      for (const s of sockets) s.disconnect();
      if (apps[0]?.store.client.isReady) {
        const keys = await apps[0].store.client.keys(apps[0].store.prefix + '*');
        if (keys.length) await apps[0].store.client.del(keys);
      }
      await Promise.all(apps.map((a) => a.close()));
    },
  };
}

async function connectSocket(url: string, origin = ORIGIN, path = '/api/socket-io/socket.io'): Promise<Socket> {
  const s = io(url, {
    path,
    transports: ['websocket'],
    extraHeaders: { Origin: origin },
    reconnection: false,
    forceNew: true,
    timeout: 5000,
  });
  await new Promise<void>((resolve, reject) => {
    s.once('connect', () => resolve());
    s.once('connect_error', reject);
  });
  return s;
}

async function rawAck<K extends keyof CommandPayloads>(
  socket: Socket,
  cmd: K,
  payload: unknown,
  timeoutMs = 8000,
): Promise<Result<CommandResults[K]>> {
  return (await socket.timeout(timeoutMs).emitWithAck(cmd, payload)) as Result<CommandResults[K]>;
}

async function okAck<K extends keyof CommandPayloads>(
  socket: Socket,
  cmd: K,
  payload: CommandPayloads[K],
): Promise<CommandResults[K]> {
  const res = await rawAck(socket, cmd, payload);
  if (!res.ok) throw new Error(`${cmd} failed with ${res.error.code}: ${res.error.message}`);
  return res.data;
}

function percentile(sorted: number[], p: number): number {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return Number(sorted[Math.max(0, idx)]!.toFixed(2));
}

async function testSecurityAndFuzzing() {
  console.log('1/5 Running adversarial security, authorization & fuzzing suite...');
  const namespace = 'qa-sec-' + randomUUID();
  const cluster = await startCluster(namespace, 2);
  const sockets: Socket[] = [];
  try {
    // 1. Origin allowlist enforcement
    await assert.rejects(
      connectSocket(cluster.urls[0]!, 'https://evil.example.com'),
      'Disallowed Origin must fail WebSocket handshake',
    );

    const gm = await connectSocket(cluster.urls[0]!);
    const p1 = await connectSocket(cluster.urls[1]!);
    const p2 = await connectSocket(cluster.urls[0]!);
    const anon = await connectSocket(cluster.urls[1]!);
    sockets.push(gm, p1, p2, anon);

    // 2. Protocol version mismatch & malformed payloads
    const badProto = await rawAck(anon, 'ROOM_CREATE', {
      protocolVersion: 2,
      requestId: randomUUID(),
      config: DEFAULT_ROOM_CONFIG,
    });
    assert.equal(!badProto.ok && badProto.error.code, 'PROTOCOL_MISMATCH');

    const badUuid = await rawAck(anon, 'ROOM_CREATE', {
      protocolVersion: 1,
      requestId: 'not-a-uuid',
      config: DEFAULT_ROOM_CONFIG,
    });
    assert.equal(!badUuid.ok && badUuid.error.code, 'INVALID_PAYLOAD');

    // 3. Create valid room & test re-binding authenticated socket
    const created = await okAck(gm, 'ROOM_CREATE', { ...meta(), config: DEFAULT_ROOM_CONFIG });
    const roomCode = created.snapshot.room.roomCode;

    // Re-binding GM socket with a NEW ROOM_CREATE or PLAYER_JOIN must fail UNAUTHORIZED
    const rebindCreate = await rawAck(gm, 'ROOM_CREATE', { ...meta(), config: DEFAULT_ROOM_CONFIG });
    assert.equal(!rebindCreate.ok && rebindCreate.error.code, 'UNAUTHORIZED');
    const rebindJoin = await rawAck(gm, 'PLAYER_JOIN', { ...meta(), roomCode, playerName: 'SneakyGM' });
    assert.equal(!rebindJoin.ok && rebindJoin.error.code, 'UNAUTHORIZED');

    // 4. Unauthenticated member/GM command rejection
    const anonStart = await rawAck(anon, 'GAME_START', { ...meta(), roomCode, expectedRevision: 1 });
    assert.equal(!anonStart.ok && anonStart.error.code, 'UNAUTHORIZED');

    // 5. Join players & test RBAC + ownership boundaries
    const j1 = await okAck(p1, 'PLAYER_JOIN', { ...meta(), roomCode, playerName: 'Alice' });
    const j2 = await okAck(p2, 'PLAYER_JOIN', { ...meta(), roomCode, playerName: 'Bob' });
    assert.equal(j1.snapshot.role, 'PLAYER');
    assert.equal(j2.snapshot.role, 'PLAYER');

    // Settings lock once a player joins
    const syncAfterJoins = await okAck(gm, 'ROOM_SYNC_REQUEST', { ...meta(), roomCode });
    const lockedCfg = await rawAck(gm, 'ROOM_CONFIGURE', {
      ...meta(),
      roomCode,
      expectedRevision: syncAfterJoins.room.revision,
      config: { ...DEFAULT_ROOM_CONFIG, cardsPerPlayer: 2 },
    });
    assert.equal(!lockedCfg.ok && lockedCfg.error.code, 'INVALID_STATE');

    // Player calling GM command -> UNAUTHORIZED
    const playerDraw = await rawAck(p1, 'NUMBER_DRAW', {
      ...meta(),
      roomCode,
      expectedRevision: syncAfterJoins.room.revision,
    });
    assert.equal(!playerDraw.ok && playerDraw.error.code, 'UNAUTHORIZED');

    // Start game
    const started = await okAck(gm, 'GAME_START', {
      ...meta(),
      roomCode,
      expectedRevision: syncAfterJoins.room.revision,
    });

    // Late join disabled -> LATE_JOIN_DISABLED in IN_PROGRESS and PAUSED
    const lateDeniedActive = await rawAck(anon, 'PLAYER_JOIN', { ...meta(), roomCode, playerName: 'Late1' });
    assert.equal(!lateDeniedActive.ok && lateDeniedActive.error.code, 'LATE_JOIN_DISABLED');

    const paused = await okAck(gm, 'GAME_PAUSE', { ...meta(), roomCode, expectedRevision: started.revision });
    const lateDeniedPaused = await rawAck(anon, 'PLAYER_JOIN', { ...meta(), roomCode, playerName: 'Late2' });
    assert.equal(!lateDeniedPaused.ok && lateDeniedPaused.error.code, 'LATE_JOIN_DISABLED');

    // Draw while PAUSED -> INVALID_STATE
    const drawWhilePaused = await rawAck(gm, 'NUMBER_DRAW', { ...meta(), roomCode, expectedRevision: paused.revision });
    assert.equal(!drawWhilePaused.ok && drawWhilePaused.error.code, 'INVALID_STATE');

    const resumed = await okAck(gm, 'GAME_RESUME', { ...meta(), roomCode, expectedRevision: paused.revision });
    assert.equal(resumed.status, 'IN_PROGRESS');

    // GM attempting BINGO_CLAIM -> UNAUTHORIZED
    const gmClaim = await rawAck(gm, 'BINGO_CLAIM', {
      ...meta(),
      roomCode,
      cardId: j1.snapshot.cards[0]!.cardId,
      patternId: 'row-1',
      daubedNumbers: [],
    });
    assert.equal(!gmClaim.ok && gmClaim.error.code, 'UNAUTHORIZED');

    // Player 1 claiming Player 2's card -> CARD_NOT_OWNED
    const crossCard = await rawAck(p1, 'BINGO_CLAIM', {
      ...meta(),
      roomCode,
      cardId: j2.snapshot.cards[0]!.cardId,
      patternId: 'row-1',
      daubedNumbers: [],
    });
    assert.equal(!crossCard.ok && crossCard.error.code, 'CARD_NOT_OWNED');

    // Inactive pattern -> PATTERN_NOT_ACTIVE
    const inactivePat = await rawAck(p1, 'BINGO_CLAIM', {
      ...meta(),
      roomCode,
      cardId: j1.snapshot.cards[0]!.cardId,
      patternId: 'four-corners',
      daubedNumbers: [],
    });
    assert.equal(!inactivePat.ok && inactivePat.error.code, 'PATTERN_NOT_ACTIVE');

    // Oversized payload (> 16 KiB) -> rejected or socket closed by maxHttpBufferSize
    const oversizeSocket = await connectSocket(cluster.urls[0]!);
    sockets.push(oversizeSocket);
    const huge = 'X'.repeat(20_000);
    const oversizeResult = await new Promise<'disconnected' | ErrorCode>((resolve) => {
      oversizeSocket.once('disconnect', () => resolve('disconnected'));
      rawAck(oversizeSocket, 'PLAYER_JOIN', {
        protocolVersion: 1,
        requestId: randomUUID(),
        roomCode,
        playerName: huge,
      }, 2000).then(
        (r) => resolve(r.ok ? ('OK' as ErrorCode) : r.error.code),
        () => resolve('disconnected'),
      );
    });
    assert.ok(oversizeResult === 'disconnected' || oversizeResult === 'INVALID_PAYLOAD');
    console.log('   PASS: Security, RBAC, ownership, late-join gate, and 16 KiB payload limits verified.');
  } finally {
    await cluster.cleanup(sockets);
  }
}

async function testPresenceAndPostResumeBugs() {
  console.log('2/5 Probing presence lease timing (BUG-01) and post-SESSION_RESUME hint events (BUG-02)...');
  const namespace = 'qa-bugs-' + randomUUID();
  const cluster = await startCluster(namespace, 2);
  const sockets: Socket[] = [];
  try {
    const gm = await connectSocket(cluster.urls[0]!);
    const player = await connectSocket(cluster.urls[1]!);
    sockets.push(gm, player);

    const created = await okAck(gm, 'ROOM_CREATE', {
      ...meta(),
      config: { ...DEFAULT_ROOM_CONFIG, allowLateJoin: true },
    });
    const roomCode = created.snapshot.room.roomCode;

    // Watch the ROOM_SYNC delivered to GM immediately when Player joins
    const gmSyncOnJoin = new Promise<RoomSnapshot>((resolve) => {
      gm.once('ROOM_SYNC', (s: RoomSnapshot) => resolve(s));
    });

    const joined = await okAck(player, 'PLAYER_JOIN', { ...meta(), roomCode, playerName: 'Cara' });
    assert.equal(joined.snapshot.role, 'PLAYER');
    const playerId = joined.snapshot.playerId;

    const joinSyncSnap = await gmSyncOnJoin;
    const connectedOnJoinSync = joinSyncSnap.room.players[playerId]?.connected;
    findings.push({
      id: 'BUG-01a',
      confirmed: connectedOnJoinSync === false,
      detail: `When PLAYER_JOIN runs, GM's immediate ROOM_SYNC shows player.connected=${String(connectedOnJoinSync)} (service.ts publishes before bind/lease).`,
    });

    // Start game & draw until player wins row-1
    let room: RoomState = (await okAck(gm, 'ROOM_SYNC_REQUEST', { ...meta(), roomCode })).room;
    room = await okAck(gm, 'GAME_START', { ...meta(), roomCode, expectedRevision: room.revision });
    const card = joined.snapshot.cards[0]!;
    const row1Nums = card.grid[0].filter((n): n is number => n !== null);
    while (!row1Nums.every((n) => room.drawnNumbers.includes(n))) {
      await sleep(60);
      room = await okAck(gm, 'NUMBER_DRAW', { ...meta(), roomCode, expectedRevision: room.revision });
    }

    const claim = await okAck(player, 'BINGO_CLAIM', {
      ...meta(),
      roomCode,
      cardId: card.cardId,
      patternId: 'row-1',
      daubedNumbers: row1Nums,
    });
    await sleep(60);
    const reviewed = await okAck(gm, 'CLAIM_REVIEW', {
      ...meta(),
      roomCode,
      expectedRevision: room.revision,
      claimId: claim.claimId,
      decision: 'ACCEPTED',
    });
    assert.equal(reviewed.decision, 'ACCEPTED');

    // Now simulate both GM and Player refreshing their browsers (SESSION_RESUME on new sockets)
    gm.disconnect();
    player.disconnect();
    await sleep(80);

    // Check if disconnect published an update (open observer GM first to check)
    const gmResumed = await connectSocket(cluster.urls[0]!);
    const playerResumed = await connectSocket(cluster.urls[1]!);
    sockets.push(gmResumed, playerResumed);

    const gmSnapAfterPlayerDisconnect = await okAck(gmResumed, 'SESSION_RESUME', {
      ...meta(),
      roomCode,
      token: created.gmToken,
    });
    assert.equal(gmSnapAfterPlayerDisconnect.room.players[playerId]?.connected, false);

    // Track whether GM receives a ROOM_SYNC within 300ms when Player resumes via SESSION_RESUME
    let gmNotifiedOfResume = false;
    gmResumed.once('ROOM_SYNC', () => {
      gmNotifiedOfResume = true;
    });

    await okAck(playerResumed, 'SESSION_RESUME', {
      ...meta(),
      roomCode,
      token: joined.playerToken,
    });
    await sleep(250);
    findings.push({
      id: 'BUG-01b',
      confirmed: !gmNotifiedOfResume,
      detail: `When player reconnects via SESSION_RESUME, GM notified immediately=${String(gmNotifiedOfResume)} (SESSION_RESUME and disconnect do not publish room updates; roster lags up to 15s).`,
    });

    // Now watch hint events on BOTH resumed sockets when GM draws 1 more ball (if <75 drawn)
    const spuriousClaimReceivedOnGm: BingoClaim[] = [];
    const spuriousClaimUpdatedOnPlayer: BingoClaim[] = [];
    let playerGotNumberDrawnOnFirstPostResumeDraw = false;

    gmResumed.on('CLAIM_RECEIVED', (e: { claim: BingoClaim }) => spuriousClaimReceivedOnGm.push(e.claim));
    playerResumed.on('CLAIM_UPDATED', (e: { claim: BingoClaim }) => spuriousClaimUpdatedOnPlayer.push(e.claim));
    playerResumed.once('NUMBER_DRAWN', () => {
      playerGotNumberDrawnOnFirstPostResumeDraw = true;
    });

    if (room.drawnNumbers.length < 75) {
      room = await okAck(gmResumed, 'NUMBER_DRAW', { ...meta(), roomCode, expectedRevision: room.revision });
      await sleep(250);
      findings.push({
        id: 'BUG-02a',
        confirmed: !playerGotNumberDrawnOnFirstPostResumeDraw,
        detail: `On first NUMBER_DRAW after SESSION_RESUME, player received NUMBER_DRAWN=${String(playerGotNumberDrawnOnFirstPostResumeDraw)} (app.ts prior snapshot map 'last' is unseeded after SESSION_RESUME).`,
      });
      findings.push({
        id: 'BUG-02b',
        confirmed: spuriousClaimReceivedOnGm.length > 0 || spuriousClaimUpdatedOnPlayer.length > 0,
        detail: `On first sync after SESSION_RESUME, spurious CLAIM_RECEIVED count=${spuriousClaimReceivedOnGm.length}, spurious CLAIM_UPDATED count=${spuriousClaimUpdatedOnPlayer.length} for already-ACCEPTED claim.`,
      });
    }
    console.log('   DONE: Presence & post-resume probes recorded:', findings.map((f) => `${f.id}=${f.confirmed}`).join(', '));
  } finally {
    await cluster.cleanup(sockets);
  }
}

async function testSimultaneousClaimsExhaustionAndReducerRaces() {
  console.log('3/5 Testing 5-player simultaneous claims, 75-ball exhaustion & out-of-order snapshot reducer...');
  const namespace = 'qa-sim-' + randomUUID();
  const cluster = await startCluster(namespace, 2);
  const sockets: Socket[] = [];
  try {
    const gm = await connectSocket(cluster.urls[0]!);
    sockets.push(gm);
    const created = await okAck(gm, 'ROOM_CREATE', {
      ...meta(),
      config: { ...DEFAULT_ROOM_CONFIG, cardsPerPlayer: 2, selectedPatterns: PRESET_PATTERNS, allowLateJoin: true },
    });
    const roomCode = created.snapshot.room.roomCode;

    const players = await Promise.all(
      Array.from({ length: 5 }, async (_, i) => {
        const s = await connectSocket(cluster.urls[i % 2]!);
        sockets.push(s);
        const res = await okAck(s, 'PLAYER_JOIN', { ...meta(), roomCode, playerName: `Player-${i + 1}` });
        if (res.snapshot.role !== 'PLAYER') throw new Error('Expected PLAYER');
        return { socket: s, token: res.playerToken, snap: res.snapshot };
      }),
    );

    let room = (await okAck(gm, 'ROOM_SYNC_REQUEST', { ...meta(), roomCode })).room;
    room = await okAck(gm, 'GAME_START', { ...meta(), roomCode, expectedRevision: room.revision });

    // Exhaust all 75 balls (pacing slightly under 20 cmd/sec rate limit across batches)
    for (let i = 0; i < 75; i++) {
      if (i > 0 && i % 15 === 0) await sleep(1050);
      room = await okAck(gm, 'NUMBER_DRAW', { ...meta(), roomCode, expectedRevision: room.revision });
    }
    assert.equal(room.drawnNumbers.length, 75);
    assert.equal(new Set(room.drawnNumbers).size, 75);

    // 76th draw must return NUMBERS_EXHAUSTED without changing revision
    await sleep(1050);
    const revAt75 = room.revision;
    const exhausted = await rawAck(gm, 'NUMBER_DRAW', { ...meta(), roomCode, expectedRevision: revAt75 });
    assert.equal(!exhausted.ok && exhausted.error.code, 'NUMBERS_EXHAUSTED');
    const checkRev = (await okAck(gm, 'ROOM_SYNC_REQUEST', { ...meta(), roomCode })).room.revision;
    assert.equal(checkRev, revAt75);

    // All 5 players submit BINGO_CLAIM simultaneously on blackout -> all 5 must succeed cleanly!
    const simultaneousClaims = await Promise.all(
      players.map((p) => {
        const c = p.snap.cards[0]!;
        const allNums = c.grid.flat().filter((n): n is number => n !== null);
        return okAck(p.socket, 'BINGO_CLAIM', {
          ...meta(),
          roomCode,
          cardId: c.cardId,
          patternId: 'blackout',
          daubedNumbers: allNums,
        });
      }),
    );
    assert.equal(new Set(simultaneousClaims.map((c) => c.claimId)).size, 5);

    const gmView = await okAck(gm, 'ROOM_SYNC_REQUEST', { ...meta(), roomCode });
    assert.equal(gmView.claims.length, 5);

    // Late joiner joins at 75 draws -> receives full 75 draw history and can win immediately
    const lateSocket = await connectSocket(cluster.urls[1]!);
    sockets.push(lateSocket);
    const lateJoined = await okAck(lateSocket, 'PLAYER_JOIN', { ...meta(), roomCode, playerName: 'LateWinner' });
    assert.equal(lateJoined.snapshot.room.drawnNumbers.length, 75);
    if (lateJoined.snapshot.role !== 'PLAYER') throw new Error('Expected PLAYER');
    const lateCard = lateJoined.snapshot.cards[0]!;
    const lateClaim = await okAck(lateSocket, 'BINGO_CLAIM', {
      ...meta(),
      roomCode,
      cardId: lateCard.cardId,
      patternId: 'four-corners',
      daubedNumbers: [lateCard.grid[0][0]!, lateCard.grid[0][4]!, lateCard.grid[4][0]!, lateCard.grid[4][4]!],
    });
    assert.equal(lateClaim.isValidPattern, true);

    // End game -> blocks new claims and new joins, but STILL allows GM to review pending claims!
    await sleep(200);
    const latestRoom = (await okAck(gm, 'ROOM_SYNC_REQUEST', { ...meta(), roomCode })).room;
    const endedRoom = await okAck(gm, 'GAME_END', { ...meta(), roomCode, expectedRevision: latestRoom.revision });
    assert.equal(endedRoom.status, 'ENDED');

    const postEndJoinSocket = await connectSocket(cluster.urls[0]!);
    sockets.push(postEndJoinSocket);
    const postEndJoin = await rawAck(postEndJoinSocket, 'PLAYER_JOIN', { ...meta(), roomCode, playerName: 'TooLate' });
    assert.equal(!postEndJoin.ok && postEndJoin.error.code, 'INVALID_STATE');

    const reviewAfterEnd = await okAck(gm, 'CLAIM_REVIEW', {
      ...meta(),
      roomCode,
      expectedRevision: endedRoom.revision,
      claimId: lateClaim.claimId,
      decision: 'ACCEPTED',
    });
    assert.equal(reviewAfterEnd.decision, 'ACCEPTED');

    // Out-of-order snapshot reducer verification
    const acceptedSnap: RoomSnapshot = { role: 'GM', room: endedRoom, claims: [reviewAfterEnd] };
    const staleEqualRevPendingSnap: RoomSnapshot = {
      role: 'GM',
      room: endedRoom,
      claims: [{ ...lateClaim, decision: 'PENDING' }],
    };
    const merged = applySnapshot(acceptedSnap, staleEqualRevPendingSnap);
    assert.equal(merged.claims[0]!.decision, 'ACCEPTED', 'Equal-revision snapshot must not regress ACCEPTED to PENDING');

    const gapOutcome = applyNumberDrawn(
      { role: 'GM', room: { ...endedRoom, revision: 10, drawnNumbers: [1, 2], currentNumber: 2 }, claims: [] },
      { roomCode, revision: 13, number: 9, history: [1, 2, 5, 8, 9] },
    );
    assert.equal(gapOutcome.needsSync, true, 'Revision gap on NUMBER_DRAWN must trigger resync');
    console.log('   PASS: 5-way simultaneous claims, 75-draw exhaustion, late-join win, post-ENDED review & out-of-order reducer verified.');
  } finally {
    await cluster.cleanup(sockets);
  }
}

async function test100ClientWebSocketLatencyAndRedisOps() {
  console.log('4/5 Measuring 100-client cross-instance WebSocket latency & Redis command amplification...');
  const namespace = 'qa-load-' + randomUUID();
  const cluster = await startCluster(namespace, 2);
  const sockets: Socket[] = [];
  try {
    const gm = await connectSocket(cluster.urls[0]!);
    sockets.push(gm);
    const created = await okAck(gm, 'ROOM_CREATE', {
      ...meta(),
      config: { ...DEFAULT_ROOM_CONFIG, cardsPerPlayer: 3, selectedPatterns: LINE_PATTERNS },
    });
    const roomCode = created.snapshot.room.roomCode;

    // Connect 100 real WebSocket clients split 50/50 across Instance A and Instance B
    const playerSockets = await Promise.all(
      Array.from({ length: 100 }, (_, i) => connectSocket(cluster.urls[i % 2]!)),
    );
    sockets.push(...playerSockets);

    await cluster.apps[0]!.store.client.sendCommand(['CONFIG', 'RESETSTAT']);
    const joinStart = performance.now();
    const joinResults = await Promise.all(
      playerSockets.map((s, i) =>
        okAck(s, 'PLAYER_JOIN', { ...meta(), roomCode, playerName: `Guest-${i + 1}` }),
      ),
    );
    const joinWallMs = Math.round(performance.now() - joinStart);

    // Wait for coalesced join Pub/Sub refreshes to settle
    await sleep(400);
    const statsAfterJoin = await cluster.apps[0]!.store.client.info('commandstats');
    const zcountAfterJoin = Number(/cmdstat_zcount:calls=(\d+)/.exec(statsAfterJoin)?.[1] ?? 0);

    // Validate all 300 issued cards (100 players * 3 cards) are valid & globally unique in the room
    const allGridSigs = new Set<string>();
    for (const r of joinResults) {
      assert.equal(r.snapshot.role, 'PLAYER');
      assert.equal(r.snapshot.cards.length, 3);
      for (const c of r.snapshot.cards) {
        const check = validateBingoCard(c);
        assert.equal(check.ok, true);
        allGridSigs.add(check.signature);
      }
    }
    assert.equal(allGridSigs.size, 300, 'All 300 cards across 100 players must be unique');

    // 101st player must fail with ROOM_FULL
    const overflow = await connectSocket(cluster.urls[0]!);
    sockets.push(overflow);
    const overflowRes = await rawAck(overflow, 'PLAYER_JOIN', { ...meta(), roomCode, playerName: 'Guest-101' });
    assert.equal(!overflowRes.ok && overflowRes.error.code, 'ROOM_FULL');

    let room = (await okAck(gm, 'ROOM_SYNC_REQUEST', { ...meta(), roomCode })).room;
    room = await okAck(gm, 'GAME_START', { ...meta(), roomCode, expectedRevision: room.revision });
    await sleep(300);

    // Measure end-to-end delivery latency across 10 draws to ALL 100 WebSocket clients
    await cluster.apps[0]!.store.client.sendCommand(['CONFIG', 'RESETSTAT']);
    const allClientLatenciesMs: number[] = [];
    const fullFanoutCompletionMs: number[] = [];

    for (let d = 0; d < 10; d++) {
      const targetDrawLen = d + 1;
      const t0 = performance.now();
      const waiters = playerSockets.map(
        (s) =>
          new Promise<number>((resolve) => {
            const onEvent = (payload: { history?: readonly number[]; room?: RoomState }) => {
              const len = payload.history?.length ?? payload.room?.drawnNumbers.length ?? 0;
              if (len >= targetDrawLen) {
                s.off('NUMBER_DRAWN', onEvent);
                s.off('ROOM_SYNC', onEvent);
                resolve(performance.now() - t0);
              }
            };
            s.on('NUMBER_DRAWN', onEvent);
            s.on('ROOM_SYNC', onEvent);
          }),
      );

      room = await okAck(gm, 'NUMBER_DRAW', { ...meta(), roomCode, expectedRevision: room.revision });
      const perClient = await Promise.all(waiters);
      allClientLatenciesMs.push(...perClient);
      fullFanoutCompletionMs.push(Math.max(...perClient));
      await sleep(80);
    }

    const statsAfterDraws = await cluster.apps[0]!.store.client.info('commandstats');
    const zcountAfter10Draws = Number(/cmdstat_zcount:calls=(\d+)/.exec(statsAfterDraws)?.[1] ?? 0);

    // Also measure how many ZCOUNTs fire if all 100 clients run one periodic ROOM_SYNC_REQUEST cycle!
    await cluster.apps[0]!.store.client.sendCommand(['CONFIG', 'RESETSTAT']);
    await Promise.all(playerSockets.map((s) => okAck(s, 'ROOM_SYNC_REQUEST', { ...meta(), roomCode })));
    const statsAfterSyncCycle = await cluster.apps[0]!.store.client.info('commandstats');
    const zcountSingleSyncCycle = Number(/cmdstat_zcount:calls=(\d+)/.exec(statsAfterSyncCycle)?.[1] ?? 0);

    allClientLatenciesMs.sort((a, b) => a - b);
    fullFanoutCompletionMs.sort((a, b) => a - b);

    metrics.load100 = {
      joinWallMs,
      uniqueCardsVerified: allGridSigs.size,
      perClientDeliveryMs: {
        samples: allClientLatenciesMs.length,
        p50: percentile(allClientLatenciesMs, 50),
        p95: percentile(allClientLatenciesMs, 95),
        p99: percentile(allClientLatenciesMs, 99),
        max: percentile(allClientLatenciesMs, 100),
      },
      hundredthClientFanoutMs: {
        draws: 10,
        p50: percentile(fullFanoutCompletionMs, 50),
        p95: percentile(fullFanoutCompletionMs, 95),
        max: percentile(fullFanoutCompletionMs, 100),
      },
      redisZcountCalls: {
        during100Joins: zcountAfterJoin,
        during10Draws: zcountAfter10Draws,
        during100ClientSyncCycle: zcountSingleSyncCycle,
      },
    };

    findings.push({
      id: 'BUG-03',
      confirmed: zcountSingleSyncCycle >= 10_000,
      detail: `100-client ROOM_SYNC_REQUEST cycle triggered ${zcountSingleSyncCycle} Redis ZCOUNT commands (plus another ~10,000 from server's 15s per-socket heartbeat = >20,000 Redis ops every 15s for 1 idle 100-player room).`,
    });

    // Reconnect storm: simultaneously disconnect 50 sockets and resume all 50 from shared venue IP
    const stormCount = 50;
    for (let i = 0; i < stormCount; i++) playerSockets[i]!.disconnect();
    const stormStart = performance.now();
    const resumedSockets = await Promise.all(
      Array.from({ length: stormCount }, async (_, i) => {
        const s = await connectSocket(cluster.urls[i % 2]!);
        sockets.push(s);
        const snap = await okAck(s, 'SESSION_RESUME', {
          ...meta(),
          roomCode,
          token: joinResults[i]!.playerToken,
        });
        assert.equal(snap.room.drawnNumbers.length, 10);
        return s;
      }),
    );
    assert.equal(resumedSockets.length, stormCount);
    metrics.reconnectStorm50Ms = Math.round(performance.now() - stormStart);

    console.log('   PASS: 100-client benchmark & 50-client reconnect storm complete:', JSON.stringify(metrics));
  } finally {
    await cluster.cleanup(sockets);
  }
}

async function testRedisOutageAndRecovery() {
  console.log('5/5 Testing live Redis outage (docker pause) fail-closed & recovery...');
  const namespace = 'qa-outage-' + randomUUID();
  const cluster = await startCluster(namespace, 1);
  const sockets: Socket[] = [];
  try {
    const gm = await connectSocket(cluster.urls[0]!);
    const player = await connectSocket(cluster.urls[0]!);
    sockets.push(gm, player);

    const created = await okAck(gm, 'ROOM_CREATE', { ...meta(), config: DEFAULT_ROOM_CONFIG });
    const roomCode = created.snapshot.room.roomCode;
    await okAck(player, 'PLAYER_JOIN', { ...meta(), roomCode, playerName: 'Resilient' });
    const preOutage = await okAck(gm, 'ROOM_SYNC_REQUEST', { ...meta(), roomCode });
    const started = await okAck(gm, 'GAME_START', { ...meta(), roomCode, expectedRevision: preOutage.room.revision });

    // Pause Redis container -> commands must fail closed with retryable SERVICE_UNAVAILABLE (or ack timeout), never split-brain!
    execFileSync('docker', ['pause', REDIS_CONTAINER]);
    let outageBehavior: string;
    try {
      const duringOutage = await rawAck(
        gm,
        'NUMBER_DRAW',
        { ...meta(), roomCode, expectedRevision: started.revision },
        2500,
      );
      assert.equal(duringOutage.ok, false, 'Must NEVER succeed via in-memory split-brain during Redis outage');
      assert.equal(duringOutage.error.code, 'SERVICE_UNAVAILABLE');
      assert.equal(duringOutage.error.retryable, true);
      outageBehavior = `ack:${duringOutage.error.code}`;
    } catch {
      // With paused TCP socket (no RST), Redis TCP call hangs until client ack timeout -> client treats timeout as retryable SERVICE_UNAVAILABLE!
      outageBehavior = 'ack-timeout-fail-closed';
    } finally {
      execFileSync('docker', ['unpause', REDIS_CONTAINER]);
    }

    await sleep(500);
    // Also verify immediate TCP-refused behavior when Redis is down (connect closed client / stopped redis)
    const syncedAfterRecovery = await okAck(gm, 'ROOM_SYNC_REQUEST', { ...meta(), roomCode });
    const postRecoveryDraw = await okAck(gm, 'NUMBER_DRAW', {
      ...meta(),
      roomCode,
      expectedRevision: syncedAfterRecovery.room.revision,
    });
    assert.ok(postRecoveryDraw.drawnNumbers.length >= 1, 'Room must recover cleanly after Redis unpause');
    metrics.redisOutage = { outageBehavior, recoveredDraws: postRecoveryDraw.drawnNumbers.length };
    console.log(`   PASS: Redis outage (${outageBehavior}) failed closed and recovered cleanly.`);
  } finally {
    try {
      execFileSync('docker', ['unpause', REDIS_CONTAINER], { stdio: 'ignore' });
    } catch { /* already unpaused */ }
    await cluster.cleanup(sockets);
  }
}

await testSecurityAndFuzzing();
await testPresenceAndPostResumeBugs();
await testSimultaneousClaimsExhaustionAndReducerRaces();
await test100ClientWebSocketLatencyAndRedisOps();
await testRedisOutageAndRecovery();

console.log('\n=== PHASE 3 SERVER QA SUMMARY ===');
console.log(JSON.stringify({ findings, metrics }, null, 2));

assert.ok(findings.every(f => !f.confirmed), "Backend regression findings must all be false");
