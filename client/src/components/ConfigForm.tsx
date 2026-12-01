import { useMemo, useState } from 'react';
import { DEFAULT_ROOM_CONFIG, LINE_PATTERNS, PRESET_PATTERNS } from '../../../shared/patterns.ts';
import type { Grid, PatternDefinition, RoomConfig } from '../../../shared/types.ts';
import { customPatternId, normalizePatternName } from '../lib/validation.ts';
import { PatternMini } from './bits.tsx';

const MAX_PATTERNS = 32;
const PRESET_IDS = new Set(PRESET_PATTERNS.map((p) => p.id));
const STAMPS = PRESET_PATTERNS.filter((p) => p.id.startsWith('stamp-'));
const SPECIALS = PRESET_PATTERNS.filter((p) => ['four-corners', 'x-pattern', 'blackout'].includes(p.id));

const GROUPS: { key: string; title: string; hint: string; members: readonly PatternDefinition[]; preview: PatternDefinition }[] = [
  { key: 'lines', title: 'Standard line', hint: 'Any row, column or diagonal (12 patterns)', members: LINE_PATTERNS, preview: LINE_PATTERNS[10]! },
  { key: 'stamps', title: 'Postage stamp', hint: 'Any 2×2 corner block (4 patterns)', members: STAMPS, preview: STAMPS[0]! },
];

