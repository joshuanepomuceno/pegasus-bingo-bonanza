import { PRESET_PATTERNS } from '../../shared/patterns.ts';
import type { CommandPayloads, RoomConfig, PatternDefinition } from '../../shared/types.ts';
import { requireThat } from './errors.ts';
export const COMMANDS = ['ROOM_CREATE','PLAYER_JOIN','SESSION_RESUME','ROOM_SYNC_REQUEST','ROOM_CONFIGURE','GAME_START','GAME_PAUSE','GAME_RESUME','GAME_END','NUMBER_DRAW','BINGO_CLAIM','CLAIM_REVIEW'] as const;
export type Command = keyof CommandPayloads;
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') return '{' + Object.entries(value).sort(([a],[b]) => a.localeCompare(b)).map(([k,v]) => JSON.stringify(k) + ':' + canonical(v)).join(',') + '}';
  return JSON.stringify(value);
}
function object(value: unknown): asserts value is Record<string, unknown> {
  requireThat(value !== null && typeof value === 'object' && !Array.isArray(value));
  requireThat(Object.keys(value).every(k => !['__proto__','constructor','prototype'].includes(k)));
}
function label(value: unknown, min: number, max: number): asserts value is string {
  requireThat(typeof value === 'string' && !/[\u0000-\u001f\u007f-\u009f]/u.test(value) && [...value.trim()].length >= min && [...value].length <= max);
}
export function config(raw: unknown): RoomConfig {
  object(raw);
  requireThat(raw.variant === '75-BALL' && Number.isInteger(raw.cardsPerPlayer) && Number(raw.cardsPerPlayer) >= 1 && Number(raw.cardsPerPlayer) <= 6);
  requireThat(typeof raw.allowLateJoin === 'boolean' && ['AUTO','MANUAL'].includes(String(raw.daubMode)));
  requireThat(Array.isArray(raw.selectedPatterns) && raw.selectedPatterns.length >= 1 && raw.selectedPatterns.length <= 32);
  const selectedPatterns = raw.selectedPatterns.map((p): PatternDefinition => {
    object(p); label(p.id, 1, 64); label(p.name, 1, 80); label(p.description, 0, 240);
    requireThat(Array.isArray(p.matrix) && p.matrix.length === 5 && p.matrix.every(r => Array.isArray(r) && r.length === 5 && r.every(c => typeof c === 'boolean')));
    requireThat(p.matrix.some((r, i) => r.some((c: boolean, j: number) => c && (i !== 2 || j !== 2))));
    const preset = PRESET_PATTERNS.find(x => x.id === p.id);
    if (preset) { requireThat(canonical(p.matrix) === canonical(preset.matrix)); return preset; }
    requireThat(/^custom-[a-zA-Z0-9_-]{1,57}$/.test(p.id));
    return { id: p.id, name: p.name.trim(), description: p.description, matrix: p.matrix as unknown as PatternDefinition['matrix'] };
  });
  requireThat(new Set(selectedPatterns.map(p => p.id)).size === selectedPatterns.length);
  return { variant: '75-BALL', cardsPerPlayer: Number(raw.cardsPerPlayer), allowLateJoin: raw.allowLateJoin, daubMode: 'MANUAL', selectedPatterns }; // Players always mark their own cards; a legacy AUTO request is stored as MANUAL.
}
export function validate<K extends Command>(command: K, raw: unknown): CommandPayloads[K] {
  requireThat(Buffer.byteLength(JSON.stringify(raw) ?? '') <= 16384);
  object(raw);
  requireThat(raw.protocolVersion === 1, 'PROTOCOL_MISMATCH');
  requireThat(typeof raw.requestId === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(raw.requestId));
  const p = { ...raw };
  if (command !== 'ROOM_CREATE') {
    requireThat(typeof p.roomCode === 'string'); p.roomCode = p.roomCode.trim().toUpperCase();
    requireThat(/^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{8}$/.test(p.roomCode as string));
  }
  if (command === 'ROOM_CREATE' || command === 'ROOM_CONFIGURE') p.config = config(p.config);
  if (command === 'PLAYER_JOIN') { requireThat(typeof p.playerName === 'string'); p.playerName = p.playerName.trim(); label(p.playerName, 1, 32); }
  if (command === 'SESSION_RESUME') requireThat(typeof p.token === 'string' && /^[A-Za-z0-9_-]{43}$/.test(p.token), 'UNAUTHORIZED');
  if (['ROOM_CONFIGURE','GAME_START','GAME_PAUSE','GAME_RESUME','GAME_END','NUMBER_DRAW','CLAIM_REVIEW'].includes(command)) requireThat(Number.isSafeInteger(p.expectedRevision) && Number(p.expectedRevision) >= 1);
  if (command === 'BINGO_CLAIM') {
    label(p.cardId, 1, 80); label(p.patternId, 1, 64);
    requireThat(Array.isArray(p.daubedNumbers) && p.daubedNumbers.length <= 24 && p.daubedNumbers.every(n => Number.isInteger(n) && n >= 1 && n <= 75) && new Set(p.daubedNumbers).size === p.daubedNumbers.length);
  }
  if (command === 'CLAIM_REVIEW') { label(p.claimId, 1, 80); requireThat(p.decision === 'ACCEPTED' || p.decision === 'REJECTED'); }
  return p as unknown as CommandPayloads[K];
}
