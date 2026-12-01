import assert from 'node:assert/strict';
import test from 'node:test';
import { LINE_PATTERNS, PRESET_PATTERNS } from '../../shared/patterns.ts';
import type { BingoCard, Grid, PatternDefinition, RoomConfig } from '../../shared/types.ts';
import {
  evaluateCardPatterns,
  normalizePlayerName,
  normalizeRoomCode,
  validateBingoCard,
  validatePatternDefinition,
  validateRoomConfig,
  verifyBingoClaim,
} from './helpers/specOracle.ts';

const SAMPLE_CARD: BingoCard = {
  cardId: 'card-1',
  ownerId: 'player-1',
  grid: [
    [3, 18, 31, 50, 65],
    [7, 22, 35, 48, 70],
    [12, 29, null, 55, 62],
    [1, 16, 44, 59, 74],
    [15, 30, 40, 46, 61],
  ],
};

test('75-ball card oracle enforces row-major B/I/N/G/O ranges, center FREE, and no duplicates', () => {
  const valid = validateBingoCard(SAMPLE_CARD);
  assert.equal(valid.ok, true);

  // Transposed grid (columns stored as rows) must fail column range validation
  const transposedGrid = Array.from({ length: 5 }, (_, c) =>
    Array.from({ length: 5 }, (_, r) => SAMPLE_CARD.grid[r]![c]!),
  ) as unknown as Grid<number | null>;
  const transposedResult = validateBingoCard({ ...SAMPLE_CARD, grid: transposedGrid });
  assert.equal(transposedResult.ok, false);

  // Non-null center must fail
  const nonNullCenter: BingoCard = {
    ...SAMPLE_CARD,
    grid: [
      SAMPLE_CARD.grid[0],
      SAMPLE_CARD.grid[1],
      [12, 29, 33, 55, 62],
      SAMPLE_CARD.grid[3],
      SAMPLE_CARD.grid[4],
    ],
  };
  assert.deepEqual(validateBingoCard(nonNullCenter), { ok: false, reason: 'center-must-be-null' });

  // Extra null outside center must fail
  const extraNull: BingoCard = {
    ...SAMPLE_CARD,
    grid: [
      [null, 18, 31, 50, 65],
      SAMPLE_CARD.grid[1],
      SAMPLE_CARD.grid[2],
      SAMPLE_CARD.grid[3],
      SAMPLE_CARD.grid[4],
    ],
  };
  assert.deepEqual(validateBingoCard(extraNull), { ok: false, reason: 'non-center-must-be-integer' });

  // Duplicate number within a column must fail
  const duplicateInColB: BingoCard = {
    ...SAMPLE_CARD,
    grid: [
      [3, 18, 31, 50, 65],
      [3, 22, 35, 48, 70],
      SAMPLE_CARD.grid[2],
      SAMPLE_CARD.grid[3],
      SAMPLE_CARD.grid[4],
    ],
  };
  assert.deepEqual(validateBingoCard(duplicateInColB), { ok: false, reason: 'duplicate-number-on-card' });
});

test('player nickname and roomCode validators enforce contract Unicode, control-char, and alphabet rules', () => {
  assert.deepEqual(normalizePlayerName('  Jamie 🎉  '), { ok: true, value: 'Jamie 🎉' });
  // 32 astral emojis = 32 Unicode code points (64 UTF-16 code units) -> valid per API_CONTRACT.md
  const thirtyTwoEmoji = '🎯'.repeat(32);
  assert.equal(thirtyTwoEmoji.length, 64);
  assert.deepEqual(normalizePlayerName(thirtyTwoEmoji), { ok: true, value: thirtyTwoEmoji });
  assert.equal(normalizePlayerName('🎯'.repeat(33)).ok, false);
  assert.equal(normalizePlayerName('   ').ok, false);
  assert.equal(normalizePlayerName('Bad\u0000Name').ok, false);
  assert.equal(normalizePlayerName('Line\nBreak').ok, false);

  assert.deepEqual(normalizeRoomCode('  abcd2345 '), { ok: true, value: 'ABCD2345' });
  // Ambiguous characters 0, 1, I, O are excluded from ROOM_CODE_ALPHABET
  assert.equal(normalizeRoomCode('ABCD0123').ok, false);
  assert.equal(normalizeRoomCode('ABCD1234').ok, false);
  assert.equal(normalizeRoomCode('ABCDI234').ok, false);
  assert.equal(normalizeRoomCode('ABCDO234').ok, false);
  assert.equal(normalizeRoomCode('SHORT7').ok, false);
});

