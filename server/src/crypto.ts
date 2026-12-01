import { randomInt, randomUUID, createHash, randomBytes, hkdfSync, createCipheriv, createDecipheriv } from 'node:crypto';
import type { BingoCard, Grid } from '../../shared/types.ts';
export const hash = (value: string) => createHash('sha256').update(value).digest('hex');
export const token = () => randomBytes(32).toString('base64url');
export function roomCode(): string { const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; return Array.from({length:8}, () => alphabet[randomInt(alphabet.length)]).join(''); }
export function card(ownerId: string): BingoCard {
  const columns = Array.from({length:5}, (_, c) => {
    const values = Array.from({length:15}, (_, n) => c * 15 + n + 1);
    for (let i = 14; i > 0; i--) { const j = randomInt(i + 1); [values[i], values[j]] = [values[j]!, values[i]!]; }
    return values;
  });
  return { cardId: randomUUID(), ownerId, grid: Array.from({length:5}, (_, r) => Array.from({length:5}, (_, c) => r === 2 && c === 2 ? null : columns[c]![r]!)) as unknown as Grid<number | null> };
}
function key(secret: string) { return Buffer.from(hkdfSync('sha256', secret, 'bingo-v1', 'credential-replay', 32)); }
export function seal(value: unknown, secret: string): string {
  const iv = randomBytes(12); const cipher = createCipheriv('aes-256-gcm', key(secret), iv);
  const body = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64url');
}
export function unseal<T>(value: string, secret: string): T {
  const bytes = Buffer.from(value, 'base64url'); const cipher = createDecipheriv('aes-256-gcm', key(secret), bytes.subarray(0,12));
  cipher.setAuthTag(bytes.subarray(12,28)); return JSON.parse(Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString());
}

