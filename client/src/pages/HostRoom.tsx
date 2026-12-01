import { useEffect, useMemo, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import type { BingoClaim, PlayerSummary, RoomSnapshot } from '../../../shared/types.ts';
import { Ball, EmptyBall } from '../components/Ball.tsx';
import { BingoCardView, coordSet } from '../components/BingoCardView.tsx';
import { CallBoard } from '../components/CallBoard.tsx';
import { ConfigForm } from '../components/ConfigForm.tsx';
import {
  ConnectionBadge, CopyButton, Modal, PatternMini, QrCode, RecentCalls, StatusPill, Toasts, Wordmark,
  expiresLabel, useNow,
} from '../components/bits.tsx';
import { useGmActions, useRoomSession } from '../hooks/useRoomSession.ts';
import { storage } from '../lib/storage.ts';
import { normalizeRoomCode, safeJoinUrl } from '../lib/validation.ts';

export function HostRoom() {
  const params = useParams();
  const code = normalizeRoomCode(params.roomCode ?? '');
  if (!code.ok) return <Notice title="That room code doesn’t look right." body={code.message} />;
  return <HostRoomInner roomCode={code.value} />;
}

function HostRoomInner({ roomCode }: { roomCode: string }) {
  const session = useRoomSession('GM', roomCode);
  const gm = useGmActions(session, roomCode);
  const { snapshot, status, lost, needsJoin, toasts, dismiss } = session;
  const now = useNow(30_000);

  useEffect(() => { document.title = `Host · ${roomCode} — Bingo Bonanza`; }, [roomCode]);

  if (needsJoin) {
    return (
      <Notice title="This browser isn’t hosting that room."
        body={`Host credentials for ${roomCode} aren’t saved here. Hosts can only manage a room from the browser that created it.`}
        action={<div className="flex flex-wrap justify-center gap-2"><Link to="/" className="btn btn-primary">Host a new game</Link><Link to={`/join/${roomCode}`} className="btn btn-ghost">Join as a player</Link></div>} />
    );
  }
  if (lost) {
    return <Notice title={lost === 'ROOM_EXPIRED' || lost === 'ROOM_NOT_FOUND' ? 'This room has expired.' : 'Your host session ended.'}
      body="Rooms last 24 hours. Create a new room to play again."
      action={<Link to="/" className="btn btn-primary">Host a new game</Link>} />;
  }
  if (!snapshot || snapshot.role !== 'GM') {
    return <Notice title="Connecting to your room…" body={status === 'reconnecting' ? 'Trying to reach the game server.' : 'Hang tight.'} spinner />;
  }

  const { room } = snapshot;
  const joinUrl = safeJoinUrl(storage.getJoinUrl(roomCode), window.location.origin, roomCode);
  const expired = room.expiresAt <= now;

  return (
    <div className="mx-auto max-w-[1500px] px-4 pt-4 pb-16 sm:px-6">
      <header className="mb-5 flex flex-wrap items-center gap-x-4 gap-y-2">
        <Link to="/" aria-label="Bingo Bonanza home"><Wordmark small /></Link>
        <div className="flex items-center gap-2">
          <span className="label">Room</span>
          <span className="font-display text-xl font-extrabold tracking-[0.18em]">{roomCode}</span>
        </div>
        <StatusPill status={room.status} />
        <div className="ml-auto flex items-center gap-3 text-sm text-cream/50">
          <span className={expired ? 'text-bad' : ''}>{expiresLabel(room.expiresAt, now)}</span>
          <ConnectionBadge status={status} />
        </div>
      </header>

      {room.status === 'LOBBY'
        ? <Lobby snapshot={snapshot} joinUrl={joinUrl} gm={gm} />
        : <Game snapshot={snapshot} joinUrl={joinUrl} gm={gm} />}
      <Toasts toasts={toasts} dismiss={dismiss} />
    </div>
  );
}

type Gm = ReturnType<typeof useGmActions>;

function Lobby({ snapshot, joinUrl, gm }: { snapshot: RoomSnapshot; joinUrl: string; gm: Gm }) {
  const { room } = snapshot;
  const players = Object.values(room.players);
  const [editing, setEditing] = useState(false);
  const [confirmEnd, setConfirmEnd] = useState(false);
  return (
    <div className="grid gap-6 lg:grid-cols-[minmax(0,1.1fr)_minmax(0,1fr)]">
      <section className="panel flex flex-col items-center gap-5 py-8 text-center sm:py-10">
        <h1 className="font-display text-3xl font-extrabold sm:text-4xl">Scan to join</h1>
        <QrCode value={joinUrl} className="w-full max-w-[22rem]" />
        <div>
          <div className="label">or go to</div>
          <div className="mt-1 break-all font-semibold text-cream/80">{joinUrl.replace(/^https?:\/\//, '')}</div>
          <div className="mt-3 font-display text-4xl font-extrabold tracking-[0.25em] sm:text-5xl">{room.roomCode}</div>
        </div>
        <CopyButton text={joinUrl} />
      </section>

      <div className="space-y-6">
        <section className="panel">
          <div className="flex items-baseline justify-between">
            <h2 className="font-display text-2xl font-extrabold">Players</h2>
            <span className="tabular text-cream/50">{players.length} / 100</span>
          </div>
          <PlayerList players={players} empty="Waiting for the first player to scan in…" />
        </section>

        <section className="panel space-y-4">
          <h2 className="font-display text-2xl font-extrabold">Game settings</h2>
          <SettingsSummary snapshot={snapshot} />
          {players.length === 0
            ? <button type="button" className="btn btn-ghost text-sm" onClick={() => setEditing(true)}>Edit settings</button>
            : <p className="text-sm text-cream/45">Settings are locked once a player has joined.</p>}
        </section>

        <div className="flex flex-wrap gap-3">
          <button type="button" className="btn btn-primary btn-lg flex-1" disabled={players.length === 0 || !!gm.busy}
            onClick={() => void gm.start()}>
            {players.length === 0 ? 'Start game (needs a player)' : gm.busy === 'GAME_START' ? 'Starting…' : 'Start game'}
          </button>
          <button type="button" className="btn btn-ghost" onClick={() => setConfirmEnd(true)}>Close room</button>
        </div>
      </div>

      <Modal open={editing} onClose={() => setEditing(false)} title="Edit settings" wide>
        <ConfigForm initial={room.config} submitLabel="Save settings" busy={gm.busy === 'ROOM_CONFIGURE'}
          onSubmit={async (c) => { if (await gm.configure(c)) setEditing(false); }} />
      </Modal>
      <ConfirmEnd open={confirmEnd} onClose={() => setConfirmEnd(false)} gm={gm} />
    </div>
  );
}

function Game({ snapshot, joinUrl, gm }: { snapshot: RoomSnapshot; joinUrl: string; gm: Gm }) {
  const { room, claims } = snapshot;
  const [inspect, setInspect] = useState<string | null>(null);
  const [confirmEnd, setConfirmEnd] = useState(false);
  const playing = room.status === 'IN_PROGRESS';
  const ended = room.status === 'ENDED';
  const exhausted = room.drawnNumbers.length >= 75;
  const pending = claims.filter((c) => c.decision === 'PENDING');
  const inspected = claims.find((c) => c.claimId === inspect) ?? null;
  const players = Object.values(room.players);

  // Space / Enter draws the next ball when nothing else is focused.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.repeat || (e.key !== ' ' && e.key !== 'Enter')) return;
      const t = e.target as HTMLElement | null;
      if (t && t !== document.body) return;
      if (playing && !exhausted && !gm.busy && !inspect) { e.preventDefault(); void gm.draw(); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [playing, exhausted, gm, inspect]);

  return (
    <div className="grid gap-6 xl:grid-cols-[22rem_minmax(0,1fr)_24rem]">
      <section className="panel flex flex-col items-center gap-5 text-center">
        <div className="label">{ended ? 'Final call' : 'Current call'}</div>
        {room.currentNumber !== null
          ? <Ball key={room.currentNumber} n={room.currentNumber} size="xl" animate />
          : <EmptyBall size="xl" label="Press Draw to call the first ball" />}
        <div className="tabular text-cream/60">{room.drawnNumbers.length} of 75 called</div>
        <RecentCalls drawn={room.drawnNumbers} />
        {!ended && (
          <div className="flex w-full flex-col gap-3">
            <button type="button" className="btn btn-primary btn-lg w-full text-xl" disabled={!playing || exhausted || !!gm.busy}
              onClick={() => void gm.draw()} aria-keyshortcuts="Space">
              {exhausted ? 'All balls drawn' : gm.busy === 'NUMBER_DRAW' ? 'Drawing…' : !playing ? 'Paused' : 'Draw next ball'}
            </button>
            <div className="flex gap-2">
              {playing
                ? <button type="button" className="btn btn-ghost flex-1" disabled={!!gm.busy} onClick={() => void gm.pause()}>Pause</button>
                : <button type="button" className="btn btn-ok flex-1" disabled={!!gm.busy} onClick={() => void gm.resume()}>Resume</button>}
              <button type="button" className="btn btn-ghost flex-1" disabled={!!gm.busy} onClick={() => setConfirmEnd(true)}>End game</button>
            </div>
            {playing && <p className="text-xs text-cream/40">Tip: press Space to draw.</p>}
          </div>
        )}
        {ended && <Link to="/" className="btn btn-primary w-full">Host a new game</Link>}
      </section>

      <section className="panel min-w-0">
        <h2 className="mb-4 font-display text-2xl font-extrabold">Call board</h2>
        <CallBoard drawn={room.drawnNumbers} current={room.currentNumber} />
        <div className="mt-5 flex flex-wrap gap-2">
          {room.config.selectedPatterns.map((p) => (
            <span key={p.id} className="chip"><PatternMini matrix={p.matrix} size="xs" />{p.name}</span>
          ))}
        </div>
        {room.config.allowLateJoin && !ended && (
          <div className="mt-6 flex items-center gap-4 rounded-2xl bg-ink-3/60 p-3">
            <QrCode value={joinUrl} className="w-24 shrink-0" />
            <div className="text-sm">
              <div className="font-bold">Late joining is on</div>
              <div className="text-cream/60">Scan, or enter code <span className="font-bold tracking-widest text-cream">{room.roomCode}</span></div>
            </div>
          </div>
        )}
      </section>

      <div className="space-y-6">
        <section className="panel" aria-labelledby="claims-h">
          <div className="mb-3 flex items-baseline justify-between">
            <h2 id="claims-h" className="font-display text-2xl font-extrabold">Claims</h2>
            {pending.length > 0 && <span className="rounded-full bg-ball-i px-2.5 py-0.5 text-sm font-bold text-ink">{pending.length} to check</span>}
          </div>
          {claims.length === 0
            ? <p className="text-cream/50">No BINGO claims yet. They’ll appear here for you to check.</p>
            : (
              <ul className="space-y-2">
                {[...pending, ...claims.filter((c) => c.decision !== 'PENDING').reverse()].map((c) => (
                  <ClaimRow key={c.claimId} claim={c} onInspect={() => setInspect(c.claimId)} />
                ))}
              </ul>
            )}
        </section>
        <section className="panel">
          <div className="flex items-baseline justify-between">
            <h2 className="font-display text-2xl font-extrabold">Players</h2>
            <span className="tabular text-cream/50">{players.filter((p) => p.connected).length} online · {players.length}</span>
          </div>
          <PlayerList players={players} empty="No players." />
        </section>
      </div>

      <CardInspector claim={inspected} snapshot={snapshot} gm={gm} onClose={() => setInspect(null)} />
      <ConfirmEnd open={confirmEnd} onClose={() => setConfirmEnd(false)} gm={gm} />
    </div>
  );
}

function ClaimRow({ claim, onInspect }: { claim: BingoClaim; onInspect: () => void }) {
  const tone = claim.decision === 'ACCEPTED' ? 'border-ok/60' : claim.decision === 'REJECTED' ? 'border-bad/50 opacity-60' : 'border-ball-i anim-pulse';
  return (
    <li>
      <button type="button" onClick={onInspect}
        className={`flex w-full items-center gap-3 rounded-2xl border-2 bg-ink-3/50 p-3 text-left hover:bg-ink-3 ${tone}`}>
        <div className="min-w-0 flex-1">
          <div className="truncate font-bold">{claim.playerName}</div>
          <div className="truncate text-sm text-cream/60">{claim.patternName} · after {claim.drawCountAtClaim} calls</div>
        </div>
        <span className={`text-xs font-bold uppercase tracking-wider ${claim.decision === 'ACCEPTED' ? 'text-ok' : claim.decision === 'REJECTED' ? 'text-bad' : 'text-ball-i'}`}>
          {claim.decision === 'PENDING' ? 'Check' : claim.decision === 'ACCEPTED' ? 'Winner' : 'Rejected'}
        </span>
      </button>
    </li>
  );
}

function CardInspector({ claim, snapshot, gm, onClose }: { claim: BingoClaim | null; snapshot: RoomSnapshot; gm: Gm; onClose: () => void }) {
  const drawnOrder = useMemo(() => new Map(snapshot.room.drawnNumbers.map((n, i) => [n, i])), [snapshot.room.drawnNumbers]);
  if (!claim) return <Modal open={false} onClose={onClose} title="">{null}</Modal>;
  const matched = coordSet(claim.matchedIndices);
  const pattern = snapshot.room.config.selectedPatterns.find((p) => p.id === claim.patternId);
  const valid = claim.isValidNumbers && claim.isValidPattern;
  return (
    <Modal open onClose={onClose} title={`${claim.playerName} — ${claim.patternName}`} wide>
      <div className="grid gap-5 sm:grid-cols-[minmax(0,1fr)_14rem]">
        <BingoCardView
          grid={claim.cardSnapshot}
          label={`${claim.playerName}'s card`}
          cellState={(v, r, c) => {
            const at = v === null ? -1 : drawnOrder.get(v);
            const called = r === 2 && c === 2 ? true : at !== undefined;
            return { called, marked: called, highlight: matched.has(`${r},${c}`), late: at !== undefined && at >= claim.drawCountAtClaim };
          }}
        />
        <dl className="space-y-3 text-sm">
          <div>
            <dt className="label">Pattern</dt>
            <dd className="mt-1 flex items-center gap-2 font-semibold">{pattern && <PatternMini matrix={pattern.matrix} size="sm" />}{claim.patternName}</dd>
          </div>
          <div>
            <dt className="label">Claimed</dt>
            <dd className="mt-1">after call #{claim.drawCountAtClaim} · {new Date(claim.timestamp).toLocaleTimeString()}</dd>
            <dd className="text-cream/50">{snapshot.room.drawnNumbers.length} called now</dd>
          </div>
          <div>
            <dt className="label">Server check</dt>
            <dd className={`mt-1 font-semibold ${valid ? 'text-ok' : 'text-bad'}`}>{valid ? '✓ Numbers called and pattern complete' : '✗ Claim failed verification'}</dd>
          </div>
          <div className="space-y-1 text-xs text-cream/55">
            <p><span className="mr-1 inline-block size-3 rounded-full bg-coral/80 align-middle" /> called before the claim</p>
            <p><span className="mr-1 inline-block size-3 rounded-full bg-ball-i/80 align-middle" /> called after the claim</p>
            <p><span className="mr-1 inline-block size-3 rounded-sm ring-2 ring-ball-g align-middle" /> pattern squares</p>
          </div>
        </dl>
      </div>
      <div className="mt-6 flex flex-wrap gap-3">
        {claim.decision === 'PENDING' ? (
          <>
            <button type="button" className="btn btn-ok btn-lg flex-1" disabled={!!gm.busy}
              onClick={async () => { if (await gm.review(claim.claimId, 'ACCEPTED')) onClose(); }}>Accept — winner!</button>
            <button type="button" className="btn btn-bad btn-lg flex-1" disabled={!!gm.busy}
              onClick={async () => { if (await gm.review(claim.claimId, 'REJECTED')) onClose(); }}>Reject</button>
          </>
        ) : (
          <p className={`flex-1 rounded-2xl p-3 text-center font-bold ${claim.decision === 'ACCEPTED' ? 'bg-ok/20 text-ok' : 'bg-bad/20 text-bad'}`}>
            {claim.decision === 'ACCEPTED' ? 'Accepted as a winner' : 'Rejected'} — decisions are final.
          </p>
        )}
      </div>
    </Modal>
  );
}

function ConfirmEnd({ open, onClose, gm }: { open: boolean; onClose: () => void; gm: Gm }) {
  return (
    <Modal open={open} onClose={onClose} title="End this game?">
      <p className="text-cream/70">Ending is permanent — no more balls can be drawn and nobody else can join. You can still review pending claims.</p>
      <div className="mt-6 flex gap-3">
        <button type="button" className="btn btn-bad flex-1" disabled={!!gm.busy} onClick={async () => { if (await gm.end()) onClose(); }}>End game</button>
        <button type="button" className="btn btn-ghost flex-1" onClick={onClose}>Keep playing</button>
      </div>
    </Modal>
  );
}

function PlayerList({ players, empty }: { players: readonly PlayerSummary[]; empty: string }) {
  if (!players.length) return <p className="mt-3 text-cream/50">{empty}</p>;
  return (
    <ul className="mt-3 flex max-h-80 flex-wrap gap-2 overflow-y-auto">
      {players.map((p) => (
        <li key={p.id} className={`chip ${p.connected ? '' : 'opacity-50'}`} title={p.connected ? 'Online' : 'Offline'}>
          <span className={`size-2 rounded-full ${p.connected ? 'bg-ok' : 'bg-cream/30'}`} />
          <span className="max-w-[12rem] truncate">{p.name}</span>
        </li>
      ))}
    </ul>
  );
}

function SettingsSummary({ snapshot }: { snapshot: RoomSnapshot }) {
  const c = snapshot.room.config;
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap gap-2 text-sm">
        <span className="chip">{c.cardsPerPlayer} card{c.cardsPerPlayer > 1 ? 's' : ''} each</span>
        <span className="chip">{c.daubMode === 'AUTO' ? 'Automatic marking' : 'Players daub'}</span>
        <span className="chip">{c.allowLateJoin ? 'Late joining on' : 'No late joining'}</span>
      </div>
      <div className="flex flex-wrap gap-2">
        {c.selectedPatterns.map((p) => (
          <span key={p.id} className="chip text-sm"><PatternMini matrix={p.matrix} size="xs" />{p.name}</span>
        ))}
      </div>
    </div>
  );
}

export function Notice({ title, body, action, spinner }: { title: string; body: string; action?: React.ReactNode; spinner?: boolean }) {
  return (
    <main className="grid min-h-dvh place-items-center p-6 text-center">
      <div className="max-w-md">
        {spinner && <div className="mx-auto mb-6 size-12 animate-spin rounded-full border-4 border-line border-t-coral" aria-hidden />}
        <h1 className="font-display text-3xl font-extrabold">{title}</h1>
        <p className="mt-3 text-cream/65">{body}</p>
        {action && <div className="mt-6">{action}</div>}
      </div>
    </main>
  );
}
