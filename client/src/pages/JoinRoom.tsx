import { useEffect, useMemo, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import type { BingoClaim, RoomSnapshot } from '../../../shared/types.ts';
import { Ball, EmptyBall } from '../components/Ball.tsx';
import { BingoCardView } from '../components/BingoCardView.tsx';
import { ConnectionBadge, PatternMini, RecentCalls, StatusPill, Toasts, Wordmark } from '../components/bits.tsx';
import { errorText, usePlayerPlay, useRoomSession } from '../hooks/useRoomSession.ts';
import { closestToWin, isCellMarked } from '../lib/patternEngine.ts';
import { storage } from '../lib/storage.ts';
import { normalizePlayerName, normalizeRoomCode } from '../lib/validation.ts';
import { Notice } from './HostRoom.tsx';

export function JoinRoom() {
  const params = useParams();
  const code = normalizeRoomCode(params.roomCode ?? '');
  if (!code.ok) {
    return <Notice title="That room code doesn’t look right." body={code.message}
      action={<Link to="/" className="btn btn-primary">Enter a different code</Link>} />;
  }
  return <JoinRoomInner roomCode={code.value} />;
}

function JoinRoomInner({ roomCode }: { roomCode: string }) {
  const session = useRoomSession('PLAYER', roomCode);
  const { snapshot, status, lost, needsJoin, toasts, dismiss } = session;

  useEffect(() => { document.title = `Room ${roomCode} — Bingo Bonanza`; }, [roomCode]);

  let body: React.ReactNode;
  if (lost) {
    body = <Notice title={lost === 'TOKEN_REVOKED' ? 'You were removed from this room.' : 'This room has ended.'}
      body="Rooms expire 24 hours after they’re created. Ask the host for a new code."
      action={<Link to="/" className="btn btn-primary">Join another room</Link>} />;
  } else if (needsJoin && !snapshot) {
    body = <JoinForm roomCode={roomCode} join={session.join} />;
  } else if (!snapshot || snapshot.role !== 'PLAYER') {
    body = <Notice title="Getting your cards…" body={status === 'reconnecting' ? 'Trying to reach the game server.' : 'Hang tight.'} spinner />;
  } else {
    body = <Play session={session} snapshot={snapshot} roomCode={roomCode} />;
  }
  return <>{body}<Toasts toasts={toasts} dismiss={dismiss} /></>;
}

function JoinForm({ roomCode, join }: { roomCode: string; join: ReturnType<typeof useRoomSession>['join'] }) {
  const [name, setName] = useState(() => storage.getLastName());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <main className="mx-auto flex min-h-dvh max-w-md flex-col justify-center px-4 py-10">
      <div className="mb-8 text-center">
        <Wordmark small />
        <div className="mt-6 label">Joining room</div>
        <div className="font-display text-4xl font-extrabold tracking-[0.2em]">{roomCode}</div>
      </div>
      <form
        className="panel space-y-4"
        onSubmit={async (e) => {
          e.preventDefault();
          const n = normalizePlayerName(name);
          if (!n.ok) { setError(n.message); return; }
          setBusy(true); setError(null);
          const res = await join(n.value);
          setBusy(false);
          if (!res.ok) setError(errorText(res.error));
        }}
      >
        <label className="block">
          <span className="label">Your name</span>
          <input className="field mt-2" value={name} onChange={(e) => { setName(e.target.value); setError(null); }}
            placeholder="What should we call you?" autoComplete="nickname" enterKeyHint="go" maxLength={64} autoFocus />
        </label>
        {error && <p className="rounded-2xl bg-bad/15 p-3 text-[#ffb3b5]" role="alert">{error}</p>}
        <button type="submit" className="btn btn-primary btn-lg w-full" disabled={busy}>{busy ? 'Joining…' : 'Get my cards'}</button>
        <p className="text-center text-xs text-cream/45">Your name is shown to the host and on the claims list.</p>
      </form>
    </main>
  );
}