test('pattern & room config validators reject malicious payloads, preset spoofing, and center-only grids', () => {
  const row1 = PRESET_PATTERNS.find((p) => p.id === 'row-1')!;
  const row2 = PRESET_PATTERNS.find((p) => p.id === 'row-2')!;

  // Preset ID with wrong matrix -> rejected
  assert.deepEqual(validatePatternDefinition({ ...row1, matrix: row2.matrix }), {
    ok: false,
    reason: 'preset-matrix-mismatch',
  });

  // Preset ID with spoofed UI title -> rejected
  assert.deepEqual(validatePatternDefinition({ ...row1, name: 'Fake Blackout' }), {
    ok: false,
    reason: 'preset-metadata-spoof',
  });

  // Custom pattern with ONLY center [2,2] true -> rejected
  const centerOnlyMatrix = Array.from({ length: 5 }, (_, r) =>
    Array.from({ length: 5 }, (_, c) => r === 2 && c === 2),
  ) as unknown as Grid<boolean>;
  const centerOnlyCustom: PatternDefinition = {
    id: 'custom-free-only',
    name: 'Instant Win',
    description: 'Should be rejected.',
    matrix: centerOnlyMatrix,
  };
  assert.deepEqual(validatePatternDefinition(centerOnlyCustom), { ok: false, reason: 'invalid-matrix' });

  // Non-preset ID without custom- prefix -> rejected
  const badPrefix: PatternDefinition = {
    id: 'row-99',
    name: 'Sneaky',
    description: 'Bad ID',
    matrix: row1.matrix,
  };
  assert.deepEqual(validatePatternDefinition(badPrefix), { ok: false, reason: 'invalid-pattern-id' });

  // Valid custom pattern -> accepted
  const plusPattern: PatternDefinition = {
    id: 'custom-plus-sign',
    name: 'Plus Sign',
    description: 'Row 3 and Column 3 combined.',
    matrix: Array.from({ length: 5 }, (_, r) =>
      Array.from({ length: 5 }, (_, c) => r === 2 || c === 2),
    ) as unknown as Grid<boolean>,
  };
  assert.deepEqual(validatePatternDefinition(plusPattern), { ok: true });

  // RoomConfig bounds: 0 or 7 cards, 0 or >32 patterns, duplicate pattern IDs
  const baseConfig: RoomConfig = {
    variant: '75-BALL',
    cardsPerPlayer: 6,
    selectedPatterns: [row1, plusPattern],
    allowLateJoin: true,
    daubMode: 'MANUAL',
  };
  assert.deepEqual(validateRoomConfig(baseConfig), { ok: true });
  assert.equal(validateRoomConfig({ ...baseConfig, cardsPerPlayer: 0 }).ok, false);
  assert.equal(validateRoomConfig({ ...baseConfig, cardsPerPlayer: 7 }).ok, false);
  assert.equal(validateRoomConfig({ ...baseConfig, selectedPatterns: [] }).ok, false);
  assert.equal(validateRoomConfig({ ...baseConfig, selectedPatterns: [row1, row1] }).ok, false);
});

