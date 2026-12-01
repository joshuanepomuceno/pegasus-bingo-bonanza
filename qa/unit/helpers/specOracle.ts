import { PRESET_PATTERNS } from '../../../shared/patterns.ts';
import type {
  BingoCard,
  Coordinate,
  Grid,
  PatternDefinition,
  RoomConfig,
} from '../../../shared/types.ts';

export const ROOM_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const ROOM_CODE_SET = new Set(ROOM_CODE_ALPHABET);

const COLUMN_RANGES: readonly (readonly [number, number])[] = [
  [1, 15],  // B (col 0)
  [16, 30], // I (col 1)
  [31, 45], // N (col 2, center [2,2] is null)
  [46, 60], // G (col 3)
  [61, 75], // O (col 4)
];

const PRESET_BY_ID = new Map<string, PatternDefinition>(
  PRESET_PATTERNS.map((p) => [p.id, p]),
);

export function hasControlCharacters(value: string): boolean {
  for (const ch of value) {
    const code = ch.codePointAt(0)!;
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      return true;
    }
  }
  return false;
}

export function codePointLength(value: string): number {
  return [...value].length;
}

export function normalizePlayerName(raw: string): { ok: true; value: string } | { ok: false; reason: string } {
  if (typeof raw !== 'string') return { ok: false, reason: 'not-string' };
  const trimmed = raw.trim();
  if (hasControlCharacters(trimmed)) return { ok: false, reason: 'control-char' };
  const len = codePointLength(trimmed);
  if (len < 1 || len > 32) return { ok: false, reason: 'length-out-of-range' };
  return { ok: true, value: trimmed };
}

export function normalizeRoomCode(raw: string): { ok: true; value: string } | { ok: false; reason: string } {
  if (typeof raw !== 'string') return { ok: false, reason: 'not-string' };
  const normalized = raw.trim().toUpperCase();
  if (normalized.length !== 8) return { ok: false, reason: 'invalid-length' };
  for (const ch of normalized) {
    if (!ROOM_CODE_SET.has(ch)) return { ok: false, reason: 'disallowed-char' };
  }
  return { ok: true, value: normalized };
}

export function matrixKey(matrix: Grid<boolean>): string {
  return matrix.map((row) => row.map((cell) => (cell ? '1' : '0')).join('')).join('');
}

export function isValidMatrixShape(matrix: unknown): matrix is Grid<boolean> {
  if (!Array.isArray(matrix) || matrix.length !== 5) return false;
  let hasNonCenterTrue = false;
  for (let r = 0; r < 5; r++) {
    const row = matrix[r];
    if (!Array.isArray(row) || row.length !== 5) return false;
    for (let c = 0; c < 5; c++) {
      if (typeof row[c] !== 'boolean') return false;
      if (row[c] && !(r === 2 && c === 2)) {
        hasNonCenterTrue = true;
      }
    }
  }
  return hasNonCenterTrue;
}

export function validatePatternDefinition(pattern: PatternDefinition): { ok: true } | { ok: false; reason: string } {
  if (!isValidMatrixShape(pattern.matrix)) {
    return { ok: false, reason: 'invalid-matrix' };
  }
  const preset = PRESET_BY_ID.get(pattern.id);
  if (preset) {
    if (matrixKey(pattern.matrix) !== matrixKey(preset.matrix)) {
      return { ok: false, reason: 'preset-matrix-mismatch' };
    }
    if (pattern.name !== preset.name || pattern.description !== preset.description) {
      return { ok: false, reason: 'preset-metadata-spoof' };
    }
    return { ok: true };
  }
  if (!/^custom-[a-zA-Z0-9_-]{1,57}$/.test(pattern.id) || pattern.id.length > 64) {
    return { ok: false, reason: 'invalid-pattern-id' };
  }
  const trimmedName = pattern.name.trim();
  if (
    hasControlCharacters(pattern.name) ||
    codePointLength(trimmedName) < 1 ||
    codePointLength(pattern.name) > 80
  ) {
    return { ok: false, reason: 'invalid-pattern-name' };
  }
  if (hasControlCharacters(pattern.description) || codePointLength(pattern.description) > 240) {
    return { ok: false, reason: 'invalid-pattern-description' };
  }
  return { ok: true };
}