export function ConfigForm({ initial = DEFAULT_ROOM_CONFIG, submitLabel, busy, onSubmit, error }: {
  initial?: RoomConfig;
  submitLabel: string;
  busy: boolean;
  onSubmit: (config: RoomConfig) => void;
  error?: string | null;
}) {
  const [cards, setCards] = useState(initial.cardsPerPlayer);
  const [mode, setMode] = useState(initial.daubMode);
  const [lateJoin, setLateJoin] = useState(initial.allowLateJoin);
  const [selected, setSelected] = useState<Map<string, PatternDefinition>>(
    () => new Map(initial.selectedPatterns.map((p) => [p.id, p])),
  );
  const [custom, setCustom] = useState<PatternDefinition[]>(
    () => initial.selectedPatterns.filter((p) => !PRESET_IDS.has(p.id)),
  );
  const [showLines, setShowLines] = useState(false);

  const toggle = (ps: readonly PatternDefinition[], on: boolean) => setSelected((prev) => {
    const next = new Map(prev);
    for (const p of ps) { if (on) next.set(p.id, p); else next.delete(p.id); }
    return next;
  });

  const count = selected.size;
  const tooMany = count > MAX_PATTERNS;
  const config: RoomConfig = useMemo(() => ({
    variant: '75-BALL', cardsPerPlayer: cards, daubMode: mode, allowLateJoin: lateJoin,
    // Keep canonical preset order, then custom patterns.
    selectedPatterns: [...PRESET_PATTERNS, ...custom].filter((p) => selected.has(p.id)),
  }), [cards, mode, lateJoin, selected, custom]);

  return (
    <form
      className="space-y-7"
      onSubmit={(e) => { e.preventDefault(); if (count >= 1 && !tooMany) onSubmit(config); }}
    >
      <fieldset>
        <legend className="label mb-2">Cards per player</legend>
        <div className="flex flex-wrap gap-2">
          {[1, 2, 3, 4, 5, 6].map((n) => (
            <button key={n} type="button" aria-pressed={cards === n} onClick={() => setCards(n)}
              className={`size-12 rounded-2xl font-display text-xl font-bold transition-colors ${cards === n ? 'bg-cream text-ink' : 'bg-ink-3 hover:bg-line'}`}>
              {n}
            </button>
          ))}
        </div>
      </fieldset>

      <fieldset>
        <legend className="label mb-2">Marking</legend>
        <div className="grid gap-2 sm:grid-cols-2">
          {([['AUTO', 'Automatic', 'Called numbers mark themselves and wins are claimed for players.'],
            ['MANUAL', 'Players daub', 'Players tap called numbers and press BINGO themselves.']] as const).map(([v, t, d]) => (
            <button key={v} type="button" aria-pressed={mode === v} onClick={() => setMode(v)}
              className={`rounded-2xl border-2 p-4 text-left transition-colors ${mode === v ? 'border-coral bg-coral/10' : 'border-line bg-ink-3/50 hover:border-cream/30'}`}>
              <div className="font-bold">{t}</div>
              <div className="mt-1 text-sm text-cream/60">{d}</div>
            </button>
          ))}
        </div>
      </fieldset>

      <label className="flex cursor-pointer items-center justify-between gap-4 rounded-2xl bg-ink-3/50 p-4">
        <span>
          <span className="block font-bold">Allow late joining</span>
          <span className="block text-sm text-cream/60">Players can join after the first ball, with the full call history.</span>
        </span>
        <input type="checkbox" className="peer sr-only" checked={lateJoin} onChange={(e) => setLateJoin(e.target.checked)} />
        <span className="relative h-7 w-12 shrink-0 rounded-full bg-line transition-colors peer-checked:bg-ok peer-focus-visible:outline-3 peer-focus-visible:outline-ball-i after:absolute after:top-1 after:left-1 after:size-5 after:rounded-full after:bg-cream after:transition-transform peer-checked:after:translate-x-5" />
      </label>

      <fieldset>
        <div className="mb-2 flex items-baseline justify-between">
          <legend className="label">Winning patterns</legend>
          <span className={`text-sm tabular ${tooMany || count === 0 ? 'text-bad' : 'text-cream/50'}`}>{count} / {MAX_PATTERNS} selected</span>
        </div>
        <div className="grid gap-2 sm:grid-cols-2">
          {GROUPS.map((g) => {
            const on = g.members.filter((p) => selected.has(p.id)).length;
            const all = on === g.members.length;
            return (
              <PatternTile key={g.key} title={g.title} hint={on && !all ? `${on} of ${g.members.length} selected` : g.hint}
                matrix={g.preview.matrix} active={all} partial={on > 0 && !all} onClick={() => toggle(g.members, !all)} />
            );
          })}
          {SPECIALS.map((p) => (
            <PatternTile key={p.id} title={p.name} hint={p.description} matrix={p.matrix}
              active={selected.has(p.id)} onClick={() => toggle([p], !selected.has(p.id))} />
          ))}
          {custom.map((p) => (
            <PatternTile key={p.id} title={p.name} hint="Custom pattern" matrix={p.matrix}
              active={selected.has(p.id)} onClick={() => toggle([p], !selected.has(p.id))}
              onRemove={() => { setCustom((c) => c.filter((x) => x.id !== p.id)); toggle([p], false); }} />
          ))}
        </div>

        <button type="button" className="mt-3 text-sm font-semibold text-cream/60 underline-offset-4 hover:text-cream hover:underline"
          onClick={() => setShowLines((s) => !s)} aria-expanded={showLines}>
          {showLines ? 'Hide individual lines & stamps' : 'Pick individual lines & stamps'}
        </button>
        {showLines && (
          <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4">
            {[...LINE_PATTERNS, ...STAMPS].map((p) => (
              <button key={p.id} type="button" aria-pressed={selected.has(p.id)} onClick={() => toggle([p], !selected.has(p.id))}
                className={`flex items-center gap-2 rounded-xl border p-2 text-left text-sm transition-colors ${selected.has(p.id) ? 'border-coral bg-coral/10' : 'border-line hover:border-cream/30'}`}>
                <PatternMini matrix={p.matrix} size="xs" active={selected.has(p.id)} />
                <span className="leading-tight">{p.name}</span>
              </button>
            ))}
          </div>
        )}

        <CustomPatternEditor
          taken={new Set([...PRESET_IDS, ...custom.map((p) => p.id)])}
          onAdd={(p) => { setCustom((c) => [...c, p]); toggle([p], true); }}
        />
      </fieldset>

      {error && <p className="rounded-2xl bg-bad/15 p-3 text-[#ffb3b5]" role="alert">{error}</p>}
      <button type="submit" className="btn btn-primary btn-lg w-full" disabled={busy || count === 0 || tooMany}>
        {busy ? 'Working…' : submitLabel}
      </button>
    </form>
  );
}

