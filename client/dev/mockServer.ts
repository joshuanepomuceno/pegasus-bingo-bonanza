/**
 * DEV-ONLY in-memory protocol v1 server so the frontend can run before the real
 * backend (server/, owned by Codex) exists. NOT for production: single process,
 * no Redis, no rate limits, no token hashing, no TTL cleanup.
 *
 *   npm run dev:mock            # listens on :3001, path /api/socket-io/socket.io
 *   MOCK_LATENCY_MS=300 npm run dev:mock
 */
import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { Server, type Socket } from 'socket.io';
import type {
  BingoCard, BingoClaim, CommandPayloads, ErrorCode, Grid, PlayerSummary, Result, RoomConfig, RoomSnapshot,
  RoomState, RoomStatus,
} from '../../shared/types.ts';
import { PRESET_PATTERNS } from '../../shared/patterns.ts';
import { normalizePlayerName, validateRoomConfig, verifyBingoClaim } from '../../qa/unit/helpers/specOracle.ts';

const PORT = Number(process.env.MOCK_PORT ?? 3001);
const APP_ORIGIN = process.env.APP_ORIGIN ?? 'http://localhost:5173';
const LATENCY = Number(process.env.MOCK_LATENCY_MS ?? 0);
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const DAY = 24 * 3600 * 1000;

interface Player { id: string; name: string; token: string; cards: BingoCard[] }
interface Room {
  code: string; revision: number; status: RoomStatus; config: RoomConfig; drawn: number[];
  players: Map<string, Player>; gmToken: string; claims: BingoClaim[]; expiresAt: number;
}
interface Bound { roomCode: string; role: 'GM' | 'PLAYER'; playerId?: string }

const rooms = new Map<string, Room>();
const idempotent = new Map<string, { payload: string; result: unknown }>();

const fail = (code: ErrorCode, message: string, retryable = false): Result<never> =>
  ({ ok: false, error: { code, message, retryable } });
const ok = <T>(data: T): Result<T> => ({ ok: true, data });

function shuffle<T>(xs: T[]): T[] {
  for (let i = xs.length - 1; i > 0; i--) { const j = randomInt(i + 1); [xs[i], xs[j]] = [xs[j]!, xs[i]!]; }
  return xs;
}

function makeCard(ownerId: string, taken: Set<string>): BingoCard {
  for (;;) {
    const cols = [0, 1, 2, 3, 4].map((c) => shuffle(Array.from({ length: 15 }, (_, i) => c * 15 + i + 1)).slice(0, 5));
    const grid = Array.from({ length: 5 }, (_, r) => Array.from({ length: 5 }, (_, c) => (r === 2 && c === 2 ? null : cols[c]![r]!)));
    const sig = grid.flat().join(',');
    if (taken.has(sig)) continue;
    taken.add(sig);
    return { cardId: `card-${randomUUID().slice(0, 8)}`, ownerId, grid: grid as unknown as Grid<number | null> };
  }
}

