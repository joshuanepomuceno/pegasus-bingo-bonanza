# Bingo Bonanza — Phase 3 Bug Report (`QA_BUGS.md`)

- **Gatekeeper:** Antigravity (Independent QA & Test Engineer)
- **Date:** 2026-12-01
- **Phase 3 Gate Status:** **CHANGES REQUIRED IN PHASE 4 BEFORE RELEASE SIGN-OFF**
  - Core multiplayer gameplay (`1 GM + 5 Players` Playwright E2E, `AUTO` & `MANUAL` daubing, custom patterns, Card Inspector, 100-client cross-instance WebSocket fan-out at `21.35ms` p50 / `27.97ms` max, 50-client reconnect storm, and live Redis fail-closed outage recovery) **passed**.
  - However, automated adversarial QA uncovered **4 High**, **3 Medium**, and **2 Low** defects across backend and frontend, plus the still-pending **Vercel Preview + TLS Redis deployment gate**. Resolve the tagged items below in Phase 4 and return for regression sign-off.

---

## `[BACKEND - CODEX]`

### `QA-BUG-001` (HIGH) — Post-`SESSION_RESUME` Missing `NUMBER_DRAWN` Event & Spurious Re-Emission of Historical `CLAIM_RECEIVED` / `CLAIM_UPDATED` Events
- **Files:** `server/src/app.ts` (lines 26–40), `server/src/service.ts` (lines 20–27, 42–46, 74–76)
- **Reproduced By:** `npm run test:qa:integration` (`BUG-02a=true`, `BUG-02b=true`)
- **Root Cause:** `app.ts` derives `NUMBER_DRAWN`, `CLAIM_RECEIVED`, and `CLAIM_UPDATED` hint events by diffing `fresh` against `prior = last.get(socketId)`. However, `last` is **only** populated inside `sync()`, never when `service.execute()` hydrates and returns a snapshot during `ROOM_CREATE`, `PLAYER_JOIN`, `SESSION_RESUME`, or `ROOM_SYNC_REQUEST`.
- **Impact:**
  1. On the very first `NUMBER_DRAW` after a player or GM reconnects/refreshes (`SESSION_RESUME`), `prior` is `undefined`, so `if (fresh.room.currentNumber !== null && prior && ...)` evaluates to `false` and **`NUMBER_DRAWN` is silently dropped** (violating `API_CONTRACT.md`).
  2. On the first `sync()` / 15s heartbeat after `SESSION_RESUME`, `prior` is `undefined` so `old` is `undefined` for **every historical claim in the room**, re-emitting `CLAIM_RECEIVED` to the GM and `CLAIM_UPDATED` to GM/players for claims that were already `ACCEPTED` or `REJECTED` earlier in the round.
- **Required Fix:** Seed `last.set(socket.id, freshSnapshot)` whenever `ROOM_CREATE`, `PLAYER_JOIN`, `SESSION_RESUME`, or `ROOM_SYNC_REQUEST` hydrates a snapshot for that socket (e.g., via a `session.seedSnapshot(snapshot)` callback).

---

### `QA-BUG-002` (HIGH) — `O(N^2)` Redis `ZCOUNT` Amplification (`>20,000` Idle Redis Commands Every 15s per 100-Player Room)
- **Files:** `server/src/store.ts` (lines 46–58), `server/src/app.ts` (lines 77–79)
- **Reproduced By:** `npm run test:qa:integration` (`BUG-03=true`)
- **Measured Evidence:**
  - `100` concurrent `PLAYER_JOIN`s triggered **`13,111` Redis `ZCOUNT` commands**.
  - `10` draws across `2` instances triggered **`2,000` `ZCOUNT` commands**.
  - One `100`-client `ROOM_SYNC_REQUEST` cycle triggered **`10,000` `ZCOUNT` commands**, and the server's own 15-second per-socket `heartbeat` (`app.ts` line 78) calls `sync(id)` *without* a shared `hydrated` room, triggering **another `10,100` `ZCOUNT`s + `101` full JSON `GET`s** = **`>20,100` Redis commands every 15 seconds** for one idle room. Over remote TLS Redis on Vercel, this will blow past command quotas and degrade `<200ms` draw latency.