export function validateRoomConfig(config: RoomConfig): { ok: true } | { ok: false; reason: string } {
  if (config.variant !== '75-BALL') return { ok: false, reason: 'invalid-variant' };
  if (!Number.isInteger(config.cardsPerPlayer) || config.cardsPerPlayer < 1 || config.cardsPerPlayer > 6) {
    return { ok: false, reason: 'invalid-cards-per-player' };
  }
  if (config.daubMode !== 'AUTO' && config.daubMode !== 'MANUAL') {
    return { ok: false, reason: 'invalid-daub-mode' };
  }
  if (typeof config.allowLateJoin !== 'boolean') {
    return { ok: false, reason: 'invalid-late-join' };
  }
  if (!Array.isArray(config.selectedPatterns) || config.selectedPatterns.length < 1 || config.selectedPatterns.length > 32) {
    return { ok: false, reason: 'invalid-pattern-count' };
  }
  const seenIds = new Set<string>();
  for (const p of config.selectedPatterns) {
    if (seenIds.has(p.id)) return { ok: false, reason: 'duplicate-pattern-id' };
    seenIds.add(p.id);
    const check = validatePatternDefinition(p);
    if (!check.ok) return check;
  }
  return { ok: true };
}

/**
 * Validates a 75-ball BingoCard in row-major order: `grid[row][col]` where
 * col 0..4 correspond to B/I/N/G/O ranges and only center `[2, 2]` is `null`.
 */
export function validateBingoCard(card: BingoCard): { ok: true; signature: string } | { ok: false; reason: string } {
  if (!Array.isArray(card.grid) || card.grid.length !== 5) {
    return { ok: false, reason: 'invalid-grid-rows' };
  }
  const seenNumbers = new Set<number>();
  const flatSignature: string[] = [];

  for (let row = 0; row < 5; row++) {
    const rowCells = card.grid[row];
    if (!Array.isArray(rowCells) || rowCells.length !== 5) {
      return { ok: false, reason: 'invalid-grid-cols' };
    }
    for (let col = 0; col < 5; col++) {
      const value = rowCells[col];
      if (row === 2 && col === 2) {
        if (value !== null) return { ok: false, reason: 'center-must-be-null' };
        flatSignature.push('FREE');
        continue;
      }
      if (value === null || typeof value !== 'number' || !Number.isInteger(value)) {
        return { ok: false, reason: 'non-center-must-be-integer' };
      }
      const range = COLUMN_RANGES[col]!;
      if (value < range[0] || value > range[1]) {
        return { ok: false, reason: `out-of-range-col-${col}` };
      }
      if (seenNumbers.has(value)) {
        return { ok: false, reason: 'duplicate-number-on-card' };
      }
      seenNumbers.add(value);
      flatSignature.push(String(value));
    }
  }
  return { ok: true, signature: flatSignature.join(',') };
}

/**
 * Reference client-side evaluator:
 * - AUTO: cell matches if center `[2,2]` or `drawnNumbers.has(cell)`
 * - MANUAL: cell matches if center `[2,2]` or `(drawnNumbers.has(cell) && manualDaubs.has(cell))`
 */
