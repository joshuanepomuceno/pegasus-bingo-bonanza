import type { CommandPayloads, RoomConfig, RoomSnapshot } from '../../shared/types.ts';
import { RedisStore } from './store.ts';
import { authorize, join, mutate, snapshot, type Principal, type StoredRoom } from './domain.ts';
import { hash, roomCode, seal, token, unseal } from './crypto.ts';
import { canonical, validate, type Command } from './validation.ts';
import { DomainError, requireThat } from './errors.ts';
interface Saved { principal: Principal; data: unknown; credential?: string }
export interface Session { principal?: Principal; socketId: string; ip: string; seedSnapshot?: (snapshot: RoomSnapshot) => void; bind: (principal: Principal) => Promise<void> }
export class GameService {
  readonly store: RedisStore;
  readonly origin: string;
  constructor(store: RedisStore, origin: string) { this.store = store; this.origin = origin; }
  async hydrateSession(session: Session) {
    const fresh = await this.hydrate(session.principal!);
    session.seedSnapshot?.(fresh);
    return fresh;
  }
  async hydrate(principal: Principal) { return snapshot(await this.store.presence((await this.store.read(principal.roomCode)).state), principal); }
  async bind(session: Session, principal: Principal) {
    requireThat(!session.principal || (session.principal.roomCode === principal.roomCode && session.principal.id === principal.id && session.principal.role === principal.role), 'UNAUTHORIZED');
    await session.bind(principal); session.principal = principal;
    const {state} = await this.store.read(principal.roomCode); await this.store.lease(principal, session.socketId, state.room.expiresAt);
  }
  async execute<K extends Command>(command: K, raw: unknown, session: Session): Promise<unknown> {
    const p = validate(command, raw);
    const admission = command === 'ROOM_CREATE' || command === 'PLAYER_JOIN';
    if (command === 'SESSION_RESUME') {
      const request = p as CommandPayloads['SESSION_RESUME'];
      // Bad tokens have their own admission bucket; valid resumes never consume join capacity.
      const {state} = await this.store.read(request.roomCode); const principal = state.tokens[hash(request.token)];
      if (!principal) { await this.store.limit('invalid-resume:' + session.ip, 150, 60000); throw new DomainError('UNAUTHORIZED'); }
      await this.store.limit('resume:' + principal.roomCode + ':' + principal.id, 30, 60000);
      await this.bind(session, principal); const fresh = await this.hydrateSession(session);
      await this.store.publish(principal.roomCode).catch(() => {}); return fresh;
    }
    if (!admission) {
      requireThat(session.principal && 'roomCode' in p && p.roomCode === session.principal.roomCode, 'UNAUTHORIZED');
      await this.store.limit('session:' + session.principal.roomCode + ':' + session.principal.id, 20, 1000);
      if (command === 'ROOM_SYNC_REQUEST') return this.hydrateSession(session);
    }
    const scope = admission ? command : `${session.principal!.roomCode}:${session.principal!.id}:${command}`;
    const replayKey = hash(scope + ':' + p.requestId); const fingerprint = hash(canonical(p));
    let limited = false;
    for (let attempt = 0; attempt < 100; attempt++) {
      const replay = await this.store.replay(replayKey);
      if (replay) {
        requireThat(replay.fingerprint === fingerprint, 'CONFLICT');
        const saved = unseal<Saved>(replay.encrypted, p.requestId);
        await this.store.read(saved.principal.roomCode);
        if (admission) {
          await this.bind(session, saved.principal);
          const fresh = await this.hydrateSession(session);
          await this.store.publish(saved.principal.roomCode).catch(() => {});
          return command === 'ROOM_CREATE' ? {gmToken:saved.credential, joinUrl:`${this.origin}/join/${saved.principal.roomCode}`, snapshot:fresh} : {playerToken:saved.credential, snapshot:fresh};
        }
        return saved.data;
      }
      if (admission) {
        requireThat(!session.principal, 'UNAUTHORIZED');
        if (!limited) { await this.store.limit(command + ':' + session.ip, command === 'ROOM_CREATE' ? 5 : 150, 60000); limited = true; }
      }
      let original = ''; let state: StoredRoom; let principal: Principal; let data: unknown; let credential: string | undefined; let changed = true;
      try {
      if (command === 'ROOM_CREATE') {
        const code = roomCode(); credential = token(); principal = {roomCode:code, role:'GM', id:'gm'};
        state = {room:{protocolVersion:1, roomCode:code, revision:1, status:'LOBBY', config:(p as {config:RoomConfig}).config, drawnNumbers:[], currentNumber:null, players:{}, expiresAt:Date.now()+86400000}, cards:{}, claims:[], tokens:{[hash(credential)]:principal}};
        data = null;
      } else {
        const read = await this.store.read((p as {roomCode:string}).roomCode); original = read.raw; state = read.state;
        if (command === 'PLAYER_JOIN') { credential = token(); principal = join(state, (p as CommandPayloads['PLAYER_JOIN']).playerName, credential); data = null; }
        else { principal = session.principal!; authorize(state, principal); ({data, changed} = mutate(state, principal, command, p)); }
      }
      } catch (error) {
        // Another instance can commit between replay lookup and state read.
        if (await this.store.replay(replayKey)) continue;
        throw error;
      }
      const saved: Saved = {principal, data, ...(credential ? {credential} : {})};
      const committed = await this.store.commit(original, state, replayKey, {fingerprint, encrypted:seal(saved, p.requestId), roomCode:state.room.roomCode});
      if (committed !== 1) continue;
      // A failed notification must not turn an already committed command into an error.

      if (admission) {
        await this.bind(session, principal); const fresh = await this.hydrateSession(session);
        await this.store.publish(state.room.roomCode).catch(() => {});
        return command === 'ROOM_CREATE' ? {gmToken:credential, joinUrl:`${this.origin}/join/${principal.roomCode}`, snapshot:fresh} : {playerToken:credential, snapshot:fresh};
      }
      if (changed) await this.store.publish(state.room.roomCode).catch(() => {});
      return data;
    }
    throw new DomainError('SERVICE_UNAVAILABLE', 'Room busy. Retry the same request.', true);
  }
}
