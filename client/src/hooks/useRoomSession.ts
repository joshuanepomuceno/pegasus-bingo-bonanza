import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import type {
  BingoClaim, CommandPayloads, ErrorCode, Result, RoomConfig, RoomSnapshot, RoomState,
} from '../../../shared/types.ts';
import type { Toast } from '../components/bits.tsx';
import { createClaimQueue, type ClaimQueue } from '../lib/claimQueue.ts';
import { BingoClient, type ConnStatus, type SessionLostReason } from '../lib/connection.ts';
import {
  claimedPairsFrom, findClaimCandidates, lockedClaimNumbers, type ClaimCandidate,
} from '../lib/patternEngine.ts';
import {
  applyClaim, applyNumberDrawn, applyRoomState, applySnapshot, type Role,
} from '../lib/snapshotReducer.ts';
import { storage } from '../lib/storage.ts';

export function socketUrl(): string {
  return import.meta.env.VITE_SOCKET_URL || window.location.origin;
}

export const FRIENDLY_ERRORS: Partial<Record<ErrorCode, string>> = {
  ROOM_NOT_FOUND: 'We couldn’t find that room. It may have expired.',
  ROOM_EXPIRED: 'This room has expired.',
  ROOM_FULL: 'This room is full (100 players).',
  LATE_JOIN_DISABLED: 'The game has already started and the host isn’t allowing late joins.',
  INVALID_STATE: 'That isn’t possible right now.',
  RATE_LIMITED: 'Too many requests — wait a moment and try again.',
  SERVICE_UNAVAILABLE: 'The game server is unavailable. Try again shortly.',
  PROTOCOL_MISMATCH: 'This page is out of date. Refresh to update.',
  NUMBERS_EXHAUSTED: 'All 75 numbers have been drawn.',
};
export const errorText = (e: { code: ErrorCode; message: string }) => FRIENDLY_ERRORS[e.code] ?? e.message;

interface State {
  snapshot: RoomSnapshot | null;
  status: ConnStatus;
  lost: SessionLostReason | null;
  needsJoin: boolean;
  syncNonce: number;
  toasts: Toast[];
}

type Action =
  | { type: 'snapshot'; s: RoomSnapshot; role: Role }
  | { type: 'room'; room: RoomState }
  | { type: 'drawn'; e: Parameters<typeof applyNumberDrawn>[1] }
  | { type: 'claim'; claim: BingoClaim }
  | { type: 'status'; status: ConnStatus }
  | { type: 'lost'; reason: SessionLostReason }
  | { type: 'needsJoin' }
  | { type: 'rejoin' }
  | { type: 'toast'; toast: Toast }
  | { type: 'dismiss'; id: number };

function reducer(state: State, a: Action): State {
  switch (a.type) {
    case 'snapshot':
      if (a.s.role !== a.role) return state; // route-role guard (QA-P1-08)
      return { ...state, snapshot: applySnapshot(state.snapshot, a.s), needsJoin: false };
    case 'room':
      return { ...state, snapshot: applyRoomState(state.snapshot, a.room) };
    case 'drawn': {
      const out = applyNumberDrawn(state.snapshot, a.e);
      return { ...state, snapshot: out.state, syncNonce: state.syncNonce + (out.needsSync ? 1 : 0) };
    }
    case 'claim':
      return { ...state, snapshot: applyClaim(state.snapshot, a.claim) };
    case 'status':
      return { ...state, status: a.status };
    case 'lost':
      return { ...state, lost: a.reason };
    case 'needsJoin':
      return { ...state, needsJoin: true };
    case 'rejoin': // stale player credentials: drop them and show the join form (QA-BUG-008)
      return { ...state, snapshot: null, lost: null, needsJoin: true };
    case 'toast':
      return { ...state, toasts: [...state.toasts.slice(-3), a.toast] };
    case 'dismiss':
      return { ...state, toasts: state.toasts.filter((t) => t.id !== a.id) };
  }
}

let toastSeq = 1;

