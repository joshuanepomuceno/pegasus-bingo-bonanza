import assert from 'node:assert/strict';
import test from 'node:test';
import { DEFAULT_ROOM_CONFIG, LINE_PATTERNS, PRESET_PATTERNS } from '../../shared/patterns.ts';
import {
  matrixKey,
  validatePatternDefinition,
  validateRoomConfig,
} from './helpers/specOracle.ts';

test('presets have distinct IDs, distinct matrices, and valid nonempty 5x5 matrices', () => {
  assert.equal(PRESET_PATTERNS.length, 19);
  assert.equal(new Set(PRESET_PATTERNS.map((p) => p.id)).size, 19);
  assert.equal(new Set(PRESET_PATTERNS.map((p) => matrixKey(p.matrix))).size, 19);

  for (const p of PRESET_PATTERNS) {
    assert.equal(p.matrix.length, 5);
    assert.ok(p.matrix.every((row) => row.length === 5 && row.every((v) => typeof v === 'boolean')));
    assert.ok(p.matrix.flat().some((v, i) => v && i !== 12), `${p.id} must require at least one non-center cell`);
    assert.ok(!p.id.startsWith('custom-'), `${p.id} must not collide with custom- prefix`);
    assert.deepEqual(validatePatternDefinition(p), { ok: true });
  }
});

test('standard lines represent all rows, columns and diagonals separately', () => {
  assert.equal(LINE_PATTERNS.length, 12);
  const expected = [
    ...Array.from({ length: 5 }, (_, r) => Array.from({ length: 5 }, (_, c) => r * 5 + c)),
    ...Array.from({ length: 5 }, (_, c) => Array.from({ length: 5 }, (_, r) => r * 5 + c)),
    [0, 6, 12, 18, 24],
    [4, 8, 12, 16, 20],
  ];
  assert.deepEqual(
    LINE_PATTERNS.map((p) => p.matrix.flat().flatMap((v, i) => (v ? [i] : []))),
    expected,
  );
});

test('special patterns have the intended winning cells and center-cell semantics', () => {
  const cells = (id: string) =>
    PRESET_PATTERNS.find((p) => p.id === id)?.matrix.flat().flatMap((v, i) => (v ? [i] : []));

  assert.deepEqual(cells('four-corners'), [0, 4, 20, 24]);
  assert.deepEqual(cells('x-pattern'), [0, 4, 6, 8, 12, 16, 18, 20, 24]);
  assert.deepEqual(cells('blackout'), Array.from({ length: 25 }, (_, i) => i));
  assert.deepEqual(cells('stamp-top-left'), [0, 1, 5, 6]);
  assert.deepEqual(cells('stamp-top-right'), [3, 4, 8, 9]);
  assert.deepEqual(cells('stamp-bottom-left'), [15, 16, 20, 21]);
  assert.deepEqual(cells('stamp-bottom-right'), [18, 19, 23, 24]);

  const presetsUsingFreeCenter = PRESET_PATTERNS.filter((p) => p.matrix[2][2]).map((p) => p.id);
  assert.deepEqual(presetsUsingFreeCenter, [
    'row-3',
    'column-3',
    'diagonal-down',
    'diagonal-up',
    'blackout',
    'x-pattern',
  ]);
});

test('preset patterns and default room config are deeply frozen and contract-valid', () => {
  assert.ok(Object.isFrozen(LINE_PATTERNS));
  assert.ok(Object.isFrozen(PRESET_PATTERNS));
  assert.ok(Object.isFrozen(DEFAULT_ROOM_CONFIG));
  assert.deepEqual(validateRoomConfig(DEFAULT_ROOM_CONFIG), { ok: true });
  assert.equal(DEFAULT_ROOM_CONFIG.variant, '75-BALL');
  assert.equal(DEFAULT_ROOM_CONFIG.cardsPerPlayer, 1);
  assert.equal(DEFAULT_ROOM_CONFIG.allowLateJoin, false);
  assert.equal(DEFAULT_ROOM_CONFIG.daubMode, 'MANUAL');
  assert.equal(DEFAULT_ROOM_CONFIG.selectedPatterns, LINE_PATTERNS);

  for (const p of PRESET_PATTERNS) {
    assert.ok(Object.isFrozen(p), `${p.id} object must be frozen`);
    assert.ok(Object.isFrozen(p.matrix), `${p.id} outer matrix must be frozen`);
    for (const row of p.matrix) {
      assert.ok(Object.isFrozen(row), `${p.id} matrix row must be frozen`);
    }
  }
});
