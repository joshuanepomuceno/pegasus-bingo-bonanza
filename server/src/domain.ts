import { randomInt, randomUUID } from 'node:crypto';
import type { BingoCard, BingoClaim, RoomState, RoomSnapshot, CommandPayloads, Coordinate } from '../../shared/types.ts';
import type { Command } from './validation.ts';
import { card, hash } from './crypto.ts';
import { requireThat } from './errors.ts';
export interface Principal { roomCode: string; role: 'GM' | 'PLAYER'; id: string }
export interface StoredRoom { room: RoomState; cards: Record<string, BingoCard[]>; tokens: Record<string, Principal>; claims: BingoClaim[] }
export function authorize(state: StoredRoom, principal: Principal | undefined): asserts principal is Principal {
  requireThat(principal && principal.roomCode === state.room.roomCode && Object.values(state.tokens).some(p => p.id === principal.id && p.role === principal.role), 'UNAUTHORIZED');
}
export function snapshot(state: StoredRoom, principal: Principal): RoomSnapshot {
  authorize(state, principal);
  return principal.role === 'GM' ? {role:'GM', room:state.room, claims:state.claims} : {role:'PLAYER', room:state.room, playerId:principal.id, cards:state.cards[principal.id]!, claims:state.claims.filter(c => c.playerId === principal.id)};
}
export function join(state: StoredRoom, name: string, bearer: string): Principal {
  const room = state.room;
  requireThat(room.status !== 'ENDED', 'INVALID_STATE');
  requireThat(room.status === 'LOBBY' || room.config.allowLateJoin, 'LATE_JOIN_DISABLED');
  requireThat(Object.keys(room.players).length < 100, 'ROOM_FULL');
  const id = randomUUID(); const principal: Principal = {roomCode:room.roomCode, role:'PLAYER', id};
  const grids = new Set(Object.values(state.cards).flat().map(c => JSON.stringify(c.grid)));
  const cards: BingoCard[] = [];
  while (cards.length < room.config.cardsPerPlayer) { const next = card(id); const signature = JSON.stringify(next.grid); if (!grids.has(signature)) { grids.add(signature); cards.push(next); } }
  state.cards[id] = cards; state.tokens[hash(bearer)] = principal;
  state.room = {...room, revision:room.revision + 1, players:{...room.players, [id]:{id, name, connected:false, cardCount:cards.length}}};
  return principal;
}
export function mutate<K extends Command>(state: StoredRoom, principal: Principal, command: K, payload: CommandPayloads[K]): {data: unknown; changed: boolean} {
  authorize(state, principal);
  const room = state.room;
  if (command === 'BINGO_CLAIM') {
    requireThat(principal.role === 'PLAYER', 'UNAUTHORIZED');
    const p = payload as CommandPayloads['BINGO_CLAIM'];
    const existing = state.claims.find(c => c.playerId === principal.id && c.cardId === p.cardId && c.patternId === p.patternId);
    if (existing) return {data:existing, changed:false};
    requireThat(room.status === 'IN_PROGRESS' || room.status === 'PAUSED', 'INVALID_STATE');
    const owned = state.cards[principal.id]?.find(c => c.cardId === p.cardId); requireThat(owned, 'CARD_NOT_OWNED');
    const pattern = room.config.selectedPatterns.find(pat => pat.id === p.patternId); requireThat(pattern, 'PATTERN_NOT_ACTIVE');
    const numbers = new Set(owned.grid.flat()); const drawn = new Set(room.drawnNumbers); const daubs = new Set(p.daubedNumbers);
    requireThat(p.daubedNumbers.every(n => numbers.has(n) && drawn.has(n)), 'INVALID_CLAIM');
    const matchedIndices: Coordinate[] = [];
    for (let r = 0; r < 5; r++) for (let c = 0; c < 5; c++) if (pattern.matrix[r]![c]) {
      matchedIndices.push([r,c] as Coordinate); const n = owned.grid[r]![c]!;
      requireThat(n === null || daubs.has(n), 'INVALID_CLAIM');
    }
    const claim: BingoClaim = {claimId:randomUUID(), playerId:principal.id, playerName:room.players[principal.id]!.name, cardId:owned.cardId, patternId:pattern.id, patternName:pattern.name, cardSnapshot:owned.grid, matchedIndices, timestamp:Date.now(), drawCountAtClaim:drawn.size, isValidNumbers:true, isValidPattern:true, decision:'PENDING'};
    state.claims.push(claim); return {data:claim, changed:true};
  }
  requireThat(principal.role === 'GM', 'UNAUTHORIZED');
  if (command === 'CLAIM_REVIEW') {
    const p = payload as CommandPayloads['CLAIM_REVIEW'];
    requireThat(room.status !== 'LOBBY', 'INVALID_STATE');
    const index = state.claims.findIndex(c => c.claimId === p.claimId); requireThat(index >= 0, 'CLAIM_NOT_FOUND');
    const claim = state.claims[index]!;
    if (claim.decision !== 'PENDING') { requireThat(claim.decision === p.decision, 'CONFLICT'); return {data:claim, changed:false}; }
    requireThat(p.expectedRevision === room.revision, 'CONFLICT', true);
    const reviewed = {...claim, decision:p.decision}; state.claims[index] = reviewed; return {data:reviewed, changed:true};
  }
  requireThat('expectedRevision' in payload && payload.expectedRevision === room.revision, 'CONFLICT', true);
  let next = {...room, revision:room.revision + 1};
  switch (command) {
    case 'ROOM_CONFIGURE': requireThat(room.status === 'LOBBY' && Object.keys(room.players).length === 0, 'INVALID_STATE'); next.config = (payload as CommandPayloads['ROOM_CONFIGURE']).config; break;
    case 'GAME_START': requireThat(room.status === 'LOBBY' && Object.keys(room.players).length > 0, 'INVALID_STATE'); next.status = 'IN_PROGRESS'; break;
    case 'GAME_PAUSE': requireThat(room.status === 'IN_PROGRESS', 'INVALID_STATE'); next.status = 'PAUSED'; break;
    case 'GAME_RESUME': requireThat(room.status === 'PAUSED', 'INVALID_STATE'); next.status = 'IN_PROGRESS'; break;
    case 'GAME_END': requireThat(room.status !== 'ENDED', 'INVALID_STATE'); next.status = 'ENDED'; break;
    case 'NUMBER_DRAW': {
      requireThat(room.status === 'IN_PROGRESS', 'INVALID_STATE');
      const remaining = Array.from({length:75}, (_,i) => i + 1).filter(n => !room.drawnNumbers.includes(n)); requireThat(remaining.length, 'NUMBERS_EXHAUSTED');
      const number = remaining[randomInt(remaining.length)]!; next.currentNumber = number; next.drawnNumbers = [...room.drawnNumbers, number]; break;
    }
    default: requireThat(false, 'INVALID_PAYLOAD');
  }
  state.room = next; return {data:next, changed:true};
}
