const ROWS = [
  ['B', 'text-ball-b', 'bg-ball-b'],
  ['I', 'text-ball-i', 'bg-ball-i'],
  ['N', 'text-ball-n', 'bg-ball-n'],
  ['G', 'text-ball-g', 'bg-ball-g'],
  ['O', 'text-ball-o', 'bg-ball-o'],
] as const;

/** Master 1–75 board. */
export function CallBoard({ drawn, current }: { drawn: readonly number[]; current: number | null }) {
  const called = new Set(drawn);
  return (
    <div className="space-y-1.5" role="table" aria-label={`Call board, ${drawn.length} of 75 called`}>
      {ROWS.map(([letter, text, bg], r) => (
        <div key={letter} className="flex items-center gap-1.5" role="row">
          <div className={`w-7 shrink-0 text-center font-display text-xl font-extrabold ${text}`} role="rowheader">{letter}</div>
          <div className="grid flex-1 grid-cols-15 gap-1">
            {Array.from({ length: 15 }, (_, i) => {
              const n = r * 15 + i + 1;
              const on = called.has(n);
              return (
                <div
                  key={n}
                  role="cell"
                  aria-label={`${letter} ${n}${on ? ' called' : ''}`}
                  className={`grid aspect-square place-items-center rounded-md text-[0.7rem] font-bold tabular sm:text-sm ${
                    on ? `${bg} text-paper` : 'bg-ink-3/70 text-cream/30'} ${n === current ? 'ring-2 ring-cream ring-offset-2 ring-offset-ink-2' : ''}`}
                >
                  {n}
                </div>
              );
            })}
          </div>
        </div>
      ))}
    </div>
  );
}
