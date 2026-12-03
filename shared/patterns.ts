import type { Grid, PatternDefinition, RoomConfig } from './types.ts';

function pattern(id: string, name: string, indices: readonly number[]): PatternDefinition {
  const cells = new Set(indices);
  const matrix = Array.from({ length: 5 }, (_, row) =>
    Object.freeze(Array.from({ length: 5 }, (_, col) => cells.has(row * 5 + col))));
  return Object.freeze({ id, name, description: `Complete ${name.toLowerCase()}.`,
    matrix: Object.freeze(matrix) as unknown as Grid<boolean> });
}
export const LINE_PATTERNS: readonly PatternDefinition[] = Object.freeze([
  ...Array.from({ length: 5 }, (_, r) => pattern(`row-${r + 1}`, `Row ${r + 1}`, Array.from({ length: 5 }, (_, c) => r * 5 + c))),
  ...Array.from({ length: 5 }, (_, c) => pattern(`column-${c + 1}`, `Column ${c + 1}`, Array.from({ length: 5 }, (_, r) => r * 5 + c))),
  pattern('diagonal-down', 'Diagonal down', [0, 6, 12, 18, 24]),
  pattern('diagonal-up', 'Diagonal up', [4, 8, 12, 16, 20]),
]);
export const PRESET_PATTERNS: readonly PatternDefinition[] = Object.freeze([
  ...LINE_PATTERNS,
  pattern('four-corners', 'Four corners', [0, 4, 20, 24]),
  pattern('blackout', 'Blackout', Array.from({ length: 25 }, (_, i) => i)),
  pattern('x-pattern', 'X pattern', [0, 4, 6, 8, 12, 16, 18, 20, 24]),
  pattern('stamp-top-left', 'Top-left postage stamp', [0, 1, 5, 6]),
  pattern('stamp-top-right', 'Top-right postage stamp', [3, 4, 8, 9]),
  pattern('stamp-bottom-left', 'Bottom-left postage stamp', [15, 16, 20, 21]),
  pattern('stamp-bottom-right', 'Bottom-right postage stamp', [18, 19, 23, 24]),
]);
export const DEFAULT_ROOM_CONFIG: RoomConfig = Object.freeze({
  variant: '75-BALL', cardsPerPlayer: 1, selectedPatterns: LINE_PATTERNS,
  allowLateJoin: false, daubMode: 'MANUAL',
});