function Play({ session, snapshot, roomCode }: {
  session: ReturnType<typeof useRoomSession>; snapshot: Extract<RoomSnapshot, { role: 'PLAYER' }>; roomCode: string;
}) {
  const { room, cards, claims, playerId } = snapshot;
  const play = usePlayerPlay(session, roomCode);
  const drawn = useMemo(() => new Set(room.drawnNumbers), [room.drawnNumbers]);
  const me = room.players[playerId];
  const mode = 'MANUAL' as const; // players always mark their own cards
  const active = room.status === 'IN_PROGRESS' || room.status === 'PAUSED';
  const winningCards = new Set(play.candidates.map((c) => c.cardId));
  const won = claims.some((c) => c.decision === 'ACCEPTED');

  return (
    <div className="mx-auto max-w-5xl px-4 pt-4 pb-36">
      <header className="mb-4 flex flex-wrap items-center gap-x-3 gap-y-2">
        <Wordmark small />
        <StatusPill status={room.status} />
        <div className="ml-auto flex items-center gap-2"><ConnectionBadge status={session.status} /></div>
      </header>
      <div className="mb-4 flex items-baseline justify-between text-sm text-cream/60">
        <span>Playing as <span className="font-bold text-cream">{me?.name ?? 'you'}</span></span>
        <span className="tracking-widest">{roomCode}</span>
      </div>

      <StatusBanner snapshot={snapshot} won={won} />

      {room.status !== 'LOBBY' && (
        <section className="panel mb-5 flex items-center gap-4 sm:gap-6" aria-live="polite">
          {room.currentNumber !== null
            ? <Ball key={room.currentNumber} n={room.currentNumber} size="lg" animate />
            : <EmptyBall size="lg" label="First ball coming" />}
          <div className="min-w-0">
            <div className="label">{room.status === 'ENDED' ? 'Last call' : 'Now calling'}</div>
            <div className="mb-2 tabular text-sm text-cream/55">{room.drawnNumbers.length} of 75 called</div>
            <RecentCalls drawn={room.drawnNumbers} count={4} />
          </div>
        </section>
      )}

      {active && (
        <p className="mb-4 text-sm text-cream/60">Find each called number on your cards and tap it to daub it. Only daubed numbers count — complete a pattern, then press BINGO!</p>
      )}

      <div className={`grid gap-5 ${cards.length > 1 ? 'sm:grid-cols-2 lg:grid-cols-3' : 'mx-auto max-w-md'}`}>
        {cards.map((card, i) => {
          const daubs = play.daubs.get(card.cardId) ?? new Set<number>();
          const toGo = closestToWin(card, drawn, room.config.selectedPatterns, mode, daubs);
          const cardClaims = claims.filter((c) => c.cardId === card.cardId);
          return (
            <BingoCardView
              key={card.cardId}
              grid={card.grid}
              label={`Card ${i + 1}`}
              compact={cards.length > 2}
              glow={winningCards.has(card.cardId)}
              hideCalled
              cellState={(v, r, c) => ({
                called: r === 2 && c === 2 ? true : v !== null && drawn.has(v),
                marked: isCellMarked(v, r, c, drawn, mode, daubs),
              })}
              {...(active ? { onCellTap: (n: number) => play.toggleDaub(card.cardId, n) } : {})}
              footer={
                <div className="flex items-center justify-between gap-2 text-ink/70">
                  <span className="font-semibold">Card {i + 1}</span>
                  <span>
                    {cardClaims.length > 0 ? <ClaimBadges claims={cardClaims} />
                      : active && toGo === 1 ? <span className="font-bold text-coral-deep">1 to go!</span>
                      : active && Number.isFinite(toGo) && toGo > 0 ? `${toGo} to go` : null}
                  </span>
                </div>
              }
            />
          );
        })}
      </div>

      <section className="mt-8">
        <h2 className="label mb-2">Winning patterns</h2>
        <div className="flex flex-wrap gap-2">
          {room.config.selectedPatterns.map((p) => (
            <span key={p.id} className="chip text-sm"><PatternMini matrix={p.matrix} size="xs" />{p.name}</span>
          ))}
        </div>
      </section>

      {active && play.candidates.length > 0 && (
        <div className="fixed inset-x-0 bottom-0 z-40 bg-gradient-to-t from-ink via-ink/95 to-transparent px-4 pt-8 pb-[max(1rem,env(safe-area-inset-bottom))]">
          <div className="mx-auto flex max-w-md flex-col gap-2">
            {play.candidates.slice(0, 3).map((c) => {
              const idx = cards.findIndex((x) => x.cardId === c.cardId);
              return (
                <button key={c.key} type="button" className="btn btn-primary btn-lg anim-pulse w-full text-xl" disabled={play.pending(c.key)}
                  onClick={() => play.claim(c)}>
                  {play.pending(c.key) ? 'Sending…' : `BINGO! ${c.patternName}${cards.length > 1 ? ` · card ${idx + 1}` : ''}`}
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

function StatusBanner({ snapshot, won }: { snapshot: Extract<RoomSnapshot, { role: 'PLAYER' }>; won: boolean }) {
  const { room } = snapshot;
  const count = Object.keys(room.players).length;
  if (won) {
    return <Banner tone="good" title="You’re a winner! 🎉" body="The host accepted your BINGO." />;
  }
  switch (room.status) {
    case 'LOBBY':
      return <Banner tone="info" title="You’re in!" body={`Waiting for the host to start. ${count} player${count === 1 ? '' : 's'} here so far.`} />;
    case 'PAUSED':
      return <Banner tone="warn" title="Game paused" body="The host paused the game. Hang on." />;
    case 'ENDED':
      return <Banner tone="info" title="Game over" body="Thanks for playing! Ask the host for the next room code." />;
    default:
      return null;
  }
}

function Banner({ tone, title, body }: { tone: 'info' | 'warn' | 'good'; title: string; body: string }) {
  const cls = tone === 'good' ? 'bg-ok/20 border-ok/50' : tone === 'warn' ? 'bg-warn/15 border-warn/50' : 'bg-ball-g/15 border-ball-g/40';
  return (
    <div className={`mb-5 rounded-3xl border-2 p-4 ${cls}`} role="status">
      <div className="font-display text-xl font-extrabold">{title}</div>
      <div className="text-cream/70">{body}</div>
    </div>
  );
}

function ClaimBadges({ claims }: { claims: readonly BingoClaim[] }) {
  return (
    <span className="flex flex-wrap justify-end gap-1">
      {claims.map((c) => (
        <span key={c.claimId} className={`rounded-full px-2 py-0.5 text-xs font-bold ${
          c.decision === 'ACCEPTED' ? 'bg-ok text-paper' : c.decision === 'REJECTED' ? 'bg-bad/80 text-paper' : 'bg-ball-i text-ink'}`}>
          {c.patternName}: {c.decision === 'PENDING' ? 'checking' : c.decision === 'ACCEPTED' ? 'winner' : 'rejected'}
        </span>
      ))}
    </span>
  );
}
