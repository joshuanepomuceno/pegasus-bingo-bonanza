import { ballLetter } from '../lib/patternEngine.ts';

const BALL_BG: Record<ReturnType<typeof ballLetter>, string> = {
  B: 'bg-ball-b', I: 'bg-ball-i', N: 'bg-ball-n', G: 'bg-ball-g', O: 'bg-ball-o',
};

const SIZES = {
  sm: 'size-10 text-sm',
  md: 'size-14 text-lg',
  lg: 'size-28 text-4xl',
  xl: 'size-44 text-6xl sm:size-56 sm:text-7xl',
} as const;

export function Ball({ n, size = 'md', animate = false }: { n: number; size?: keyof typeof SIZES; animate?: boolean }) {
  const letter = ballLetter(n);
  return (
    <div
      className={`${SIZES[size]} ${BALL_BG[letter]} ${animate ? 'anim-ball' : ''} relative grid shrink-0 place-items-center rounded-full shadow-[inset_0_-6px_0_rgb(0_0_0/0.18),0_6px_18px_rgb(0_0_0/0.35)]`}
      role="img"
      aria-label={`${letter} ${n}`}
    >
      <div className="grid size-[68%] place-items-center rounded-full bg-paper text-ink shadow-[inset_0_2px_4px_rgb(0_0_0/0.15)]">
        <div className="text-center leading-none">
          <div className="text-[0.42em] font-bold opacity-60">{letter}</div>
          <div className="font-display font-extrabold tabular">{n}</div>
        </div>
      </div>
    </div>
  );
}

export function EmptyBall({ size = 'md', label = 'No calls yet' }: { size?: keyof typeof SIZES; label?: string }) {
  return (
    <div className={`${SIZES[size]} grid place-items-center rounded-full border-2 border-dashed border-line text-center`}>
      <span className="px-4 text-[0.28em] font-semibold text-cream/50">{label}</span>
    </div>
  );
}
