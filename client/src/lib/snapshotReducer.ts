/**
 * Pure state transitions for server snapshots and hint events (QA-P1-02).
 * - Older room revisions are ignored; equal or newer revisions hydrate.
 * - Claims merge monotonically by claimId at every revision: a known claim is
 *   never dropped and a final decision never regresses to PENDING.
 */
import type { BingoCard, BingoClaim, RoomSnapshot, RoomState } from '../../../shared/types.ts';

export type Role = RoomSnapshot['role'];

export interface Outcome<T> {
  readonly state: T;
  /** The event revealed a gap; caller should request a full ROOM_SYNC. */
  readonly needsSync: boolean;
}

const rank = (d: BingoClaim['decision']): number => (d === 'PENDING' ? 0 : 1);

export function mergeClaim(existing: BingoClaim | undefined, incoming: BingoClaim): BingoClaim {
  if (!existing) return incoming;
  if (rank(existing.decision) > rank(incoming.decision)) return existing;
  if (rank(existing.decision) === 1 && existing.decision !== incoming.decision) return existing;
  return incoming;
}

export function mergeClaims(current: readonly BingoClaim[], incoming: readonly BingoClaim[]): BingoClaim[] {
  const byId = new Map<string, BingoClaim>();
  for (const c of current) byId.set(c.claimId, c);
  for (const c of incoming) byId.set(c.claimId, mergeClaim(byId.get(c.claimId), c));
  return [...byId.values()].sort((a, b) => a.timestamp - b.timestamp || a.claimId.localeCompare(b.claimId));
}

export function applySnapshot(current: RoomSnapshot | null, incoming: RoomSnapshot): RoomSnapshot {
  if (!current) return { ...incoming, claims: mergeClaims([], incoming.claims) };
  if (current.role !== incoming.role || current.room.roomCode !== incoming.room.roomCode) return current;
  if (current.role === 'PLAYER' && incoming.role === 'PLAYER' && incoming.playerId !== current.playerId) return current;
  if (incoming.room.revision < current.room.revision) {
    // Stale room, but claims are monotonic and safe to fold in.
    const claims = mergeClaims(current.claims, incoming.claims);
    return { ...current, claims };
  }
  const claims = mergeClaims(current.claims, incoming.claims);
  return { ...incoming, claims };
}

/** Command acks (GAME_START, NUMBER_DRAW, …) return a bare RoomState. */
export function applyRoomState(current: RoomSnapshot | null, room: RoomState): RoomSnapshot | null {
  if (!current || current.room.roomCode !== room.roomCode) return current;
  if (room.revision < current.room.revision) return current;
  return { ...current, room };
}

export function applyClaim(current: RoomSnapshot | null, claim: BingoClaim): RoomSnapshot | null {
  if (!current) return current;
  if (current.role === 'PLAYER' && claim.playerId !== current.playerId) return current;
  return { ...current, claims: mergeClaims(current.claims, [claim]) };
}

export function applyNumberDrawn(
  current: RoomSnapshot | null,
  event: { roomCode: string; revision: number; number: number; history: readonly number[] },
): Outcome<RoomSnapshot | null> {
  if (!current || current.room.roomCode !== event.roomCode) return { state: current, needsSync: false };
  const room = current.room;
  if (event.revision <= room.revision) return { state: current, needsSync: false };
  const known = room.drawnNumbers;
  const prefixMatches = known.every((n, i) => event.history[i] === n);
  const contiguous = event.revision === room.revision + 1 && event.history.length === known.length + 1;
  if (!prefixMatches) return { state: current, needsSync: true };
  // Apply the authoritative history either way; a revision gap means other fields may be stale.
  const next: RoomState = {
    ...room,
    revision: event.revision,
    drawnNumbers: [...event.history],
    currentNumber: event.number,
  };
  return { state: { ...current, room: next }, needsSync: !contiguous };
}

export function cardsOf(s: RoomSnapshot | null): readonly BingoCard[] {
  return s && s.role === 'PLAYER' ? s.cards : [];
}
