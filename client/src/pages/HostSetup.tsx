import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import type { RoomConfig } from '../../../shared/types.ts';
import { ConfigForm } from '../components/ConfigForm.tsx';
import { Wordmark } from '../components/bits.tsx';
import { errorText, socketUrl } from '../hooks/useRoomSession.ts';
import { BingoClient, uuid } from '../lib/connection.ts';
import { storage } from '../lib/storage.ts';
import { normalizeRoomCode } from '../lib/validation.ts';

export function HostSetup() {
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [code, setCode] = useState('');
  const [codeError, setCodeError] = useState<string | null>(null);
  // One requestId per create intent, reused if the user retries after a timeout (QA-P1-03).
  const intent = useRef<{ id: string; json: string } | null>(null);

  useEffect(() => { document.title = 'Bingo Bonanza — host a game'; }, []);

  async function create(config: RoomConfig) {
    setBusy(true);
    setError(null);
    const json = JSON.stringify(config);
    if (!intent.current || intent.current.json !== json) intent.current = { id: uuid(), json };
    const client = new BingoClient(socketUrl(), {});
    try {
      client.connect();
      const res = await client.command('ROOM_CREATE', { config }, intent.current.id);
      if (!res.ok) { setError(errorText(res.error)); return; }
      const roomCode = res.data.snapshot.room.roomCode;
      storage.setGmToken(roomCode, res.data.gmToken);
      storage.setJoinUrl(roomCode, res.data.joinUrl);
      intent.current = null;
      navigate(`/host/${roomCode}`);
    } finally {
      client.close();
      setBusy(false);
    }
  }

  return (
    <main className="mx-auto max-w-6xl px-4 pt-10 pb-20 sm:px-6 sm:pt-16">
      <header className="mb-10 sm:mb-14">
        <Wordmark />
        <p className="mt-3 max-w-xl text-lg text-cream/70">
          Run a live 75-ball game from one screen. Players scan a QR code and play on their phones — no accounts.
        </p>
      </header>

      <div className="grid gap-6 lg:grid-cols-[1fr_22rem] lg:items-start">
        <section className="panel sm:p-7" aria-labelledby="host-h">
          <h1 id="host-h" className="mb-6 font-display text-3xl font-extrabold">Host a game</h1>
          <ConfigForm submitLabel="Create room" busy={busy} onSubmit={create} error={error} />
        </section>

        <aside className="space-y-6 lg:sticky lg:top-6">
          <section className="panel" aria-labelledby="join-h">
            <h2 id="join-h" className="font-display text-2xl font-extrabold">Joining a game?</h2>
            <p className="mt-1 text-sm text-cream/60">Scan the host’s QR code, or type the 8-character room code.</p>
            <form
              className="mt-4 flex flex-col gap-3"
              onSubmit={(e) => {
                e.preventDefault();
                const n = normalizeRoomCode(code);
                if (!n.ok) { setCodeError(n.message); return; }
                navigate(`/join/${n.value}`);
              }}
            >
              <input
                className="field text-center font-display text-2xl font-bold tracking-[0.25em] uppercase"
                value={code}
                onChange={(e) => { setCode(e.target.value); setCodeError(null); }}
                placeholder="ABCD2345"
                maxLength={12}
                autoComplete="off"
                autoCapitalize="characters"
                spellCheck={false}
                aria-label="Room code"
                aria-invalid={!!codeError}
              />
              {codeError && <p className="text-sm text-[#ffb3b5]" role="alert">{codeError}</p>}
              <button type="submit" className="btn btn-ghost">Join room</button>
            </form>
          </section>
          <section className="px-2 text-sm text-cream/50">
            <h3 className="label mb-2">How it works</h3>
            <ol className="list-decimal space-y-1 pl-5">
              <li>Pick patterns and create the room.</li>
              <li>Put the host screen on a projector; players scan in.</li>
              <li>Draw balls, then check and accept each BINGO claim.</li>
            </ol>
            <p className="mt-3">Rooms last 24 hours. One round per room.</p>
          </section>
        </aside>
      </div>
    </main>
  );
}
