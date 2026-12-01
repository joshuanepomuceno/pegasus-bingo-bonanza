/**
 * Role-separated browser persistence (QA-P1-08). Keys never collide between a
 * host tab and a player tab of the same room. Storage may be unavailable
 * (private mode, blocked site data); every access is guarded.
 */
export interface PlayerCredentials { readonly token: string; readonly playerId: string }

export const keys = {
  gmToken: (room: string) => `bingo:gm-token:${room}`,
  joinUrl: (room: string) => `bingo:join-url:${room}`,
  playerToken: (room: string) => `bingo:player-token:${room}`,
  daubs: (room: string, playerId: string, cardId: string) => `bingo:daubs:${room}:${playerId}:${cardId}`,
  lastName: () => 'bingo:last-player-name',
} as const;

function store(): Storage | null {
  try { return globalThis.localStorage ?? null; } catch { return null; }
}

function read(key: string): string | null {
  try { return store()?.getItem(key) ?? null; } catch { return null; }
}
function write(key: string, value: string): void {
  try { store()?.setItem(key, value); } catch { /* storage full or blocked */ }
}
function remove(key: string): void {
  try { store()?.removeItem(key); } catch { /* ignore */ }
}

export const storage = {
  getGmToken: (room: string) => read(keys.gmToken(room)),
  setGmToken: (room: string, token: string) => write(keys.gmToken(room), token),
  clearGm(room: string) { remove(keys.gmToken(room)); remove(keys.joinUrl(room)); },
  getJoinUrl: (room: string) => read(keys.joinUrl(room)),
  setJoinUrl: (room: string, url: string) => write(keys.joinUrl(room), url),

  getPlayer(room: string): PlayerCredentials | null {
    const raw = read(keys.playerToken(room));
    if (!raw) return null;
    try {
      const v = JSON.parse(raw) as unknown;
      if (v && typeof v === 'object' && typeof (v as PlayerCredentials).token === 'string'
        && typeof (v as PlayerCredentials).playerId === 'string') return v as PlayerCredentials;
    } catch { /* corrupt */ }
    return null;
  },
  setPlayer: (room: string, creds: PlayerCredentials) => write(keys.playerToken(room), JSON.stringify(creds)),
  clearPlayer(room: string) {
    const creds = storage.getPlayer(room);
    remove(keys.playerToken(room));
    if (!creds) return;
    const prefix = `bingo:daubs:${room}:${creds.playerId}:`;
    try {
      const s = store();
      if (!s) return;
      for (let i = s.length - 1; i >= 0; i--) {
        const k = s.key(i);
        if (k?.startsWith(prefix)) s.removeItem(k);
      }
    } catch { /* ignore */ }
  },

  getDaubs(room: string, playerId: string, cardId: string): Set<number> {
    const raw = read(keys.daubs(room, playerId, cardId));
    if (!raw) return new Set();
    try {
      const v = JSON.parse(raw) as unknown;
      return new Set(Array.isArray(v) ? v.filter((n): n is number => Number.isInteger(n) && n >= 1 && n <= 75) : []);
    } catch { return new Set(); }
  },
  setDaubs: (room: string, playerId: string, cardId: string, daubs: ReadonlySet<number>) =>
    write(keys.daubs(room, playerId, cardId), JSON.stringify([...daubs])),

  getLastName: () => read(keys.lastName()) ?? '',
  setLastName: (name: string) => write(keys.lastName(), name),
};
