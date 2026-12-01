/**
 * Socket.IO session wrapper for protocol v1 (API_CONTRACT.md).
 * - websocket-only transport at /api/socket-io/socket.io
 * - every command: one requestId, ack timeout retries reuse it (idempotent replay)
 * - own reconnect loop (QA-P1-01) followed by SESSION_RESUME and full hydration
 * - server hints received while hydrating are buffered and replayed afterwards
 * - ROOM_SYNC_REQUEST every 15 s while live, plus on tab focus / network return
 */
import { io, type ManagerOptions, type Socket, type SocketOptions } from 'socket.io-client';
import type {
  BingoClaim, CommandPayloads, CommandResults, ErrorCode, Result, RoomSnapshot, ServerToClientEvents,
} from '../../../shared/types.ts';
import { reconnectDelayMs } from './reconnect.ts';

export const SOCKET_PATH = '/api/socket-io/socket.io';
export const ACK_TIMEOUT_MS = 8000;
export const SYNC_INTERVAL_MS = 15_000;

export type CommandName = keyof CommandPayloads;
export type CommandInput<K extends CommandName> = Omit<CommandPayloads[K], 'requestId' | 'protocolVersion'>;
export type ConnStatus = 'idle' | 'connecting' | 'hydrating' | 'live' | 'reconnecting' | 'closed';
export type SessionLostReason = 'ROOM_EXPIRED' | 'TOKEN_REVOKED' | 'ROOM_NOT_FOUND' | 'UNAUTHORIZED' | 'PROTOCOL_MISMATCH';
type NumberDrawn = Parameters<ServerToClientEvents['NUMBER_DRAWN']>[0];

export interface ClientHandlers {
  snapshot?(s: RoomSnapshot): void;
  numberDrawn?(e: NumberDrawn): void;
  claim?(claim: BingoClaim, kind: 'received' | 'updated'): void;
  status?(s: ConnStatus): void;
  sessionLost?(reason: SessionLostReason): void;
}

const UNAUTHENTICATED: ReadonlySet<CommandName> = new Set(['ROOM_CREATE', 'PLAYER_JOIN', 'SESSION_RESUME']);
const SESSION_ENDING: ReadonlySet<ErrorCode> = new Set(['ROOM_NOT_FOUND', 'ROOM_EXPIRED', 'UNAUTHORIZED', 'PROTOCOL_MISMATCH']);

interface LooseSocket {
  timeout(ms: number): { emitWithAck(event: string, payload: unknown): Promise<unknown> };
}