export function useRoomSession(role: Role, roomCode: string) {
  const [state, dispatch] = useReducer(reducer, {
    snapshot: null, status: 'idle', lost: null, needsJoin: false, syncNonce: 0, toasts: [],
  });
  const clientRef = useRef<BingoClient | null>(null);
  const snapRef = useRef<RoomSnapshot | null>(null);
  snapRef.current = state.snapshot;
  const seenClaimHints = useRef(new Set<string>());
  // Bumped to rebuild the client after stale player credentials are discarded.
  const [generation, setGeneration] = useState(0);

  const toast = useCallback((text: string, tone: Toast['tone'] = 'info') =>
    dispatch({ type: 'toast', toast: { id: toastSeq++, text, tone } }), []);
  const dismiss = useCallback((id: number) => dispatch({ type: 'dismiss', id }), []);

  useEffect(() => {
    const client = new BingoClient(socketUrl(), {
      snapshot: (s) => {
        // Claims already in a hydrated snapshot are history, not new alerts (QA-BUG-006).
        if (s.role === role) for (const c of s.claims) seenClaimHints.current.add(c.claimId);
        dispatch({ type: 'snapshot', s, role });
      },
      numberDrawn: (e) => dispatch({ type: 'drawn', e }),
      claim: (claim, kind) => {
        dispatch({ type: 'claim', claim });
        if (role === 'GM' && kind === 'received' && claim.decision === 'PENDING'
          && !seenClaimHints.current.has(claim.claimId)) {
          seenClaimHints.current.add(claim.claimId);
          toast(`🔔 ${claim.playerName} claims ${claim.patternName}`, 'info');
        }
      },
      status: (status) => dispatch({ type: 'status', status }),
      sessionLost: (reason) => {
        if (role === 'GM') storage.clearGm(roomCode); else storage.clearPlayer(roomCode);
        if (role === 'PLAYER' && reason === 'UNAUTHORIZED') {
          // The room may still be live; only our stored token is bad. Let them join again.
          dispatch({ type: 'rejoin' });
          toast('Your saved session for this room wasn’t valid. Join again to get cards.', 'info');
          setGeneration((g) => g + 1);
          return;
        }
        dispatch({ type: 'lost', reason });
      },
    });
    clientRef.current = client;
    const token = role === 'GM' ? storage.getGmToken(roomCode) : storage.getPlayer(roomCode)?.token;
    if (token) {
      client.setSession(roomCode, token);
      client.connect();
    } else {
      dispatch({ type: 'needsJoin' });
    }
    return () => { client.close(); if (clientRef.current === client) clientRef.current = null; };
  }, [role, roomCode, toast, generation]);

  useEffect(() => {
    if (state.syncNonce > 0) void clientRef.current?.requestSync();
  }, [state.syncNonce]);

  /** Player-only: PLAYER_JOIN on the anonymous socket, then adopt the bound session. */
  const join = useCallback(async (playerName: string): Promise<Result<unknown>> => {
    const client = clientRef.current;
    if (!client) return { ok: false, error: { code: 'SERVICE_UNAVAILABLE', message: 'Not ready', retryable: true } };
    client.connect();
    const res = await client.command('PLAYER_JOIN', { roomCode, playerName });
    if (res.ok) {
      const snap = res.data.snapshot;
      if (snap.role === 'PLAYER') storage.setPlayer(roomCode, { token: res.data.playerToken, playerId: snap.playerId });
      storage.setLastName(playerName);
      client.adoptSession(roomCode, res.data.playerToken);
      dispatch({ type: 'snapshot', s: snap, role });
    }
    return res;
  }, [roomCode, role]);

  return { ...state, toast, dismiss, join, clientRef, snapRef, dispatch };
}

type RevisionCommandName = {
  [K in keyof CommandPayloads]: CommandPayloads[K] extends { expectedRevision: number } ? K : never
}[keyof CommandPayloads];

export function useGmActions(session: ReturnType<typeof useRoomSession>, roomCode: string) {
  const { clientRef, snapRef, dispatch, toast } = session;
  const [busy, setBusy] = useState<string | null>(null);
  const busyRef = useRef(false);

  const run = useCallback(async <K extends RevisionCommandName>(
    name: K, extra: Record<string, unknown> = {}, busyKey: string = name,
  ): Promise<boolean> => {
    const client = clientRef.current;
    const snap = snapRef.current;
    if (!client || !snap || busyRef.current) return false;
    busyRef.current = true;
    setBusy(busyKey);
    try {
      const input = { roomCode, expectedRevision: snap.room.revision, ...extra } as never;
      const res = await client.command(name, input);
      if (res.ok) {
        const data = res.data as RoomState | BingoClaim;
        if ('claimId' in data) dispatch({ type: 'claim', claim: data });
        else dispatch({ type: 'room', room: data });
        return true;
      }
      if (res.error.code === 'CONFLICT') {
        await client.requestSync();
        toast(res.error.retryable ? 'The room changed while you clicked — it’s refreshed, try again.' : 'That claim was already decided.', 'bad');
      } else {
        toast(errorText(res.error), 'bad');
      }
      return false;
    } finally {
      busyRef.current = false;
      setBusy(null);
    }
  }, [clientRef, snapRef, dispatch, toast, roomCode]);

  return {
    busy,
    start: () => run('GAME_START'),
    pause: () => run('GAME_PAUSE'),
    resume: () => run('GAME_RESUME'),
    end: () => run('GAME_END'),
    draw: () => run('NUMBER_DRAW'),
    configure: (config: RoomConfig) => run('ROOM_CONFIGURE', { config }),
    review: (claimId: string, decision: 'ACCEPTED' | 'REJECTED') => run('CLAIM_REVIEW', { claimId, decision }, `review:${claimId}`),
  };
}