- **Required Fix:**
  1. Replace per-player `{ns}:presence:${roomCode}:${playerId}` keys with **one room-level `ZSET`** `{ns}:presence:${roomCode}` storing members `${principal.role}:${principal.id}:${socketId}` scored by `expiresAtMs`. Prune expired entries (`ZREMRANGEBYSCORE -inf now`) and read all live members for the room in **1 command** (`ZRANGEBYSCORE key (now+1) +inf`).
  2. Group the 15s `heartbeat` in `app.ts` by `roomCode`: renew leases, read + hydrate each active local room **once**, and pass `hydrated` into `sync(id, hydrated)`.

---

### `QA-BUG-003` (MEDIUM-HIGH) — `SESSION_RESUME` & `disconnect` Do Not Publish Presence Updates; `PLAYER_JOIN` Publishes Before Acquiring Lease
- **Files:** `server/src/service.ts` (lines 25–26, 73–76), `server/src/app.ts` (line 75)
- **Reproduced By:** `npm run test:qa:integration` (`BUG-01b=true`)
- **Root Cause & Impact:**
  1. Neither `SESSION_RESUME` (`service.ts` line 26) nor `socket.on('disconnect')` (`app.ts` line 75) calls `store.publish(roomCode)`, so online/offline badges on the GM dashboard lag by up to 15 seconds when players drop or reconnect.
  2. In `service.ts` lines 73–75, `PLAYER_JOIN` calls `await this.store.publish(state.room.roomCode)` **before** `await this.bind(session, principal)` writes the Redis lease. Over networked TLS Redis, the GM instance can hydrate before the joining instance's `LEASE` command lands, showing a newly joined player as `Offline`.
- **Required Fix:** Acquire lease (`await this.bind(...)`) **before** calling `this.store.publish(roomCode)` on `ROOM_CREATE` / `PLAYER_JOIN` (and replay), and publish `roomCode` on `SESSION_RESUME` and `disconnect` (after `zRem`).

---

### `QA-BUG-004` (HIGH — Vercel Readiness) — Proxy IP Collapse on Vercel, Top-Level `await app.ready` Cold-Start Fragility & `.ts` Bundler Compatibility
- **Files:** `server/src/app.ts` (line 61), `api/socket-io.ts` (line 3), `server/src/errors.ts` (line 3), `tsconfig.json` (line 9)
- **Root Cause & Impact:**
  1. `session.ip = socket.handshake.address` resolves to internal proxy addresses on Vercel Functions, collapsing `ROOM_CREATE` (`5/min/IP`) and `PLAYER_JOIN` (`150/min/IP`) across all global users behind shared edge proxies.
  2. Top-level `await app.ready` in `api/socket-io.ts` permanently crashes module initialization if Redis has a momentary connection blip during cold start instead of failing closed per-command with retryable `SERVICE_UNAVAILABLE`.
  3. `server/src/errors.ts` uses TypeScript parameter properties (`public code: ErrorCode`), which fails Node's native type-stripping and requires bundler transform; `tsconfig.json` sets `allowImportingTsExtensions: true` without `rewriteRelativeImportExtensions: true` if `@vercel/node` invokes `tsc` emit.
- **Required Fix:**
  1. When `process.env.VERCEL === '1'`, derive `session.ip` from Vercel's trusted edge header (`x-vercel-forwarded-for` first hop or `x-real-ip`), never arbitrary `x-forwarded-for` outside Vercel.
  2. Handle initial `store.connect()` errors resiliently so transient cold-start Redis blips retry and return `SERVICE_UNAVAILABLE` (`retryable: true`) on commands rather than bricking the function instance.
  3. Replace parameter properties in `server/src/errors.ts` with explicit fields so all Node/Vercel runtimes parse `server/` cleanly.

---

### `QA-BUG-005` (LOW) — Local Preview Origin Mismatch & Malformed Resume Token Error Code
- **Files:** `server/src/app.ts` (lines 11–18), `server/src/validation.ts` (line 47)
- **Details:**
  1. `npm run preview` serves on `http://localhost:4173` while `settings()` defaults exclusively to `http://localhost:5173` (and rejects `127.0.0.1` equivalents in non-production dev), causing silent WebSocket handshake rejections during local `vite preview` testing. In non-production (`NODE_ENV !== 'production' && !VERCEL`), consider allowing localhost/127.0.0.1 dev/preview ports or documenting `APP_ORIGIN=http://localhost:4173`.
  2. In `validation.ts` line 47, a malformed `SESSION_RESUME` `token` throws `INVALID_PAYLOAD` rather than `UNAUTHORIZED` (client currently handles both, but returning `UNAUTHORIZED` aligns cleaner with `SESSION_ENDING`).

