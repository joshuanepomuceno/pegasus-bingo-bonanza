# Bingo Bonanza — QA Report (Phases 1–3)

- **Independent QA & Gatekeeper:** Antigravity
- **Last Updated:** 2026-12-01 (Phase 3 Integration, Security, Load & Multi-Client E2E Complete)
- **Current Gate Status:** **PHASE 3 COMPLETE — HANDED OFF TO PHASE 4 BUG BASH (See [`qa/QA_BUGS.md`](./QA_BUGS.md))**

---

## 1. Phase 3 Test Execution Summary

| Suite | Command | Scope | Result |
|---|---|---|---|
| Workspace Typecheck | `npm run typecheck` | `shared/`, `server/`, `api/`, `client/`, `qa/` | **PASS** (`0` errors) |
| Unit & Differential Suite | `npm test` | `25` tests (QA spec oracle, backend domain/crypto, client engine/reducer/queue) | **PASS** (`25/25`) |
| Production Bundle Build | `npm run build` | Vite client build -> `dist/` (`102.85 kB` gzip JS, `7.93 kB` gzip CSS) | **PASS** (`713ms`) |
| Dependency Security Audit | `npm audit` | Production + dev dependencies | **PASS** (`0` vulnerabilities) |
| Two-Instance Server Smoke | `npm run smoke:server` | Cross-instance Redis 7, create/join replay, CAS draw race, encrypted tokens | **PASS** |
| Server Concurrency Suite | `npm run test:server:concurrency` | 100 venue-NAT joins, 10-way duplicate join/draw retries, room cap, expiry | **PASS** |
| Client Library Smoke | `npm run smoke:client` | `BingoClient` against live server + Redis 7 (premature claim, pause/review, bad token) | **PASS** |
| Adversarial Integration, Load & Outage | `npm run test:qa:integration` | RBAC/fuzzing, 5-way simultaneous claims, 75-draw exhaustion, 100-client WS latency, 50-client reconnect storm, `docker pause` Redis outage | **PASS** (reproduced `QA-BUG-001..003`) |
| Multi-Browser Playwright E2E | `npm run test:e2e` | Headless Edge: `1 GM + 5 Players` QR join (`AUTO`), custom patterns, `<200ms` UI sync, Card Inspector, refresh, plus `MANUAL` daubing, same-browser role isolation & forced socket rotation | **PASS** (`2/2` flows, `0` page errors) |

---

## 2. Master Plan Phase 3 Gate Verification (`Test Cases A–D` + Non-Functional Targets)

- **Test Case A (QR Deep Link & Exact Card Count):** **PASS** — Verified in `qa/e2e/multiplayer.e2e.test.ts` (Flow 1). Host renders SVG QR code with `/join/:roomCode` (no credential leakage); 5 concurrent mobile browser contexts joined via QR link and each received exactly `3` valid 5x5 cards (`15` cards in E2E; `300/300` unique cards across 100 players in load test).
- **Test Case B (`<200ms` Draw Propagation Latency):** **PASS (Local Multi-Instance & Multi-Browser)**
  - **100 Real WebSocket Clients across 2 Server Instances (10 draws = 1,000 deliveries):**
    - Per-client delivery: **`p50 = 21.35ms`**, **`p95 = 24.92ms`**, **`p99 = 27.26ms`**, **`max = 27.97ms`**.
    - 100th-client full-room fan-out completion: **`p50 = 24.24ms`**, **`p95 = 27.97ms`**, **`max = 27.97ms`**.
  - **5 Concurrent Real Browser Tabs (DOM click on GM -> DOM text rendered on all 5 Players):** **`< 200ms`** verified inside Playwright E2E.
  - *Note:* Cloud TLS Redis latency on Vercel Preview still requires measurement after fixing `QA-BUG-002` (`O(N^2)` `ZCOUNT` amplification).