/** Player-side daubs + claim detection/submission (QA-P1-06, QA-P1-08). */
export function usePlayerPlay(session: ReturnType<typeof useRoomSession>, roomCode: string) {
  const { snapshot, clientRef, dispatch, toast } = session;
  const player = snapshot?.role === 'PLAYER' ? snapshot : null;
  const playerId = player?.playerId ?? null;
  const mode = player?.room.config.daubMode ?? 'AUTO';
  const drawCount = player?.room.drawnNumbers.length ?? 0;

  const [daubs, setDaubs] = useState<Map<string, Set<number>>>(new Map());
  const [tick, force] = useReducer((x: number) => x + 1, 0);
  const failed = useRef(new Map<string, number>()); // pair -> draw count when rejected
  const queueRef = useRef<ClaimQueue | null>(null);
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const drawCountRef = useRef(drawCount);
  drawCountRef.current = drawCount;

  // Load persisted daubs once cards are known.
  const cardIds = player?.cards.map((c) => c.cardId).join('|') ?? '';
  useEffect(() => {
    if (!playerId || !player) return;
    setDaubs(new Map(player.cards.map((c) => [c.cardId, storage.getDaubs(roomCode, playerId, c.cardId)])));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [roomCode, playerId, cardIds]);

  useEffect(() => {
    const q = createClaimQueue({
      send: async (c) => {
        const client = clientRef.current;
        if (!client) return { ok: false, error: { code: 'SERVICE_UNAVAILABLE', message: 'Disconnected', retryable: true } };
        return client.command('BINGO_CLAIM', {
          roomCode, cardId: c.cardId, patternId: c.patternId, daubedNumbers: [...c.requiredNumbers],
        });
      },
      onAccepted: (claim) => {
        dispatch({ type: 'claim', claim });
        toast(`BINGO! ${claim.patternName} sent to the host for checking.`, 'good');
        force();
      },
      onFailed: (c, err) => {
        failed.current.set(c.key, drawCountRef.current);
        if (modeRef.current === 'MANUAL' || err.code !== 'INVALID_CLAIM') toast(`Claim not accepted: ${errorText(err)}`, 'bad');
        force();
      },
    });
    queueRef.current = q;
    return () => { q.clear(); queueRef.current = null; };
  }, [clientRef, dispatch, toast, roomCode]);

  const candidates: ClaimCandidate[] = useMemo(() => {
    if (!player) return [];
    const exclude = claimedPairsFrom(player.claims);
    for (const [k, at] of failed.current) if (at === drawCount) exclude.add(k); else failed.current.delete(k);
    return findClaimCandidates({ cards: player.cards, room: player.room, daubsByCard: daubs, exclude })
      .filter((c) => !queueRef.current?.has(c.key));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [player, daubs, drawCount, session.status, tick]); // tick: re-filter after queue/failure changes (QA-BUG-007)

  // AUTO mode claims on the player's behalf as soon as a pattern completes.
  useEffect(() => {
    if (mode === 'AUTO' && candidates.length && session.status === 'live') queueRef.current?.enqueue(candidates);
  }, [mode, candidates, session.status]);

  const toggleDaub = useCallback((cardId: string, n: number) => {
    if (!playerId || !player || !player.room.drawnNumbers.includes(n)) return;
    if (player.room.status !== 'IN_PROGRESS' && player.room.status !== 'PAUSED') return;
    const locked = lockedClaimNumbers(player.claims, cardId); // QA-BUG-009
    setDaubs((prev) => {
      const next = new Map(prev);
      const set = new Set(next.get(cardId) ?? []);
      if (set.has(n)) { if (locked.has(n)) return prev; set.delete(n); } else set.add(n);
      next.set(cardId, set);
      storage.setDaubs(roomCode, playerId, cardId, set);
      return next;
    });
  }, [player, playerId, roomCode]);

  const claim = useCallback((c: ClaimCandidate) => { queueRef.current?.enqueue([c]); force(); }, []);
  const pending = (key: string) => queueRef.current?.has(key) ?? false;

  return { daubs, candidates, toggleDaub, claim, pending };
}
