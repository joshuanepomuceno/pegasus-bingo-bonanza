import { createClient } from 'redis';
import { DomainError } from './errors.ts';
import type { StoredRoom, Principal } from './domain.ts';
import { hash } from './crypto.ts';
// All keys share a Redis Cluster hash tag. CAS compares the complete stored version,
// so claims serialize even though they deliberately leave public revision unchanged.
const COMMIT = `
if redis.call('EXISTS', KEYS[2]) == 1 then return 2 end
local current = redis.call('GET', KEYS[1]) or ''
if current ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[1], ARGV[2], 'PXAT', ARGV[4])
redis.call('SET', KEYS[2], ARGV[3], 'PXAT', ARGV[4])
return 1`;
const LIMIT = `local n = redis.call('INCR',KEYS[1]); if n == 1 then redis.call('PEXPIRE',KEYS[1],ARGV[1]) end; return n`;
const LEASE = `redis.call('ZREMRANGEBYSCORE',KEYS[1],'-inf',ARGV[1]); redis.call('ZADD',KEYS[1],ARGV[2],ARGV[3]); redis.call('PEXPIREAT',KEYS[1],ARGV[4]); return 1`;
export interface Replay { fingerprint: string; encrypted: string; roomCode: string }
export class RedisStore {
  readonly client;
  readonly subscriber;
  readonly prefix: string;
  readonly channel: string;
  constructor(url: string, namespace: string) {
    if (!/^[a-zA-Z0-9_-]+$/.test(namespace)) throw new Error('Invalid ROOM_NAMESPACE');
    this.prefix = `{${namespace}}:`; this.channel = this.prefix + 'updated';
    this.client = createClient({url, disableOfflineQueue:true, socket:{connectTimeout:5000, reconnectStrategy: retries => Math.min(250 * retries, 3000)}});
    this.subscriber = this.client.duplicate();
    // Do not log connection strings, commands, or bearer credentials.
    this.client.on('error', () => {}); this.subscriber.on('error', () => {});
  }
  async connect(onUpdate: (code: string) => void) { await this.client.connect(); await this.subscriber.connect(); await this.subscriber.subscribe(this.channel, onUpdate); }
  async close() { await Promise.all([this.client.isOpen ? this.client.close() : undefined, this.subscriber.isOpen ? this.subscriber.close() : undefined]); }
  roomKey(code: string) { return this.prefix + 'room:' + code; }
  async read(code: string): Promise<{raw:string; state:StoredRoom}> {
    const raw = await this.client.get(this.roomKey(code)); if (!raw) throw new DomainError('ROOM_NOT_FOUND');
    const state: StoredRoom = JSON.parse(raw); if (state.room.expiresAt <= Date.now()) throw new DomainError('ROOM_EXPIRED'); return {raw, state};
  }
  async replay(key: string): Promise<Replay | null> { const value = await this.client.get(this.prefix + 'replay:' + key); return value ? JSON.parse(value) : null; }
  async commit(raw: string, state: StoredRoom, replayKey: string, replay: Replay): Promise<number> {
    return Number(await this.client.eval(COMMIT, {keys:[this.roomKey(state.room.roomCode), this.prefix + 'replay:' + replayKey], arguments:[raw, JSON.stringify(state), JSON.stringify(replay), String(state.room.expiresAt)]}));
  }
  async publish(code: string) { await this.client.publish(this.channel, code); }
  async limit(scope: string, max: number, milliseconds: number) {
    const n = Number(await this.client.eval(LIMIT, {keys:[this.prefix + 'limit:' + hash(scope)], arguments:[String(milliseconds)]}));
    if (n > max) throw new DomainError('RATE_LIMITED', 'Please retry shortly.', true);
  }
  leaseKey(p: Principal) { return this.prefix + 'presence:' + p.roomCode; }
  async lease(p: Principal, socketId: string, expiresAt: number) {
    await this.client.eval(LEASE, {keys:[this.leaseKey(p)], arguments:[String(Date.now()), String(Date.now() + 60000), `${p.role}:${p.id}:${socketId}`, String(expiresAt)]});
  }
  async disconnect(p: Principal, socketId: string) { await this.client.zRem(this.leaseKey(p), `${p.role}:${p.id}:${socketId}`); }
  async presence(state: StoredRoom): Promise<StoredRoom> {
    const members = await this.client.zRangeByScore(this.prefix + 'presence:' + state.room.roomCode, Date.now() + 1, '+inf');
    const online = new Set(members.filter(m => m.startsWith('PLAYER:')).map(m => m.split(':')[1]));
    const entries = Object.entries(state.room.players).map(([id, player]) => [id, {...player, connected:online.has(id)}]);
    return {...state, room:{...state.room, players:Object.fromEntries(entries)}};
  }
}
