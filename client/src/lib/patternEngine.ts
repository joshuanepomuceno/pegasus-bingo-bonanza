/**
 * Client-side pattern detection. Semantics match qa/unit/helpers/specOracle.ts:
 * grid is row-major grid[row][col]; center [2,2] (null) is always satisfied;
 * AUTO marks every called number, MANUAL marks only called numbers the player daubed.
 */
import type { BingoCard, BingoClaim, Coordinate, PatternDefinition, RoomState } from '../../../shared/types.ts';

export type DaubMode = 'AUTO' | 'MANUAL';
type Idx = 0 | 1 | 2 | 3 | 4;
const IDX: readonly Idx[] = [0, 1, 2, 3, 4];

export interface PatternMatch {
  readonly patternId: string;
  readonly patternName: string;
  readonly matchedIndices: readonly Coordinate[];
  /** Non-center numbers the claim must contain. */
  readonly requiredNumbers: readonly number[];
}

export interface ClaimCandidate extends PatternMatch {
  readonly cardId: string;
  readonly key: string;
}

export const pairKey = (cardId: string, patternId: string): string => `${cardId}:${patternId}`;

export function isFree(row: number, col: number): boolean {
  return row === 2 && col === 2;
}

export function isCellMarked(
  value: number | null, row: number, col: number, drawn: ReadonlySet<number>,
  mode: DaubMode, daubs: ReadonlySet<number>,
): boolean {
  if (isFree(row, col)) return true;
  if (value === null || !drawn.has(value)) return false;
  return mode === 'AUTO' || daubs.has(value);
}

export function evaluatePattern(
  card: BingoCard, pattern: PatternDefinition, drawn: ReadonlySet<number>,
  mode: DaubMode, daubs: ReadonlySet<number>,
): { match: PatternMatch | null; remaining: number } {
  const matchedIndices: Coordinate[] = [];
  const requiredNumbers: number[] = [];
  let remaining = 0;
  for (const r of IDX) {
    for (const c of IDX) {
      if (!pattern.matrix[r][c]) continue;
      matchedIndices.push([r, c]);
      if (isFree(r, c)) continue;
      const value = card.grid[r][c];
      if (value === null) { remaining = Number.POSITIVE_INFINITY; continue; }
      if (isCellMarked(value, r, c, drawn, mode, daubs)) requiredNumbers.push(value);
      else remaining++;
    }
  }
  const match = remaining === 0 && requiredNumbers.length > 0
    ? { patternId: pattern.id, patternName: pattern.name, matchedIndices, requiredNumbers }
    : null;
  return { match, remaining };
}

export function evaluateCard(
  card: BingoCard, drawn: ReadonlySet<number>, patterns: readonly PatternDefinition[],
  mode: DaubMode, daubs: ReadonlySet<number> = new Set(),
): PatternMatch[] {
  const out: PatternMatch[] = [];
  for (const pattern of patterns) {
    const { match } = evaluatePattern(card, pattern, drawn, mode, daubs);
    if (match) out.push(match);
  }
  return out;
}

/** Smallest number of cells still needed across active patterns ("1 to go"). */
export function closestToWin(
  card: BingoCard, drawn: ReadonlySet<number>, patterns: readonly PatternDefinition[],
  mode: DaubMode, daubs: ReadonlySet<number>,
): number {
  let best = Number.POSITIVE_INFINITY;
  for (const p of patterns) best = Math.min(best, evaluatePattern(card, p, drawn, mode, daubs).remaining);
  return best;
}

/** Every (card, pattern) pair that has ever been claimed is final for the client (QA-P1-06). */
export function claimedPairsFrom(claims: readonly BingoClaim[]): Set<string> {
  return new Set(claims.map((c) => pairKey(c.cardId, c.patternId)));
}

/**
 * Numbers on `cardId` covered by a PENDING or ACCEPTED claim. In MANUAL mode these daubs
 * are locked so the card keeps showing what was submitted (QA-BUG-009). A REJECTED claim
 * does not lock anything.
 */
export function lockedClaimNumbers(claims: readonly BingoClaim[], cardId: string): Set<number> {
  const out = new Set<number>();
  for (const c of claims) {
    if (c.cardId !== cardId || c.decision === 'REJECTED') continue;
    for (const [r, col] of c.matchedIndices) {
      const v = c.cardSnapshot[r]?.[col];
      if (typeof v === 'number') out.add(v);
    }
  }
  return out;
}

export function findClaimCandidates(params: {
  cards: readonly BingoCard[];
  room: RoomState;
  daubsByCard: ReadonlyMap<string, ReadonlySet<number>>;
  exclude: ReadonlySet<string>;
}): ClaimCandidate[] {
  const { cards, room, daubsByCard, exclude } = params;
  if (room.status !== 'IN_PROGRESS' && room.status !== 'PAUSED') return [];
  const drawn = new Set(room.drawnNumbers);
  const out: ClaimCandidate[] = [];
  for (const card of cards) {
    const daubs = daubsByCard.get(card.cardId) ?? new Set<number>();
    for (const m of evaluateCard(card, drawn, room.config.selectedPatterns, room.config.daubMode, daubs)) {
      const key = pairKey(card.cardId, m.patternId);
      if (!exclude.has(key)) out.push({ ...m, cardId: card.cardId, key });
    }
  }
  return out;
}

export function cardNumbers(card: BingoCard): number[] {
  const out: number[] = [];
  for (const row of card.grid) for (const v of row) if (v !== null) out.push(v);
  return out;
}

export function ballLetter(n: number): 'B' | 'I' | 'N' | 'G' | 'O' {
  if (n <= 15) return 'B';
  if (n <= 30) return 'I';
  if (n <= 45) return 'N';
  if (n <= 60) return 'G';
  return 'O';
}