test('pattern matching and claim verification handle FREE center, AUTO vs MANUAL daubs, supersets, and intersections', () => {
  // Row 3 uses center FREE: only 4 numbers [12, 29, 55, 62] are needed, plus extra daubed card numbers [3, 70]
  const drawn = [3, 12, 29, 55, 62, 70, 14]; // 14 is not on SAMPLE_CARD

  const autoMatches = evaluateCardPatterns(SAMPLE_CARD, new Set(drawn), LINE_PATTERNS, 'AUTO');
  assert.deepEqual(
    autoMatches.map((m) => m.pattern.id),
    ['row-3'],
  );
  assert.deepEqual(autoMatches[0]!.matchedIndices, [
    [2, 0],
    [2, 1],
    [2, 2],
    [2, 3],
    [2, 4],
  ]);

  // Server accepts both exact 4-number payload AND superset of valid called card daubs (6 numbers)
  const exactClaim = verifyBingoClaim({
    card: SAMPLE_CARD,
    drawnNumbers: drawn,
    activePatterns: LINE_PATTERNS,
    patternId: 'row-3',
    daubedNumbers: [12, 29, 55, 62],
  });
  assert.equal(exactClaim.ok, true);

  const supersetClaim = verifyBingoClaim({
    card: SAMPLE_CARD,
    drawnNumbers: drawn,
    activePatterns: LINE_PATTERNS,
    patternId: 'row-3',
    daubedNumbers: [3, 12, 29, 55, 62, 70],
  });
  assert.deepEqual(supersetClaim, exactClaim);

  // Submitting a called number that is NOT on this card (14) -> INVALID_CLAIM
  const wrongCardNum = verifyBingoClaim({
    card: SAMPLE_CARD,
    drawnNumbers: drawn,
    activePatterns: LINE_PATTERNS,
    patternId: 'row-3',
    daubedNumbers: [12, 29, 55, 62, 14],
  });
  assert.deepEqual(wrongCardNum, { ok: false, code: 'INVALID_CLAIM' });

  // Submitting an uncalled card number (18) -> INVALID_CLAIM
  const uncalledNum = verifyBingoClaim({
    card: SAMPLE_CARD,
    drawnNumbers: drawn,
    activePatterns: LINE_PATTERNS,
    patternId: 'row-3',
    daubedNumbers: [12, 29, 55, 62, 18],
  });
  assert.deepEqual(uncalledNum, { ok: false, code: 'INVALID_CLAIM' });

  // Incomplete pattern (missing 62) -> INVALID_CLAIM
  const incomplete = verifyBingoClaim({
    card: SAMPLE_CARD,
    drawnNumbers: drawn,
    activePatterns: LINE_PATTERNS,
    patternId: 'row-3',
    daubedNumbers: [12, 29, 55],
  });
  assert.deepEqual(incomplete, { ok: false, code: 'INVALID_CLAIM' });

  // Inactive pattern (four-corners not in LINE_PATTERNS) -> PATTERN_NOT_ACTIVE
  const inactive = verifyBingoClaim({
    card: SAMPLE_CARD,
    drawnNumbers: [3, 65, 15, 61],
    activePatterns: LINE_PATTERNS,
    patternId: 'four-corners',
    daubedNumbers: [3, 65, 15, 61],
  });
  assert.deepEqual(inactive, { ok: false, code: 'PATTERN_NOT_ACTIVE' });

  // MANUAL mode: un-daubed called cell prevents match; uncalled manual daub also cannot satisfy match
  const manualIncomplete = evaluateCardPatterns(
    SAMPLE_CARD,
    new Set(drawn),
    LINE_PATTERNS,
    'MANUAL',
    new Set([12, 29, 55]), // forgot to tap 62
  );
  assert.equal(manualIncomplete.length, 0);

  const manualUncalledTap = evaluateCardPatterns(
    SAMPLE_CARD,
    new Set([3, 18, 31, 50]), // 65 NOT called yet
    LINE_PATTERNS,
    'MANUAL',
    new Set([3, 18, 31, 50, 65]), // even if client tried to mark 65
  );
  assert.equal(manualUncalledTap.length, 0);

  // Intersection draw: drawing 3 when [18,31,50,65] and [7,12,1,15] are already called completes row-1 AND column-1
  const intersectionDrawn = new Set([18, 31, 50, 65, 7, 12, 1, 15, 3]);
  const simultaneousWins = evaluateCardPatterns(SAMPLE_CARD, intersectionDrawn, LINE_PATTERNS, 'AUTO');
  assert.deepEqual(
    simultaneousWins.map((m) => m.pattern.id),
    ['row-1', 'column-1'],
  );
});