export function uuid(): string {
  const c = globalThis.crypto;
  if (typeof c?.randomUUID === 'function') return c.randomUUID();
  // randomUUID is unavailable outside secure contexts (e.g. http://192.168.x.x on a LAN).
  const b = c.getRandomValues(new Uint8Array(16));
  b[6] = (b[6]! & 0x0f) | 0x40;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

function isResult(v: unknown): v is Result<unknown> {
  if (!v || typeof v !== 'object') return false;
  const r = v as { ok?: unknown; error?: { code?: unknown } };
  return r.ok === true || (r.ok === false && typeof r.error?.code === 'string');
}

export const unavailable = (message = 'The game server did not respond. Check your connection.'): Result<never> =>
  ({ ok: false, error: { code: 'SERVICE_UNAVAILABLE', message, retryable: true } });

export class BingoClient {
  private socket: Socket | null = null;
  private status: ConnStatus = 'idle';
  private session: { roomCode: string; token: string } | null = null;
  private authed = false;
  private hydrating = false;
  private buffer: (() => void)[] = [];
  private failures = 0;
  private wasHealthy = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private syncTimer: ReturnType<typeof setInterval> | null = null;
  private syncInFlight = false;
  private waiters = new Set<() => void>();
  private ended = false;
  private readonly url: string;
  private readonly handlers: ClientHandlers;
  private readonly cleanupGlobal: () => void;
  private readonly socketOptions: Partial<ManagerOptions & SocketOptions>;

  /** socketOptions is for non-browser callers (e.g. Node smoke tests sending an Origin header). */
  constructor(url: string, handlers: ClientHandlers, socketOptions: Partial<ManagerOptions & SocketOptions> = {}) {
    this.socketOptions = socketOptions;
    this.url = url;
    this.handlers = handlers;
    const onOnline = () => this.reconnectNow();
    const onVisible = () => {
      if (globalThis.document?.visibilityState !== 'visible') return;
      if (this.authed) void this.requestSync(); else this.reconnectNow();
    };
    globalThis.addEventListener?.('online', onOnline);
    globalThis.document?.addEventListener('visibilitychange', onVisible);
    this.cleanupGlobal = () => {
      globalThis.removeEventListener?.('online', onOnline);
      globalThis.document?.removeEventListener('visibilitychange', onVisible);
    };
  }

  get connectionStatus(): ConnStatus { return this.status; }
  get isAuthenticated(): boolean { return this.authed; }

  /** Credentials to resume on every (re)connect. */
  setSession(roomCode: string, token: string): void { this.session = { roomCode, token }; }

  /** The current socket was bound by a successful ROOM_CREATE / PLAYER_JOIN. */
  adoptSession(roomCode: string, token: string): void {
    this.session = { roomCode, token };
    this.markLive();
  }

  connect(): void {
    if (this.ended) return;
    if (!this.socket) {
      const socket = io(this.url, {
        ...this.socketOptions,
        path: SOCKET_PATH, transports: ['websocket'], reconnection: false, autoConnect: false,
        forceNew: true, timeout: 10_000,
      });
      socket.on('connect', () => this.onConnect());
      socket.on('disconnect', () => this.onDrop());
      socket.on('connect_error', () => this.onDrop());
      socket.on('ROOM_SYNC', (s: RoomSnapshot) => this.gate(s?.room?.roomCode, () => this.handlers.snapshot?.(s)));
      socket.on('NUMBER_DRAWN', (e: NumberDrawn) => this.gate(e?.roomCode, () => this.handlers.numberDrawn?.(e)));
      socket.on('CLAIM_RECEIVED', (e: { roomCode: string; claim: BingoClaim }) =>
        this.gate(e?.roomCode, () => this.handlers.claim?.(e.claim, 'received')));
      socket.on('CLAIM_UPDATED', (e: { roomCode: string; claim: BingoClaim }) =>
        this.gate(e?.roomCode, () => this.handlers.claim?.(e.claim, 'updated')));
      socket.on('SESSION_EXPIRED', (e: { roomCode: string; reason: 'ROOM_EXPIRED' | 'TOKEN_REVOKED' }) => {
        if (this.session && e?.roomCode === this.session.roomCode) this.loseSession(e.reason);
      });
      this.socket = socket;
    }
    if (!this.socket.connected) {
      this.setStatus(this.wasHealthy || this.failures > 0 ? 'reconnecting' : 'connecting');
      this.socket.connect();
    }
  }

  close(): void {
    this.ended = true;
    this.clearTimers();
    this.cleanupGlobal();
    this.socket?.removeAllListeners();
    this.socket?.disconnect();
    this.socket = null;
    this.authed = false;
    this.setStatus('closed');
    for (const w of this.waiters) w();
  }

  async command<K extends CommandName>(
    name: K, input: CommandInput<K>, requestId: string = uuid(),
  ): Promise<Result<CommandResults[K]>> {
    const payload = { ...input, requestId, protocolVersion: 1 as const };
    const needsAuth = !UNAUTHENTICATED.has(name);
    for (let attempt = 0; attempt < 3; attempt++) {
      if (this.ended) return unavailable('This session was closed.');
      if (!(await this.waitReady(needsAuth, 15_000))) continue;
      const res = await this.emit(name, payload);
      if (res) return res as Result<CommandResults[K]>;
      // Ack timeout: retry the same requestId so the server can replay the original result.
    }
    return unavailable();
  }

  async requestSync(): Promise<void> {
    if (!this.authed || !this.session || this.syncInFlight) return;
    this.syncInFlight = true;
    try {
      const res = await this.command('ROOM_SYNC_REQUEST', { roomCode: this.session.roomCode });
      if (res.ok) this.handlers.snapshot?.(res.data);
      else if (SESSION_ENDING.has(res.error.code)) this.loseSession(res.error.code as SessionLostReason);
    } finally {
      this.syncInFlight = false;
    }
  }

  // ── internals ────────────────────────────────────────────────────────────

  private async emit(name: string, payload: unknown): Promise<Result<unknown> | null> {
    const socket = this.socket;
    if (!socket?.connected) return null;
    try {
      const res = await (socket as unknown as LooseSocket).timeout(ACK_TIMEOUT_MS).emitWithAck(name, payload);
      return isResult(res) ? res : { ok: false, error: { code: 'INVALID_PAYLOAD', message: 'Malformed server reply.', retryable: false } };
    } catch {
      return null;
    }
  }

  private ready(needsAuth: boolean): boolean {
    return !!this.socket?.connected && !this.hydrating && (!needsAuth || this.authed);
  }

  private waitReady(needsAuth: boolean, timeoutMs: number): Promise<boolean> {
    if (this.ready(needsAuth)) return Promise.resolve(true);
    this.connect();
    return new Promise((resolve) => {
      const check = () => {
        if (this.ended) return finish(false);
        if (this.ready(needsAuth)) finish(true);
      };
      const timer = setTimeout(() => finish(false), timeoutMs);
      const finish = (v: boolean) => { clearTimeout(timer); this.waiters.delete(check); resolve(v); };
      this.waiters.add(check);
    });
  }

  private notify(): void { for (const w of [...this.waiters]) w(); }

  private setStatus(s: ConnStatus): void {
    if (this.status === s) return;
    this.status = s;
    this.handlers.status?.(s);
  }

  private gate(roomCode: string | undefined, fn: () => void): void {
    if (!this.session || roomCode !== this.session.roomCode) return;
    if (this.hydrating) this.buffer.push(fn);
    else if (this.authed) fn();
  }

  private onConnect(): void {
    if (this.session) void this.hydrate();
    else { this.setStatus('live'); this.notify(); }
  }

  private async hydrate(): Promise<void> {
    const session = this.session!;
    this.hydrating = true;
    this.buffer = [];
    this.setStatus('hydrating');
    const res = await this.emit('SESSION_RESUME', { ...session, requestId: uuid(), protocolVersion: 1 });
    if (this.ended || this.session !== session) return;
    if (!res) { this.hydrating = false; this.socket?.disconnect(); this.onDrop(); return; }
    if (!res.ok) {
      this.hydrating = false;
      if (SESSION_ENDING.has(res.error.code)) { this.loseSession(res.error.code as SessionLostReason); return; }
      // Any other non-retryable failure (e.g. a corrupted stored token rejected as
      // INVALID_PAYLOAD) can never succeed by reconnecting; drop the credentials.
      if (!res.error.retryable) { this.loseSession('UNAUTHORIZED'); return; }
      this.socket?.disconnect();
      this.onDrop();
      return;
    }
    this.handlers.snapshot?.(res.data as RoomSnapshot);
    this.hydrating = false;
    const pending = this.buffer;
    this.buffer = [];
    this.markLive();
    for (const fn of pending) fn();
  }

  private markLive(): void {
    this.authed = true;
    this.failures = 0;
    this.wasHealthy = true;
    this.setStatus('live');
    if (!this.syncTimer) this.syncTimer = setInterval(() => void this.requestSync(), SYNC_INTERVAL_MS);
    this.notify();
  }

  private onDrop(): void {
    this.authed = false;
    this.hydrating = false;
    this.buffer = [];
    if (this.syncTimer) { clearInterval(this.syncTimer); this.syncTimer = null; }
    if (this.ended || this.reconnectTimer) return;
    this.setStatus('reconnecting');
    const delay = reconnectDelayMs(this.failures, this.wasHealthy);
    this.failures++;
    this.reconnectTimer = setTimeout(() => { this.reconnectTimer = null; this.connect(); }, delay);
  }

  private reconnectNow(): void {
    if (this.ended || this.socket?.connected) return;
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
    this.connect();
  }

  private loseSession(reason: SessionLostReason): void {
    this.ended = true;
    this.clearTimers();
    this.authed = false;
    this.socket?.removeAllListeners();
    this.socket?.disconnect();
    this.setStatus('closed');
    this.notify();
    this.handlers.sessionLost?.(reason);
  }

  private clearTimers(): void {
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
    if (this.syncTimer) { clearInterval(this.syncTimer); this.syncTimer = null; }
  }
}
