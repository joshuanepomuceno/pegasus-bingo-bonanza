import type { Coordinate, Grid } from '../../../shared/types.ts';
import { isFree } from '../lib/patternEngine.ts';

const LETTERS = ['B', 'I', 'N', 'G', 'O'] as const;
const LETTER_BG = ['bg-ball-b', 'bg-ball-i', 'bg-ball-n', 'bg-ball-g', 'bg-ball-o'] as const;

export interface CellState {
  marked: boolean;
  called: boolean;
  /** e.g. part of a claim's matched pattern */
  highlight?: boolean;
  /** called after the claim was made (inspector) */
  late?: boolean;
}

export function BingoCardView(props: {
  grid: Grid<number | null>;
  cellState: (value: number | null, row: number, col: number) => CellState;
  onCellTap?: (value: number) => void;
  label?: string;
  footer?: React.ReactNode;
  glow?: boolean;
  compact?: boolean;
  /** Player view: called cells look like any other cell and every number is tappable,
   *  so players have to search their cards for each call. */
  hideCalled?: boolean;
}) {
  const { grid, cellState, onCellTap, label, footer, glow, compact, hideCalled } = props;
  return (
    <section
      className={`rounded-[1.75rem] bg-paper p-2.5 text-ink shadow-[0_12px_40px_rgb(0_0_0/0.35)] sm:p-3 ${glow ? 'ring-4 ring-ball-i anim-pulse' : ''}`}
      aria-label={label ?? 'Bingo card'}
    >
      <div className="grid grid-cols-5 gap-1.5">
        {LETTERS.map((l, i) => (
          <div key={l} className={`${LETTER_BG[i]} rounded-xl py-1 text-center font-display font-extrabold text-paper ${compact ? 'text-base' : 'text-xl'}`}>
            {l}
          </div>
        ))}
        {grid.map((row, r) =>
          row.map((value, c) => {
            const free = isFree(r, c);
            const s = cellState(value, r, c);
            const tappable = !!onCellTap && value !== null && (hideCalled || s.called);
            const showCalled = s.called && !hideCalled;
            const content = free ? (
              <span className={`font-display font-extrabold tracking-tight ${compact ? 'text-[0.6rem]' : 'text-xs sm:text-sm'}`}>FREE</span>
            ) : (
              <span className={`font-display font-bold tabular ${compact ? 'text-base' : 'text-xl sm:text-2xl'}`}>{value}</span>
            );
            const cls = [
              'relative grid aspect-square place-items-center rounded-xl transition-colors',
              s.highlight ? 'ring-[3px] ring-ball-g ring-inset' : '',
              free ? 'bg-paper-2' : showCalled ? 'bg-paper-2' : 'bg-paper',
              tappable ? 'cursor-pointer hover:bg-[#ecdcbd]' : '',
            ].join(' ');
            const stamp = s.marked && (
              <span
                aria-hidden
                className={`anim-daub pointer-events-none absolute inset-[9%] rounded-full ${s.late ? 'bg-ball-i/55' : 'bg-coral/70'} mix-blend-multiply`}
              />
            );
            const a11y = free ? 'Free space' : `${value}${s.marked ? ', marked' : showCalled ? ', called, not marked' : ''}`;
            return tappable ? (
              <button key={`${r}-${c}`} type="button" className={cls} aria-pressed={s.marked} aria-label={a11y}
                onClick={() => onCellTap!(value!)}>
                {content}{stamp}
              </button>
            ) : (
              <div key={`${r}-${c}`} className={cls} aria-label={a11y}>{content}{stamp}</div>
            );
          }),
        )}
      </div>
      {footer && <div className="px-1 pt-2 text-sm">{footer}</div>}
    </section>
  );
}

export function coordSet(coords: readonly Coordinate[]): Set<string> {
  return new Set(coords.map(([r, c]) => `${r},${c}`));
}