function newCode(): string {
  for (;;) {
    const code = Array.from({ length: 8 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');
    if (!rooms.has(code)) return code;
  }
}

const httpServer = createServer((_req, res) => { res.writeHead(404).end(); });
const io = new Server(httpServer, { path: '/api/socket-io/socket.io', transports: ['websocket'], maxHttpBufferSize: 16 * 1024 });

function socketsOf(code: string): Socket[] {
  const ids = io.sockets.adapter.rooms.get(`room:${code}`) ?? new Set<string>();
  return [...ids].map((id) => io.sockets.sockets.get(id)).filter((s): s is Socket => !!s);
}
const boundOf = (s: Socket) => s.data as Partial<Bound>;

function roomState(room: Room): RoomState {
  const players: Record<string, PlayerSummary> = {};
  const online = new Set(socketsOf(room.code).map((s) => boundOf(s).playerId).filter(Boolean));
  for (const p of room.players.values()) players[p.id] = { id: p.id, name: p.name, connected: online.has(p.id), cardCount: p.cards.length };
  return {
    protocolVersion: 1, roomCode: room.code, revision: room.revision, status: room.status, config: room.config,
    drawnNumbers: [...room.drawn], currentNumber: room.drawn.at(-1) ?? null, players, expiresAt: room.expiresAt,
  };
}

function snapshotFor(room: Room, b: Partial<Bound>): RoomSnapshot {
  if (b.role === 'GM') return { role: 'GM', room: roomState(room), claims: room.claims };
  const p = room.players.get(b.playerId!)!;
  return { role: 'PLAYER', room: roomState(room), playerId: p.id, cards: p.cards, claims: room.claims.filter((c) => c.playerId === p.id) };
}

function syncAll(room: Room, onlyGm = false): void {
  for (const s of socketsOf(room.code)) {
    const b = boundOf(s);
    if (onlyGm && b.role !== 'GM') continue;
    s.emit('ROOM_SYNC', snapshotFor(room, b));
  }
}

function bind(socket: Socket, room: Room, b: Bound): void {
  socket.data = b;
  void socket.join(`room:${room.code}`);
}

function liveRoom(code: unknown): Room | Result<never> {
  const room = typeof code === 'string' ? rooms.get(code) : undefined;
  if (!room) return fail('ROOM_NOT_FOUND', 'Room not found.');
  if (room.expiresAt <= Date.now()) return fail('ROOM_EXPIRED', 'Room expired.');
  return room;
}

function member(socket: Socket, code: unknown, role?: 'GM' | 'PLAYER'): Room | Result<never> {
  const r = liveRoom(code);
  if ('ok' in r) return r;
  const b = boundOf(socket);
  if (b.roomCode !== r.code || (role && b.role !== role)) return fail('UNAUTHORIZED', 'Not authorized for this room.');
  return r;
}

function revision(room: Room, expected: unknown): Result<never> | null {
  return expected === room.revision ? null : fail('CONFLICT', 'Room changed. Sync and retry.', true);
}

type Handler = (socket: Socket, p: Record<string, unknown>) => Result<unknown>;

const handlers: { [K in keyof CommandPayloads]: Handler } = {
  ROOM_CREATE(socket, p) {
    const config = p.config as RoomConfig;
    const v = config && typeof config === 'object' ? validateRoomConfig(config) : { ok: false as const, reason: 'missing' };
    if (!v.ok) return fail('INVALID_PAYLOAD', `Invalid config: ${v.reason}`);
    const room: Room = {
      code: newCode(), revision: 1, status: 'LOBBY', config: canonical(config), drawn: [], players: new Map(),
      gmToken: randomBytes(32).toString('base64url'), claims: [], expiresAt: Date.now() + DAY,
    };
    rooms.set(room.code, room);
    bind(socket, room, { roomCode: room.code, role: 'GM' });
    return ok({ gmToken: room.gmToken, joinUrl: `${APP_ORIGIN}/join/${room.code}`, snapshot: snapshotFor(room, socket.data) });
  },
  PLAYER_JOIN(socket, p) {
    const r = liveRoom(p.roomCode);
    if ('ok' in r) return r;
    if (r.status === 'ENDED') return fail('INVALID_STATE', 'Game has ended.');
    if (r.status !== 'LOBBY' && !r.config.allowLateJoin) return fail('LATE_JOIN_DISABLED', 'Late joining is disabled.');
    if (r.players.size >= 100) return fail('ROOM_FULL', 'Room is full.');
    const name = normalizePlayerName(String(p.playerName ?? ''));
    if (!name.ok) return fail('INVALID_PAYLOAD', 'Invalid name.');
    const id = `p-${randomUUID().slice(0, 8)}`;
    const taken = new Set([...r.players.values()].flatMap((pl) => pl.cards.map((c) => c.grid.flat().join(','))));
    const player: Player = { id, name: name.value, token: randomBytes(32).toString('base64url'), cards: [] };
    for (let i = 0; i < r.config.cardsPerPlayer; i++) player.cards.push(makeCard(id, taken));
    r.players.set(id, player);
    r.revision++;
    bind(socket, r, { roomCode: r.code, role: 'PLAYER', playerId: id });
    syncAll(r);
    return ok({ playerToken: player.token, snapshot: snapshotFor(r, socket.data) });
  },
  SESSION_RESUME(socket, p) {
    const r = liveRoom(p.roomCode);
    if ('ok' in r) return r;
    if (p.token === r.gmToken) bind(socket, r, { roomCode: r.code, role: 'GM' });
    else {
      const pl = [...r.players.values()].find((x) => x.token === p.token);
      if (!pl) return fail('UNAUTHORIZED', 'Invalid token.');
      bind(socket, r, { roomCode: r.code, role: 'PLAYER', playerId: pl.id });
      syncAll(r, true); // presence changed (no revision bump)
    }
    return ok(snapshotFor(r, socket.data));
  },
  ROOM_SYNC_REQUEST(socket, p) {
    const r = member(socket, p.roomCode);
    return 'ok' in r ? r : ok(snapshotFor(r, socket.data));
  },
  ROOM_CONFIGURE(socket, p) {
    const r = member(socket, p.roomCode, 'GM');
    if ('ok' in r) return r;
    const c = revision(r, p.expectedRevision); if (c) return c;
    if (r.status !== 'LOBBY' || r.players.size) return fail('INVALID_STATE', 'Settings are locked.');
    const v = validateRoomConfig(p.config as RoomConfig);
    if (!v.ok) return fail('INVALID_PAYLOAD', v.reason);
    r.config = canonical(p.config as RoomConfig); r.revision++; syncAll(r);
    return ok(roomState(r));
  },
  GAME_START: transition(['LOBBY'], 'IN_PROGRESS', (r) => r.players.size > 0),
  GAME_PAUSE: transition(['IN_PROGRESS'], 'PAUSED'),
  GAME_RESUME: transition(['PAUSED'], 'IN_PROGRESS'),
  GAME_END: transition(['LOBBY', 'IN_PROGRESS', 'PAUSED'], 'ENDED'),
  NUMBER_DRAW(socket, p) {
    const r = member(socket, p.roomCode, 'GM');
    if ('ok' in r) return r;
    const c = revision(r, p.expectedRevision); if (c) return c;
    if (r.status !== 'IN_PROGRESS') return fail('INVALID_STATE', 'Game is not in progress.');
    const remaining = Array.from({ length: 75 }, (_, i) => i + 1).filter((n) => !r.drawn.includes(n));
    if (!remaining.length) return fail('NUMBERS_EXHAUSTED', 'All numbers drawn.');
    const n = remaining[randomInt(remaining.length)]!;
    r.drawn.push(n); r.revision++;
    io.to(`room:${r.code}`).emit('NUMBER_DRAWN', { roomCode: r.code, revision: r.revision, number: n, history: [...r.drawn] });
    syncAll(r);
    return ok(roomState(r));
  },
  BINGO_CLAIM(socket, p) {
    const r = member(socket, p.roomCode, 'PLAYER');
    if ('ok' in r) return r;
    if (r.status !== 'IN_PROGRESS' && r.status !== 'PAUSED') return fail('INVALID_STATE', 'Game is not active.');
    const pl = r.players.get(boundOf(socket).playerId!)!;
    const card = pl.cards.find((c) => c.cardId === p.cardId);
    if (!card) return fail('CARD_NOT_OWNED', 'Not your card.');
    const existing = r.claims.find((c) => c.playerId === pl.id && c.cardId === card.cardId && c.patternId === p.patternId);
    if (existing) return ok(existing);
    const v = verifyBingoClaim({ card, drawnNumbers: r.drawn, activePatterns: r.config.selectedPatterns,
      patternId: String(p.patternId), daubedNumbers: p.daubedNumbers as number[] });
    if (!v.ok) return fail(v.code, v.code === 'INVALID_CLAIM' ? 'Pattern not complete.' : v.code);
    const pattern = r.config.selectedPatterns.find((x) => x.id === p.patternId)!;
    const claim: BingoClaim = {
      claimId: `claim-${randomUUID().slice(0, 8)}`, playerId: pl.id, playerName: pl.name, cardId: card.cardId,
      patternId: pattern.id, patternName: pattern.name, cardSnapshot: card.grid, matchedIndices: v.matchedIndices,
      timestamp: Date.now(), drawCountAtClaim: r.drawn.length, isValidNumbers: true, isValidPattern: true, decision: 'PENDING',
    };
    r.claims.push(claim);
    for (const s of socketsOf(r.code)) if (boundOf(s).role === 'GM') s.emit('CLAIM_RECEIVED', { roomCode: r.code, revision: r.revision, claim });
    return ok(claim);
  },
  CLAIM_REVIEW(socket, p) {
    const r = member(socket, p.roomCode, 'GM');
    if ('ok' in r) return r;
    const c = revision(r, p.expectedRevision); if (c) return c;
    if (r.status === 'LOBBY') return fail('INVALID_STATE', 'No claims in lobby.');
    const i = r.claims.findIndex((x) => x.claimId === p.claimId);
    if (i < 0) return fail('CLAIM_NOT_FOUND', 'Claim not found.');
    const claim = r.claims[i]!;
    if (claim.decision === p.decision) return ok(claim);
    if (claim.decision !== 'PENDING') return fail('CONFLICT', 'Claim already decided.', false);
    if (p.decision !== 'ACCEPTED' && p.decision !== 'REJECTED') return fail('INVALID_PAYLOAD', 'Bad decision.');
    const updated: BingoClaim = { ...claim, decision: p.decision };
    r.claims[i] = updated;
    for (const s of socketsOf(r.code)) {
      const b = boundOf(s);
      if (b.role === 'GM' || b.playerId === updated.playerId) s.emit('CLAIM_UPDATED', { roomCode: r.code, revision: r.revision, claim: updated });
    }
    return ok(updated);
  },
};

function canonical(config: RoomConfig): RoomConfig {
  const presets = new Map(PRESET_PATTERNS.map((x) => [x.id, x]));
  return { ...config, selectedPatterns: config.selectedPatterns.map((x) => presets.get(x.id) ?? x) };
}

function transition(from: RoomStatus[], to: RoomStatus, guard: (r: Room) => boolean = () => true): Handler {
  return (socket, p) => {
    const r = member(socket, p.roomCode, 'GM');
    if ('ok' in r) return r;
    const c = revision(r, p.expectedRevision); if (c) return c;
    if (!from.includes(r.status) || !guard(r)) return fail('INVALID_STATE', `Cannot go from ${r.status} to ${to}.`);
    r.status = to; r.revision++; syncAll(r);
    return ok(roomState(r));
  };
}

io.on('connection', (socket) => {
  socket.data = {};
  for (const name of Object.keys(handlers) as (keyof CommandPayloads)[]) {
    socket.on(name, (payload: Record<string, unknown>, ack: unknown) => {
      if (typeof ack !== 'function') return;
      const reply = (res: Result<unknown>) => (LATENCY ? setTimeout(() => ack(res), LATENCY) : ack(res));
      if (!payload || typeof payload !== 'object' || typeof payload.requestId !== 'string') return reply(fail('INVALID_PAYLOAD', 'Bad payload.'));
      if (payload.protocolVersion !== 1) return reply(fail('PROTOCOL_MISMATCH', 'Unsupported protocol.'));
      const unauth = name === 'ROOM_CREATE' || name === 'PLAYER_JOIN';
      const key = unauth ? `${name}:${payload.requestId}` : `${name}:${JSON.stringify(socket.data)}:${payload.requestId}`;
      const body = JSON.stringify({ ...payload, requestId: undefined });
      const cached = idempotent.get(key);
      if (cached) {
        if (cached.payload !== body) return reply(fail('CONFLICT', 'requestId reused with a different payload.'));
        const res = cached.result as Result<{ snapshot?: RoomSnapshot }>;
        if (unauth && res.ok) {
          // Replay on a (possibly new) socket: bind it and refresh the snapshot (QA-P1-03).
          const s = res.data.snapshot!;
          const room = rooms.get(s.room.roomCode)!;
          bind(socket, room, s.role === 'GM' ? { roomCode: room.code, role: 'GM' } : { roomCode: room.code, role: 'PLAYER', playerId: s.playerId });
          return reply(ok({ ...res.data, snapshot: snapshotFor(room, socket.data) }));
        }
        return reply(res);
      }
      if (unauth && boundOf(socket).roomCode) return reply(fail('INVALID_STATE', 'Socket already authenticated.'));
      let res: Result<unknown>;
      try { res = handlers[name](socket, payload); } catch (e) { console.error(e); res = fail('INVALID_PAYLOAD', 'Malformed command.'); }
      if (res.ok || !res.error.retryable) idempotent.set(key, { payload: body, result: res });
      reply(res);
    });
  }
  socket.on('disconnect', () => {
    const b = boundOf(socket);
    const room = b.roomCode ? rooms.get(b.roomCode) : undefined;
    if (room && b.role === 'PLAYER') syncAll(room, true);
  });
});

httpServer.listen(PORT, () => {
  console.log(`[mock] Bingo protocol v1 mock listening on http://localhost:${PORT}/api/socket-io/socket.io`);
  console.log('[mock] DEV ONLY — in-memory state, no Redis, no rate limits.');
});
