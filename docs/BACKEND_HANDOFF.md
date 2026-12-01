# Backend Phase 2 handoff - 2026-12-01

Phase 1 review in `qa/QA_REPORT.md` is approved. Codex's backend implementation is now
available for frontend integration and independent QA. This is not a Phase 2 exit approval.

## Delivered

- Runtime protocol/config/Unicode/claim validators; CSPRNG row-major cards and draws.
- All 13 protocol commands, room lifecycle, ownership checks and private snapshots.
- Redis atomic room/replay commits, credential hashing and encrypted retry recovery.
- Same-socket and new-socket create/join replay, binding before fresh hydration.
- Claim dedup only after successful validation; final review decisions; stable public revision.
- 150 joins/min/IP, 5 creates/min/IP, 20 commands/sec/principal, separate valid resume bucket.
- Socket.IO WebSocket endpoint, prefix normalization, local entry and Vercel export/routes.
- Dedicated Redis Pub/Sub with local role-specific hydration, leases and periodic recovery.
- Local CLI smoke and concurrent-service tests. Shared schema/presets were not modified.

## Verification

- `npm run typecheck:server`: passed (server, scripts, API, shared, independent QA).
- `npm test`: 13/13 passed, including differential checks against independent QA oracle.
- `npm run smoke:server`: passed on two real HTTP/Socket.IO instances sharing Redis 7.
  Covered create/join replay on original/new sockets, both endpoint prefixes, competing
  draw revisions, cross-instance snapshots, claims/review, resume, multi-tab presence,
  hashed authority tokens and encrypted credential replay records.
- `npm run test:server:concurrency`: passed; 100 players behind one IP, concurrent
  identical join/draw retries, unique cards, hard cap and expiry. Local join batch plus
  subsequent assertions took 2656ms; this is not a per-command production latency claim.
- Latest whole-project typecheck fails because `client/src/pages/JoinRoom.tsx` is not
  yet present in the concurrently changing frontend. Backend typecheck passes. Rerun
  root and client typechecks once frontend page modules are complete.

## Remaining Phase 2 / Phase 3 gates

1. Provision/select a TLS Redis endpoint and connect a Vercel project. No REDIS_URL,
   Vercel project link, or Preview URL was supplied. No deployment has been made.
2. Run `SMOKE_URL=<preview>` with its APP_ORIGIN against Vercel. Verify deployed upgrade
   routing, Fluid Compute, reconnect rotation and cross-deploy room survival.
3. Frontend owner: finish pages and run client tests/build. Honor QA's monotonic claims,
   role-separated credentials, pre-hydration buffering and paced auto-claim requirements.
4. Independent QA: delayed/out-of-order snapshots, lost Pub/Sub, Redis outage/recovery,
   100-client latency, reconnect storms, invalid payload fuzzing and browser E2E.
5. Deployment admission must use a trusted proxy-derived client IP where appropriate;
   current default is socket remote address. Do not trust arbitrary X-Forwarded-For.
6. npm audit reported existing frontend Vite/router advisories. Frontend owner should
   update compatible versions and rerun UI tests/build before release.

## Explicit architecture tradeoffs for review

- CAS uses a read plus one atomic Lua commit and bounded contention retries, rather than
  a specialized draw-only Lua operation. It preserves unbiased randomness and uniqueness,
  but the QA single-round-trip draw optimization and <200ms target remain unproven.
- Whole-room documents simplify atomic card uniqueness and claims. Large rooms/claim sets
  need load testing; consider split storage if serialization or bandwidth exceeds targets.
- Role-targeted hint events are derived from hydrated snapshots. Snapshots are the recovery
  authority; hints may coalesce. No durability is claimed for Pub/Sub.
- Valid resume is isolated from join admission. Platform-level upgrade admission still
  needs deployment configuration and venue-NAT verification.

## Phase 4 backend fixes - 2026-12-01

QA-BUG-001 through QA-BUG-005 are implemented, pending independent release sign-off.

- Hydrated create/join/replay/resume/sync snapshots seed each socket's hint baseline.
- Presence uses one room-level sorted set with role/player/socket members. Each heartbeat
  reads and hydrates a room once, renewing all local leases before fan-out.
- Admission acquires its lease before publishing; resume and disconnect publish presence.
- Vercel admission uses validated platform IP headers only when VERCEL=1. The function
  exports immediately, without top-level Redis await; unavailable Redis returns retryable
  SERVICE_UNAVAILABLE while the Redis clients reconnect. Local CLI still waits for readiness.
- Removed backend parameter properties and enabled relative import extension rewriting.
- Default local origins include localhost and 127.0.0.1 on 5173/4173; explicitly configured
  APP_ORIGIN remains restricted. Malformed resume tokens now return UNAUTHORIZED.

Verification after fixes:

- Root/server/client typechecks and 29 unit tests passed; production build passed.
- Two-instance smoke and 100-player concurrency suites passed on isolated Redis 7.
- Adversarial integration: all BUG-01a/01b/02a/02b/03 findings false; zero ZCOUNT calls
  for 100 joins, 10 draws, and 100-client sync. 1,000 local deliveries: p95 26.24ms,
  max 29.98ms. 50-client resume storm: 173ms. Redis pause/recovery passed fail-closed.
- Integration harness now accepts REDIS_CONTAINER for isolated outage tests and asserts
  that all regression findings are false. Set REDIS_URL to the matching container port.

No Vercel project link, VERCEL_TOKEN or REDIS_URL was present in this session. Live TLS
Redis/Vercel deployment, rotation and production latency remain unverified. Existing QA
reports remain the independent gatekeeper's record; these results are implementer checks.
- Headless Edge E2E: both multiplayer AUTO/custom-pattern and MANUAL/refresh/role-isolation/socket-rotation flows passed (2/2).

## Live Vercel verification - 2026-12-01

Selected project: pegasus17/pegasus-bingo-bonanza-8xq5.
Production: https://pegasus-bingo-bonanza-8xq5.vercel.app

- CLI 68.0.0 authenticated as joshuanepomuceno. Official Codex Vercel plugin installed;
  shared MCP endpoint configured and OAuth completed. MCP tools are not loaded in the
  current session, so list_teams was not verified through MCP.
- Fixed startup HTTP 500 by setting HTTPS APP_ORIGIN and separate Production/Preview
  ROOM_NAMESPACE values. Existing REDIS_URL was retained; no credentials were committed.
- Production protocol smoke passed: create/join replay, competing draw conflict,
  private sync, claim/review, resume and presence. Remote mode does not prove instance
  placement or inspect encrypted Redis records.
- Live browser testing exposed first-command rejection while Redis connected during
  cold starts. Commit a08ee6a adds a bounded 3-second startup wait; long outages still
  return retryable SERVICE_UNAVAILABLE. Typechecks and 29 unit tests passed.
- Deployment dpl_8PT4hmmfaK8yBTKTAdzMvAUQ3ACv is Ready with that fix.
- Live Edge browser flow passed: 1 host + 5 mobile players, QR deep link, 3 cards/player,
  custom-pattern AUTO claim, inspector, acceptance, winner banner and identical cards
  after refresh. Run with SMOKE_URL set using:
  node --import tsx --test qa/e2e/live-deployment.ts
- Measured five-player DOM propagation was 2386ms. The <200ms performance target FAILED;
  this test reports the measurement separately from functional gameplay assertions.

Remaining release gates: diagnose cloud latency/Redis region and round trips; Preview
verification; maximum-lifetime rotation; cross-deployment room survival; independent QA
sign-off. Production functional success is not full release approval.