---

## `[FRONTEND - CLAUDE]`

### `QA-BUG-006` (MEDIUM) — Duplicate Claim Alert Toasts After Host Browser Refresh
- **File:** `client/src/hooks/useRoomSession.ts` (lines 88, 95–104)
- **Root Cause & Impact:** `seenClaimHints` (`useRef(new Set<string>())`) is never seeded from `s.claims` when a `snapshot` action hydrates state. When the GM refreshes `/host/:roomCode` mid-game (especially alongside `QA-BUG-001` or racing hint events), historical/already-reviewed claims trigger fresh `🔔 <Player> claims <Pattern>` toast notifications.
- **Required Fix:** In the `snapshot` callback of `useRoomSession` (when `s.role === role`), add all `s.claims` IDs into `seenClaimHints.current`, and only toast `CLAIM_RECEIVED` when `claim.decision === 'PENDING'`.

---

### `QA-BUG-007` (MEDIUM) — `usePlayerPlay` `candidates` `useMemo` Does Not Recompute on `force()` After Failed Claims
- **File:** `client/src/hooks/useRoomSession.ts` (lines 205, 235–239, 245–252, 272)
- **Root Cause & Impact:** `const [, force] = useReducer((x: number) => x + 1, 0)` discards the counter state, and `candidates`'s `useMemo(..., [player, daubs, drawCount, session.status])` omits it. When `onFailed` records `failed.current.set(c.key, drawCountRef.current)` and calls `force()`, `candidates` returns the stale memoized list containing the failed candidate until another dependency happens to change.
- **Required Fix:** Capture `const [tick, force] = useReducer((x: number) => x + 1, 0)` and add `tick` to `candidates`'s `useMemo` dependency array.

---

### `QA-BUG-008` (LOW-MEDIUM) — Stale/Invalid Stored Player Token Traps `/join/:roomCode` on `"This room has ended."` Instead of Showing Join Form
- **Files:** `client/src/pages/JoinRoom.tsx` (lines 30–35), `client/src/hooks/useRoomSession.ts` (lines 106–109)
- **Root Cause & Impact:** If a player visits `/join/:roomCode` for an active room while holding a corrupted/revoked/stale `bingo:player-token:${roomCode}` in `localStorage`, `SESSION_RESUME` fails with `UNAUTHORIZED`. `sessionLost` clears `localStorage` **and** sets `lost = 'UNAUTHORIZED'`, rendering `"This room has ended."` instead of letting the user join via `<JoinForm>`.
- **Required Fix:** When `role === 'PLAYER'` and `reason === 'UNAUTHORIZED'`, clear the invalid player token and dispatch `{ type: 'needsJoin' }` rather than locking on the terminal `lost` screen.

---

### `QA-BUG-009` (LOW) — Manual Mode Permits Un-Daubing Cells Covered by Pending/Accepted Claims
- **Files:** `client/src/hooks/useRoomSession.ts` (lines 259–270), `client/src/pages/JoinRoom.tsx` (line 139)
- **Root Cause & Impact:** After submitting a manual `BINGO_CLAIM` (or after the GM accepts it), tapping a cell in that claimed pattern toggles off the visual daub stamp on the player's card even though the claim snapshot is already recorded on the server.
- **Required Fix:** Prevent `toggleDaub` from removing a daub on `(cardId, n)` if `n` belongs to any `matchedIndices` of an existing `claims` entry for `cardId`.

---

## `[DEPLOYMENT / RELEASE GATE]`

### `QA-GATE-VERCEL` (BLOCKING FINAL SIGN-OFF) — Vercel Preview + TLS Redis Smoke & E2E Proof Pending
- **Owner:** Codex + Project Maintainer (requires Vercel project + TLS Redis `REDIS_URL`)
- **Required Proof for Phase 4 Sign-Off:**
  1. Apply fixes for `QA-BUG-001` through `QA-BUG-009`.
  2. Deploy to a Vercel Preview URL backed by TLS Redis (`rediss://`) with Fluid Compute enabled and isolated `ROOM_NAMESPACE`.
  3. Execute `SMOKE_URL=https://<preview-domain> APP_ORIGIN=https://<preview-domain> npm run smoke:server` and verify multi-client browser join/draw/claim/reconnect behavior on the live preview URL.
