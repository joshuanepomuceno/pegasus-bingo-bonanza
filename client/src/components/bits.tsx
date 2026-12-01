import { useEffect, useRef, useState } from 'react';
import QRCode from 'qrcode';
import type { Grid, RoomStatus } from '../../../shared/types.ts';
import type { ConnStatus } from '../lib/connection.ts';
import { Ball } from './Ball.tsx';

export function PatternMini({ matrix, size = 'sm', active = true }: { matrix: Grid<boolean>; size?: 'xs' | 'sm' | 'md'; active?: boolean }) {
  const dim = size === 'xs' ? 'size-1.5 gap-px' : size === 'sm' ? 'size-2.5 gap-0.5' : 'size-4 gap-1';
  const [cell, gap] = dim.split(' ');
  return (
    <div className={`grid shrink-0 grid-cols-5 ${gap}`} aria-hidden>
      {matrix.flatMap((row, r) => row.map((on, c) => (
        <span key={`${r}${c}`} className={`${cell} rounded-[2px] ${on ? (active ? 'bg-coral' : 'bg-cream/70') : r === 2 && c === 2 ? 'bg-cream/25' : 'bg-cream/10'}`} />
      )))}
    </div>
  );
}

const CONN_LABEL: Record<ConnStatus, [string, string]> = {
  idle: ['Offline', 'bg-cream/30'],
  connecting: ['Connecting…', 'bg-warn'],
  hydrating: ['Syncing…', 'bg-warn'],
  live: ['Live', 'bg-ok'],
  reconnecting: ['Reconnecting…', 'bg-warn'],
  closed: ['Disconnected', 'bg-bad'],
};

export function ConnectionBadge({ status }: { status: ConnStatus }) {
  const [label, dot] = CONN_LABEL[status];
  return (
    <span className="chip text-xs" role="status" aria-live="polite">
      <span className={`size-2 rounded-full ${dot} ${status === 'live' ? '' : 'animate-pulse'}`} />
      {label}
    </span>
  );
}

const STATUS_LABEL: Record<RoomStatus, [string, string]> = {
  LOBBY: ['Lobby', 'bg-ball-g/25 text-[#9cc1ff]'],
  IN_PROGRESS: ['Playing', 'bg-ok/25 text-[#8fe0b3]'],
  PAUSED: ['Paused', 'bg-warn/25 text-[#ffd48a]'],
  ENDED: ['Ended', 'bg-cream/15 text-cream/70'],
};

export function StatusPill({ status }: { status: RoomStatus }) {
  const [label, cls] = STATUS_LABEL[status];
  return <span className={`rounded-full px-3 py-1 text-xs font-bold uppercase tracking-wider ${cls}`}>{label}</span>;
}

export function Modal({ open, onClose, title, children, wide }: {
  open: boolean; onClose: () => void; title: string; children: React.ReactNode; wide?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal();
    if (!open && d.open) d.close();
  }, [open]);
  return (
    <dialog
      ref={ref}
      onClose={onClose}
      onClick={(e) => { if (e.target === ref.current) onClose(); }}
      className={`m-auto w-[calc(100%-2rem)] ${wide ? 'max-w-3xl' : 'max-w-lg'} rounded-3xl border border-line bg-ink-2 p-0 text-cream backdrop:bg-black/70 backdrop:backdrop-blur-sm`}
    >
      {open && (
        <div className="max-h-[85dvh] overflow-y-auto p-5 sm:p-6">
          <div className="mb-4 flex items-start justify-between gap-4">
            <h2 className="font-display text-2xl font-extrabold">{title}</h2>
            <button type="button" className="btn btn-ghost size-10 p-0 text-xl" onClick={onClose} aria-label="Close">×</button>
          </div>
          {children}
        </div>
      )}
    </dialog>
  );
}

export interface Toast { id: number; text: string; tone: 'info' | 'good' | 'bad' }

export function Toasts({ toasts, dismiss }: { toasts: readonly Toast[]; dismiss: (id: number) => void }) {
  useEffect(() => {
    if (!toasts.length) return;
    const timers = toasts.map((t) => setTimeout(() => dismiss(t.id), t.tone === 'bad' ? 7000 : 4500));
    return () => timers.forEach(clearTimeout);
  }, [toasts, dismiss]);
  return (
    <div className="pointer-events-none fixed inset-x-0 bottom-4 z-50 flex flex-col items-center gap-2 px-4" aria-live="polite">
      {toasts.map((t) => (
        <button
          key={t.id}
          type="button"
          onClick={() => dismiss(t.id)}
          className={`anim-toast pointer-events-auto max-w-md rounded-2xl px-4 py-3 text-left font-medium shadow-xl ${
            t.tone === 'good' ? 'bg-ok text-paper' : t.tone === 'bad' ? 'bg-bad text-paper' : 'bg-cream text-ink'}`}
        >
          {t.text}
        </button>
      ))}
    </div>
  );
}

export function QrCode({ value, className = '' }: { value: string; className?: string }) {
  const [svg, setSvg] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    QRCode.toString(value, { type: 'svg', margin: 1, errorCorrectionLevel: 'M', color: { dark: '#16111f', light: '#fffaf0' } })
      .then((s) => { if (alive) setSvg(s); })
      .catch(() => { if (alive) setSvg(null); });
    return () => { alive = false; };
  }, [value]);
  return (
    <div
      className={`aspect-square overflow-hidden rounded-2xl bg-paper p-2 [&>svg]:size-full ${className}`}
      role="img"
      aria-label={`QR code for ${value}`}
      // SVG is generated locally by the qrcode library from the join URL; no markup from the network.
      dangerouslySetInnerHTML={svg ? { __html: svg } : undefined}
    />
  );
}

export function CopyButton({ text, label = 'Copy link' }: { text: string; label?: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      className="btn btn-ghost text-sm"
      onClick={async () => {
        try { await navigator.clipboard.writeText(text); setDone(true); setTimeout(() => setDone(false), 1500); } catch { /* unsupported */ }
      }}
    >
      {done ? 'Copied ✓' : label}
    </button>
  );
}

export function RecentCalls({ drawn, count = 5 }: { drawn: readonly number[]; count?: number }) {
  const recent = drawn.slice(-count - 1, -1).reverse();
  if (!recent.length) return null;
  return (
    <div className="flex items-center gap-2" aria-label="Previous calls">
      {recent.map((n, i) => (
        <div key={n} style={{ opacity: 1 - i * 0.14 }}><Ball n={n} size="sm" /></div>
      ))}
    </div>
  );
}

export function useNow(intervalMs: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(t);
  }, [intervalMs]);
  return now;
}

export function expiresLabel(expiresAt: number, now: number): string {
  const ms = expiresAt - now;
  if (ms <= 0) return 'Expired';
  const h = Math.floor(ms / 3_600_000);
  const m = Math.floor((ms % 3_600_000) / 60_000);
  return h > 0 ? `Expires in ${h}h ${m}m` : `Expires in ${m}m`;
}

export function Wordmark({ small }: { small?: boolean }) {
  return (
    <span className={`font-display font-extrabold tracking-tight ${small ? 'text-xl' : 'text-5xl sm:text-7xl'}`}>
      Bingo<span className="text-coral"> Bonanza</span>
    </span>
  );
}