function PatternTile({ title, hint, matrix, active, partial, onClick, onRemove }: {
  title: string; hint: string; matrix: Grid<boolean>; active: boolean; partial?: boolean;
  onClick: () => void; onRemove?: () => void;
}) {
  return (
    <div className={`relative flex items-center gap-3 rounded-2xl border-2 p-3 transition-colors ${active ? 'border-coral bg-coral/10' : partial ? 'border-coral/50' : 'border-line bg-ink-3/40 hover:border-cream/30'}`}>
      <button type="button" aria-pressed={active} onClick={onClick} className="flex flex-1 items-center gap-3 text-left after:absolute after:inset-0">
        <PatternMini matrix={matrix} size="sm" active={active || !!partial} />
        <span>
          <span className="block font-bold leading-tight">{title}</span>
          <span className="block text-xs text-cream/55">{hint}</span>
        </span>
      </button>
      {onRemove && (
        <button type="button" onClick={onRemove} aria-label={`Delete ${title}`}
          className="relative z-10 grid size-8 place-items-center rounded-full text-cream/50 hover:bg-line hover:text-cream">×</button>
      )}
    </div>
  );
}

const EMPTY = (): boolean[][] => Array.from({ length: 5 }, () => Array<boolean>(5).fill(false));

function CustomPatternEditor({ taken, onAdd }: { taken: ReadonlySet<string>; onAdd: (p: PatternDefinition) => void }) {
  const [open, setOpen] = useState(false);
  const [cells, setCells] = useState(EMPTY);
  const [name, setName] = useState('');
  const [err, setErr] = useState<string | null>(null);

  if (!open) {
    return (
      <button type="button" className="btn btn-ghost mt-4 w-full border border-dashed border-line" onClick={() => setOpen(true)}>
        + Draw a custom pattern
      </button>
    );
  }
  const nonCenter = cells.some((row, r) => row.some((on, c) => on && !(r === 2 && c === 2)));
  const add = () => {
    const n = normalizePatternName(name);
    if (!n.ok) { setErr(n.message); return; }
    if (!nonCenter) { setErr('Select at least one square other than FREE.'); return; }
    const matrix = Object.freeze(cells.map((row) => Object.freeze([...row]))) as unknown as Grid<boolean>;
    onAdd({ id: customPatternId(n.value, taken), name: n.value, description: '', matrix });
    setCells(EMPTY()); setName(''); setErr(null); setOpen(false);
  };
  return (
    <div className="mt-4 rounded-2xl border border-line bg-ink-3/40 p-4">
      <div className="label mb-3">Custom pattern — tap squares that must be marked</div>
      <div className="flex flex-col gap-4 sm:flex-row">
        <div className="grid w-48 shrink-0 grid-cols-5 gap-1 self-center">
          {cells.map((row, r) => row.map((on, c) => (
            <button key={`${r}${c}`} type="button" aria-pressed={on} aria-label={`Row ${r + 1} column ${c + 1}`}
              onClick={() => setCells((prev) => prev.map((rr, ri) => rr.map((v, ci) => (ri === r && ci === c ? !v : v))))}
              className={`grid aspect-square place-items-center rounded-md text-[0.55rem] font-bold ${on ? 'bg-coral text-paper' : 'bg-line/60 text-cream/40 hover:bg-line'}`}>
              {r === 2 && c === 2 ? 'FREE' : ''}
            </button>
          )))}
        </div>
        <div className="flex flex-1 flex-col gap-3">
          <label className="block">
            <span className="label">Name</span>
            <input className="field mt-1" value={name} maxLength={120} onChange={(e) => setName(e.target.value)} placeholder="e.g. Letter L" />
          </label>
          {err && <p className="text-sm text-[#ffb3b5]" role="alert">{err}</p>}
          <div className="mt-auto flex gap-2">
            <button type="button" className="btn btn-primary flex-1" onClick={add}>Add pattern</button>
            <button type="button" className="btn btn-ghost" onClick={() => { setOpen(false); setErr(null); }}>Cancel</button>
          </div>
        </div>
      </div>
    </div>
  );
}
