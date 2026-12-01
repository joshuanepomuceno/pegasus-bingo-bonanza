# Vercel deployment architecture

Decision recorded 2026-12-01. Frontend: React/Vite static build. Backend: Node
Socket.IO Vercel Function. One repository/project, with `api/socket-io.ts` as the
planned function entry and `dist/` as the frontend output. SPA rewrites must exclude
the socket endpoint. Actual build scripts and vercel.json arrive with Phase 2.

Vercel's October 20, 2026 changelog announces general WebSocket availability:
https://vercel.com/changelog/websocket-support-is-now-generally-available

The implementation guide documents Socket.IO websocket-only transport, Fluid
Compute, bounded connection lifetime and external shared state:
https://vercel.com/kb/guide/do-vercel-serverless-functions-support-websocket-connections

The guide still uses beta wording; the newer changelog supersedes that status.
Confirm account support and current limits with a preview smoke deployment in
Phase 2. Do not depend on uninterrupted sockets or a single function instance.

Production requires a TLS Redis service with transactions and actual pub/sub,
reachable by every function instance. A REST-only Redis client is not a Socket.IO
pub/sub adapter. Select and provision the compatible service before deployment;
no external account, service or paid plan has been created in Phase 1.

Use the Socket.IO Redis adapter for cross-instance fan-out, plus a separate room
store for atomic domain state. An adapter alone does not persist game state.
Local memory adapters may be used for unit tests only. Check expired rooms and
lease-based presence without assuming a background process survives.

Deployment checks: Fluid Compute enabled; frontend/socket routing; Redis TLS and
pub/sub support; separate preview/production namespaces; origin allowlist;
server-only REDIS_URL; correct APP_ORIGIN; reconnect after maximum duration; room
survival across deploys; multi-instance draw/claim races; same-region latency.
The master plan's <200ms target is a measurement goal, not an untested guarantee.

## Phase 2 implementation update (2026-12-01)

The backend entry and `vercel.json` now exist. The entry exports the HTTP server; only
`server/src/local.ts` listens. Both full and mount-stripped Socket.IO paths are accepted
locally. The SPA fallback excludes API routes. Preview routing remains unproven until
an actual deployment smoke test succeeds.

Cross-instance delivery uses a dedicated Redis Pub/Sub room-invalidation channel instead
of the Socket.IO Redis adapter: each instance hydrates only its local principals. Redis
is required before startup. Set REDIS_URL (TLS), APP_ORIGIN and an environment-specific
ROOM_NAMESPACE. Preview also permits server-provided VERCEL_URL/VERCEL_BRANCH_URL origins.
See `BACKEND_HANDOFF.md` for deployment inputs and remaining verification gates.

Phase 4: presence members now share one sorted set per room; heartbeat hydration is
batched per room. The Vercel entry no longer awaits Redis during module initialization;
commands fail closed with retryable SERVICE_UNAVAILABLE until Redis is ready. Platform
IP headers are trusted only with VERCEL=1. Default development origins include 4173 and
5173 on localhost/127.0.0.1 unless APP_ORIGIN is explicitly configured.