- **Test Case C (Active-Pattern-Only Claim Triggering, `AUTO` & `MANUAL`):** **PASS** — Verified across 400-trial differential fuzzing + E2E Flows 1 & 2 (`AUTO` claims only when active/custom pattern completes; `MANUAL` blocks tapping uncalled cells, preserves partial daubs across browser refresh without claiming, and surfaces the `BINGO!` claim button only when all required cells are called and daubed).
- **Test Case D (GM Card Inspector & Decision Finality):** **PASS** — Verified in E2E Flows 1 & 2 + integration tests. Inspector modal displays exact 5x5 grid, matched pattern rings, `after call #N`, server validity check (`✓ Numbers called and pattern complete`), accepts winner (`You’re a winner! 🎉`), and rejects opposite repeat review decisions with non-retryable `CONFLICT`.
- **Resilience Gates (Reconnect Storm, Socket Rotation & Redis Outage):** **PASS**
  - `50`-client simultaneous disconnect + `SESSION_RESUME` from single NAT IP completed in **`173ms`** without rate-limit errors.
  - Forced server-side socket disconnect (`s.disconnect(true)`) recovered both GM and Player browsers back to `Live` within ~1s via fast initial jitter.
  - Live `docker pause` on Redis failed closed (no in-memory split-brain writes) and resumed draws cleanly after `docker unpause`.

---

## 3. Defects Blocking Final Release Sign-Off (Handed Off to Phase 4)

Full root-cause analysis, file/line pointers, and fix instructions are documented in **[`qa/QA_BUGS.md`](./QA_BUGS.md)**:

| ID | Severity | Owner | Summary |
|---|---|---|---|
| `QA-BUG-001` | **HIGH** | `[BACKEND - CODEX]` | Unseeded `last` snapshot map after `SESSION_RESUME` drops first `NUMBER_DRAWN` and re-emits stale `CLAIM_RECEIVED`/`CLAIM_UPDATED` events |
| `QA-BUG-002` | **HIGH** | `[BACKEND - CODEX]` | `O(N^2)` `ZCOUNT` presence queries (`>20,100` Redis commands every 15s for 1 idle 100-player room) |
| `QA-BUG-003` | **MEDIUM-HIGH** | `[BACKEND - CODEX]` | `SESSION_RESUME` & `disconnect` omit `store.publish()`; `PLAYER_JOIN` publishes before acquiring Redis lease |
| `QA-BUG-004` | **HIGH** | `[BACKEND - CODEX]` | Vercel proxy IP uses `socket.handshake.address`, top-level `await app.ready` cold-start crash risk, and `errors.ts` parameter properties |
| `QA-BUG-005` | **LOW** | `[BACKEND - CODEX]` | Local `vite preview` (`4173`) / `127.0.0.1` origin friction & malformed resume token returning `INVALID_PAYLOAD` vs `UNAUTHORIZED` |
| `QA-BUG-006` | **MEDIUM** | `[FRONTEND - CLAUDE]` | `seenClaimHints` not seeded on snapshot hydration -> duplicate claim alert toasts after GM browser refresh |
| `QA-BUG-007` | **MEDIUM** | `[FRONTEND - CLAUDE]` | `usePlayerPlay` `candidates` `useMemo` omits `force()` reducer tick after failed claims |
| `QA-BUG-008` | **LOW-MEDIUM** | `[FRONTEND - CLAUDE]` | Invalid/stale stored player token locks `/join/:roomCode` on `"This room has ended."` instead of showing `<JoinForm>` |
| `QA-BUG-009` | **LOW** | `[FRONTEND - CLAUDE]` | `MANUAL` mode allows un-daubing cells on a card that already has a pending/accepted claim |
| `QA-GATE-VERCEL` | **BLOCKING** | `[CODEX / DEPLOY]` | Live Vercel Preview + managed TLS Redis smoke & E2E verification pending |

---

## 4. Phase 4 Regression & Sign-Off Protocol

1. **Codex** resolves `QA-BUG-001` through `QA-BUG-005` and deploys/verifies Vercel Preview (`QA-GATE-VERCEL`).
2. **Claude** resolves `QA-BUG-006` through `QA-BUG-009`.
3. **Antigravity** re-runs `npm run typecheck`, `npm test`, `npm run test:qa:integration` (asserting `BUG-01..03` flip to `false` and `ZCOUNT` drops to `0` via room-level `ZSET`), `npm run test:e2e`, and live Vercel Preview verification to issue final `RELEASE_CHECKLIST.md` sign-off.