export function evaluateCardPatterns(
  card: BingoCard,
  drawnNumbers: ReadonlySet<number>,
  activePatterns: readonly PatternDefinition[],
  daubMode: 'AUTO' | 'MANUAL',
  manualDaubs: ReadonlySet<number> = new Set(),
): { pattern: PatternDefinition; matchedIndices: Coordinate[]; requiredNumbers: number[] }[] {
  const matches: { pattern: PatternDefinition; matchedIndices: Coordinate[]; requiredNumbers: number[] }[] = [];

  for (const pattern of activePatterns) {
    const matchedIndices: Coordinate[] = [];
    const requiredNumbers: number[] = [];
    let allMatched = true;

    for (let r = 0; r < 5 && allMatched; r++) {
      const row = r as 0 | 1 | 2 | 3 | 4;
      for (let c = 0; c < 5; c++) {
        const col = c as 0 | 1 | 2 | 3 | 4;
        if (!pattern.matrix[row][col]) continue;

        matchedIndices.push([row, col]);
        if (row === 2 && col === 2) continue;

        const cellNumber = card.grid[row][col];
        if (cellNumber === null) {
          allMatched = false;
          break;
        }
        const isCalled = drawnNumbers.has(cellNumber);
        const isSatisfied = daubMode === 'AUTO' ? isCalled : isCalled && manualDaubs.has(cellNumber);
        if (!isSatisfied) {
          allMatched = false;
          break;
        }
        requiredNumbers.push(cellNumber);
      }
    }

    if (allMatched) {
      matches.push({ pattern, matchedIndices, requiredNumbers });
    }
  }

  return matches;
}

/**
 * Reference server-side BINGO_CLAIM verifier per API_CONTRACT.md:
 * - daubedNumbers must be <= 24 unique integers in 1..75
 * - every submitted number must belong to this card AND have been drawn
 * - every required non-center number of the active pattern must be present in daubedNumbers
 */
export function verifyBingoClaim(params: {
  card: BingoCard;
  drawnNumbers: readonly number[];
  activePatterns: readonly PatternDefinition[];
  patternId: string;
  daubedNumbers: readonly number[];
}):
  | { ok: true; matchedIndices: Coordinate[] }
  | { ok: false; code: 'INVALID_PAYLOAD' | 'PATTERN_NOT_ACTIVE' | 'INVALID_CLAIM' } {
  const { card, drawnNumbers, activePatterns, patternId, daubedNumbers } = params;

  if (!Array.isArray(daubedNumbers) || daubedNumbers.length > 24) {
    return { ok: false, code: 'INVALID_PAYLOAD' };
  }
  const submittedSet = new Set<number>();
  for (const num of daubedNumbers) {
    if (typeof num !== 'number' || !Number.isInteger(num) || num < 1 || num > 75 || submittedSet.has(num)) {
      return { ok: false, code: 'INVALID_PAYLOAD' };
    }
    submittedSet.add(num);
  }

  const pattern = activePatterns.find((p) => p.id === patternId);
  if (!pattern) {
    return { ok: false, code: 'PATTERN_NOT_ACTIVE' };
  }

  const cardNumbers = new Set<number>();
  for (let r = 0; r < 5; r++) {
    const row = r as 0 | 1 | 2 | 3 | 4;
    for (let c = 0; c < 5; c++) {
      const col = c as 0 | 1 | 2 | 3 | 4;
      const val = card.grid[row][col];
      if (val !== null) cardNumbers.add(val);
    }
  }

  const drawnSet = new Set(drawnNumbers);
  for (const num of submittedSet) {
    if (!cardNumbers.has(num) || !drawnSet.has(num)) {
      return { ok: false, code: 'INVALID_CLAIM' };
    }
  }

  const matchedIndices: Coordinate[] = [];
  for (let r = 0; r < 5; r++) {
    const row = r as 0 | 1 | 2 | 3 | 4;
    for (let c = 0; c < 5; c++) {
      const col = c as 0 | 1 | 2 | 3 | 4;
      if (!pattern.matrix[row][col]) continue;
      matchedIndices.push([row, col]);
      if (row === 2 && col === 2) continue;
      const requiredNum = card.grid[row][col];
      if (requiredNum === null || !submittedSet.has(requiredNum)) {
        return { ok: false, code: 'INVALID_CLAIM' };
      }
    }
  }

  return { ok: true, matchedIndices };
}
