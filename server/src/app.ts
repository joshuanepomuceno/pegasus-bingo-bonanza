import 'dotenv/config';
import { isIP } from 'node:net';
import type { IncomingHttpHeaders } from 'node:http';
import { createServer } from 'node:http';
import { Server } from 'socket.io';
import { RedisStore } from './store.ts';
import { GameService, type Session } from './service.ts';
import { DomainError } from './errors.ts';
import { COMMANDS } from './validation.ts';
import { snapshot, type StoredRoom, type Principal } from './domain.ts';
import type { RoomSnapshot } from '../../shared/types.ts';
export function clientIp(address: string, headers: IncomingHttpHeaders, vercel = process.env.VERCEL === '1') {
  if (vercel) for (const name of ['x-vercel-forwarded-for', 'x-real-ip']) {
    const value = headers[name]; const ip = (Array.isArray(value) ? value[0] : value)?.split(',')[0]?.trim();
    if (ip && isIP(ip)) return ip;
  }
  return address;
}
export function settings(env = process.env) {
  const origin = env.APP_ORIGIN ?? 'http://localhost:5173';
  const origins = new Set([new URL(origin).origin]);
  if (env.NODE_ENV !== 'production' && !env.VERCEL && !env.APP_ORIGIN)
    for (const host of ['localhost', '127.0.0.1']) for (const port of [5173, 4173]) origins.add('http://' + host + ':' + port);
  if (env.VERCEL_ENV === 'preview') for (const host of [env.VERCEL_URL, env.VERCEL_BRANCH_URL]) if (host) origins.add(new URL('https://' + host).origin);
  const joinOrigin = env.VERCEL_ENV === 'preview' && env.VERCEL_URL ? 'https://' + env.VERCEL_URL : origin;
  if (!env.REDIS_URL) throw new Error('REDIS_URL is required; no in-memory fallback.');
  if (env.NODE_ENV === 'production' && (!env.REDIS_URL.startsWith('rediss://') || !joinOrigin.startsWith('https://'))) throw new Error('Production requires TLS Redis and HTTPS APP_ORIGIN.');
  if ((env.VERCEL || env.NODE_ENV === 'production') && !env.ROOM_NAMESPACE) throw new Error('Set an isolated ROOM_NAMESPACE for this deployment.');
  return {url:env.REDIS_URL, namespace:env.ROOM_NAMESPACE ?? 'bingo-local-v1', origins, origin:new URL(joinOrigin).origin};
}
export function createApp(options = settings()) {
  const http = createServer((_req,res) => {res.writeHead(404); res.end();});
  const io = new Server(http, {path:'/api/socket-io/socket.io', transports:['websocket'], maxHttpBufferSize:16384, allowRequest:(req, done) => done(null, typeof req.headers.origin === 'string' && options.origins.has(req.headers.origin))});
  const normalize = (req: {url?: string}) => { if (req.url?.startsWith('/socket.io/')) req.url = '/api/socket-io' + req.url; };
  http.prependListener('request', normalize); http.prependListener('upgrade', normalize);
  const store = new RedisStore(options.url, options.namespace); const service = new GameService(store, options.origin);
  const sessions = new Map<string, Session>(); const last = new Map<string, RoomSnapshot>();
  async function sync(socketId: string, hydrated?: StoredRoom) {
    const socket = io.sockets.sockets.get(socketId); const session = sessions.get(socketId); if (!socket || !session?.principal) return;
    try {
      const fresh = hydrated ? snapshot(hydrated, session.principal) : await service.hydrate(session.principal); const prior = last.get(socketId);
      // Snapshot is authoritative; hints are derived per local principal without publishing private data.
      if (!prior || fresh.room.revision >= prior.room.revision) {
        if (fresh.room.currentNumber !== null && prior && fresh.room.drawnNumbers.length > prior.room.drawnNumbers.length) socket.emit('NUMBER_DRAWN', {roomCode:fresh.room.roomCode, revision:fresh.room.revision, number:fresh.room.currentNumber, history:fresh.room.drawnNumbers});
        for (const claim of fresh.claims) {
          const old = prior?.claims.find(c => c.claimId === claim.claimId);
          if (!old && fresh.role === 'GM') socket.emit('CLAIM_RECEIVED', {roomCode:fresh.room.roomCode, revision:fresh.room.revision, claim});
          if (claim.decision !== 'PENDING' && (!old || old.decision !== claim.decision)) socket.emit('CLAIM_UPDATED', {roomCode:fresh.room.roomCode, revision:fresh.room.revision, claim});
        }
        last.set(socketId, fresh); socket.emit('ROOM_SYNC', fresh);
      }
    } catch (e) {
      if (e instanceof DomainError && ['ROOM_NOT_FOUND','ROOM_EXPIRED'].includes(e.code)) { socket.emit('SESSION_EXPIRED', {roomCode:session.principal.roomCode, reason:'ROOM_EXPIRED'}); socket.disconnect(true); }
    }
  }
  // Coalesce room notifications; only the owning instance hydrates its local sockets.
  const pending = new Set<string>(); const dirty = new Set<string>();
  async function refresh(code: string) {
    dirty.add(code); if (pending.has(code)) return; pending.add(code);
    try {
      while (dirty.delete(code)) {
        const local = [...sessions].filter(([,s]) => s.principal?.roomCode === code);
        if (!local.length) continue;
        const hydrated = await store.presence((await store.read(code)).state);
        await Promise.all(local.map(([id]) => sync(id, hydrated)));
      }
    } catch { /* Periodic hydration recovers missed notifications. */ }
    finally { pending.delete(code); }
  }
  const ready = store.connect(code => { void refresh(code); });
  // Redis reconnects in the background; never await startup at module scope.
  void ready.catch(() => {});
  io.on('connection', socket => {
    const session: Session = {socketId:socket.id, ip:clientIp(socket.handshake.address, socket.handshake.headers), seedSnapshot:fresh => {
      const prior = last.get(socket.id);
      if (!prior || fresh.room.revision >= prior.room.revision) last.set(socket.id, fresh);
    }, bind:async (p:Principal) => {
      await socket.join(`room:${p.roomCode}`); await socket.join(`room:${p.roomCode}:${p.role === 'GM' ? 'gm' : 'player:' + p.id}`);
    }};
    sessions.set(socket.id, session);
    let queue = Promise.resolve(); let queued = 0;
    for (const command of COMMANDS) socket.on(command, (payload: unknown, ack: unknown) => {
      if (typeof ack !== 'function') return;
      if (++queued > 40) { queued--; ack({ok:false, error:{code:'RATE_LIMITED', message:'Too many pending commands.', retryable:true}}); return; }
      queue = queue.then(async () => {
        try {
          if (!store.client.isReady || !store.subscriber.isReady) {
            let timer: ReturnType<typeof setTimeout> | undefined;
            try { await Promise.race([ready, new Promise<void>(resolve => { timer = setTimeout(resolve, 3000); })]); }
            finally { if (timer) clearTimeout(timer); }
          }
          if (!store.client.isReady || !store.subscriber.isReady) throw new DomainError('SERVICE_UNAVAILABLE', 'Service temporarily unavailable.', true); const data = await service.execute(command,payload,session); ack({ok:true,data}); }
        catch (e) { const error = e instanceof DomainError ? e : new DomainError('SERVICE_UNAVAILABLE','Service temporarily unavailable.',true); ack({ok:false,error:{code:error.code,message:error.message,retryable:error.retryable}}); }
        finally { queued--; }
      });
    });
    socket.on('disconnect', () => { sessions.delete(socket.id); last.delete(socket.id); if (session.principal) void store.disconnect(session.principal,socket.id).then(() => store.publish(session.principal!.roomCode)).catch(() => {}); });
  });
  let heartbeatRunning = false;
  const heartbeat = setInterval(async () => {
    if (heartbeatRunning) return;
    heartbeatRunning = true;
    try {
      const codes = new Set([...sessions.values()].flatMap(s => s.principal ? [s.principal.roomCode] : []));
      await Promise.all([...codes].map(async code => {
        const local = [...sessions].filter(([,s]) => s.principal?.roomCode === code);
        try {
          const {state} = await store.read(code);
          await Promise.all(local.map(([id,s]) => store.lease(s.principal!,id,state.room.expiresAt)));
          const hydrated = await store.presence(state);
          await Promise.all(local.map(([id]) => sync(id,hydrated)));
        } catch { await Promise.all(local.map(([id]) => sync(id))); }
      }));
    } finally { heartbeatRunning = false; }
  },15000); heartbeat.unref();
  return {http, io, store, service, ready, close:async () => {clearInterval(heartbeat); await new Promise<void>(resolve => io.close(() => resolve())); await store.close();}};
}
