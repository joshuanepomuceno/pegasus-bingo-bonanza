/** Client-side input normalization mirroring API_CONTRACT.md. The server re-validates. */
export const ROOM_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const ROOM_CODE_SET = new Set(ROOM_CODE_ALPHABET);

export type Check<T> = { ok: true; value: T } | { ok: false; message: string };

export function hasControlCharacters(value: string): boolean {
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

export const codePointLength = (value: string): number => [...value].length;

export function normalizeRoomCode(raw: string): Check<string> {
  const value = raw.trim().toUpperCase();
  if (value.length !== 8) return { ok: false, message: 'Room codes are 8 characters.' };
  for (const ch of value) {
    if (!ROOM_CODE_SET.has(ch)) {
      return { ok: false, message: `“${ch}” is not used in room codes (no 0, 1, I or O).` };
    }
  }
  return { ok: true, value };
}

export function normalizePlayerName(raw: string): Check<string> {
  const value = raw.trim();
  if (hasControlCharacters(value)) return { ok: false, message: 'Name contains unsupported characters.' };
  const len = codePointLength(value);
  if (len < 1) return { ok: false, message: 'Enter a name.' };
  if (len > 32) return { ok: false, message: 'Names can be at most 32 characters.' };
  return { ok: true, value };
}

export function normalizePatternName(raw: string): Check<string> {
  const value = raw.trim();
  if (hasControlCharacters(value)) return { ok: false, message: 'Name contains unsupported characters.' };
  const len = codePointLength(value);
  if (len < 1) return { ok: false, message: 'Give the pattern a name.' };
  if (len > 80) return { ok: false, message: 'Pattern names can be at most 80 characters.' };
  return { ok: true, value };
}

/** Builds a `custom-` id (<=64 chars, [a-zA-Z0-9_-]) unique among `taken`. */
export function customPatternId(name: string, taken: ReadonlySet<string>): string {
  const slug = name.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '').slice(0, 40) || 'pattern';
  let id = `custom-${slug}`;
  for (let n = 2; taken.has(id); n++) id = `custom-${slug}-${n}`;
  return id;
}

/** Accept only http(s) URLs for display/QR; anything else falls back to our own origin. */
export function safeJoinUrl(candidate: string | null | undefined, origin: string, roomCode: string): string {
  const fallback = `${origin}/join/${roomCode}`;
  if (!candidate) return fallback;
  try {
    const url = new URL(candidate);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.toString() : fallback;
  } catch {
    return fallback;
  }
}
