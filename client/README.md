# Frontend (Phase 2)

React 18 + TypeScript + Vite 6 + Tailwind 4, Socket.IO client (websocket-only) and local QR
rendering. Routes: `/` host setup + join-by-code, `/host/:roomCode`, `/join/:roomCode`.
See `../docs/FRONTEND_HANDOFF.md` for guardrail mapping and verification.

## Run locally

```sh
npm run dev:server     # real backend (needs Redis, see server/README.md), :3001
# or, with no Redis:
npm run dev:mock       # DEV-ONLY in-memory protocol mock, :3001
npm run dev:client     # http://localhost:5173, proxies /api/socket-io to :3001
```

`BINGO_SERVER_URL` overrides the proxy target; `VITE_SOCKET_URL` points the built app at a
different socket origin (default: the page origin, as on Vercel).

## Layout

- `src/lib/` — framework-free logic, unit tested in `test/`:
  `connection.ts` (session, acks, reconnect, hydration), `snapshotReducer.ts` (revision +
  monotonic claim merge), `patternEngine.ts`, `claimQueue.ts`, `reconnect.ts`, `storage.ts`,
  `validation.ts`.
- `src/hooks/useRoomSession.ts` — React glue: session state, GM actions, player daubs/claims.
- `src/pages/`, `src/components/` — UI.
- `dev/mockServer.ts` — dev-only mock (no Redis, no rate limits). Never deploy it.
- `dev/smoke.ts` — protocol smoke test using the real client library against any server
  (`npm run smoke:client -- <url>`; sends `APP_ORIGIN` as Origin).
