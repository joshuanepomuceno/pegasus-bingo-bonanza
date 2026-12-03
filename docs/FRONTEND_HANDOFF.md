# Frontend Phase 2 handoff - 2026-12-01

Claude's frontend for `client/` is ready for integration review and independent QA.
This is not a Phase 2 exit approval. No Vercel deployment has been made.

## Delivered

- `/` host setup: cards per player (1–6), late join, pattern picker (marking is always manual)
  (Standard line group of 12, Postage stamp group of 4, Four corners, X, Blackout,
  individual lines/stamps, custom 5×5 editor producing `custom-` ids), join-by-code.
- `/host/:roomCode`: QR + join URL + code lobby, live roster with presence, settings edit
  while no players, start/pause/resume/end, draw button (Space key), master 1–75 board,
  claims queue, 5×5 Card Inspector (matched cells, called before/after `drawCountAtClaim`,
  server validity flags), accept/reject, end confirmation.
- `/join/:roomCode`: name entry, 1–6 cards, tap-to-daub (cells don't show which numbers
  were called; uncalled taps are refused), "N to go" hints, BINGO button, claim status, win banner.

## QA guardrails

| ID | Where | Behavior |
|---|---|---|
| QA-P1-01 | `lib/reconnect.ts`, `lib/connection.ts` | After a healthy session drops, the first retry waits 150–1000 ms. Later retries back off over 1–30 s with jitter. Socket.IO auto-reconnect is off and the client runs its own reconnect loop. |
| QA-P1-02 | `lib/snapshotReducer.ts` | Older room revisions are ignored and equal revisions hydrate. Claims merge by `claimId` and are never dropped. ACCEPTED or REJECTED never goes back to PENDING. A gap or mismatch in NUMBER_DRAWN triggers a full sync. |
| QA-P1-03 | `lib/connection.ts`, `pages/HostSetup.tsx` | An ack timeout retries with the same requestId. An explicit error starts a new intent. A create retry reuses its requestId while the config is unchanged. |
| QA-P1-05 | `lib/patternEngine.ts` | Uses row-major `grid[row][col]`. A 400-trial differential test checks it against `qa/unit/helpers/specOracle.ts`. Claims send only the required non-center numbers. |
| QA-P1-06 | `lib/claimQueue.ts`, `usePlayerPlay` | Claimed pairs are seeded from `snapshot.claims` on every snapshot. Queued and in-flight pairs are excluded. The queue sends at most 8 claims/s and retries retryable errors. An INVALID_CLAIM pair is not auto-resubmitted until the draw count changes. |
| QA-P1-07 | `lib/validation.ts` | Nickname length is counted in code points (1–32), and control characters are rejected. |
| QA-P1-08 | `lib/storage.ts`, `useRoomSession` | Storage keys are `bingo:gm-token:`, `bingo:player-token:` and `bingo:daubs:{room}:{player}:{card}`. A snapshot whose role does not match the route is ignored. |

Other behavior:
- Server events that arrive during SESSION_RESUME are buffered and replayed after the snapshot.
- The client requests a sync every 15 s, plus when the tab becomes visible or the network comes back.
- Any non-retryable resume failure clears credentials instead of looping.
- `randomUUID` falls back to `getRandomValues` for plain-http LAN testing.

## Verification (this machine)

- `npm run typecheck`: root, server and client projects all pass.
- `npm test`: 25/25 pass (QA 8, backend 5, client 12).
- `npm run build`: passes, producing `dist/` (JS about 96 kB gzip).
- `npm audit`: 0 vulnerabilities after upgrading to Vite 6.4.6 and react-router-dom 7.18.7.
- `client/dev/smoke.ts` passes against the mock, against Codex's server with local
  Redis 7, and through the Vite `/api/socket-io` WebSocket proxy.
- A headless Edge (Playwright) browser run passed: host create, phone join, start, 40 draws,
  AUTO claim, inspector, accept, player win banner, and a player refresh that resumed
  the same card. The only console output was StrictMode's dev-only double-connect warning.

## Integration notes for Codex

- `package.json` scripts were rebuilt after a concurrent edit dropped some entries.
  `dev:server`, `typecheck:server`, `smoke:server` and `test:server:concurrency` were
  reconstructed with `tsx`. Please confirm they match what you intended.
- `npm test` now runs under `tsx --test` because `server/src/errors.ts` uses parameter
  properties, which `--experimental-strip-types` rejects.
- A malformed resume token returns INVALID_PAYLOAD, not UNAUTHORIZED. The client now
  handles both, but UNAUTHORIZED may be the clearer contract.

## Open for Phase 3

Browser E2E is not yet in `qa/e2e`. Still to test: MANUAL-mode play, multi-card layout,
custom patterns, reconnect during Vercel rotation, and 100-client rendering performance.
Accessibility needs a manual screen-reader pass.

## Phase 4 frontend fixes - 2026-12-01

| Bug | Fix |
|---|---|
| QA-BUG-006 | `useRoomSession` adds every claim ID from a hydrated snapshot to `seenClaimHints` before dispatching it. `CLAIM_RECEIVED` raises a toast only when the claim is `PENDING`. |
| QA-BUG-007 | `usePlayerPlay` keeps the `force()` counter (`tick`) and recomputes `candidates` when it changes. |
| QA-BUG-008 | When a PLAYER session is lost with `UNAUTHORIZED` (which covers malformed tokens), the client clears the token and sends the new `rejoin` action. That action resets the snapshot and the lost state, and the hook then builds a fresh client, so `<JoinForm>` shows with an info toast. `TOKEN_REVOKED`, `ROOM_EXPIRED` and `ROOM_NOT_FOUND` still end the session. |
| QA-BUG-009 | The new `lockedClaimNumbers(claims, cardId)` in `lib/patternEngine.ts` returns a card's numbers that are covered by a PENDING or ACCEPTED claim. `toggleDaub` won't un-daub those numbers. A REJECTED claim locks nothing. |

Verification:
- `npm run typecheck`: passes.
- `npm test`: 26/26 pass. One new client test covers `lockedClaimNumbers`.
- `npm run build`: passes.
- `npm run test:e2e`: 2/2 pass against local Redis 7.
- A one-off Playwright check passed: a tampered token and a garbage stored token both show the join form, the bad token is cleared, joining again works, and a refresh resumes the new session. This check is not committed. QA may want it in `qa/e2e`.
