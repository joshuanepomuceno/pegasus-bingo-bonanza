# Backend Phase 2

Implementation lives in `src/`; `api/socket-io.ts` exports the HTTP server without listening.
Shared schema and preset files remain frozen. See `../docs/BACKEND_HANDOFF.md` for verification and outstanding gates.

## Local startup

Use Node 22.14+ and npm. Copy `.env.example` to `.env`, then set:

```text
REDIS_URL=redis://127.0.0.1:6380
APP_ORIGIN=http://localhost:5173
ROOM_NAMESPACE=bingo-local-v1
```

A standalone Redis 7+ server with Lua and Pub/Sub is required. For Docker:

```sh
docker run --detach --rm --name bingo-local-redis -p 127.0.0.1:6380:6379 redis:7-alpine
npm run dev:server
```

The server listens on 127.0.0.1:3001. Set PORT to override. The client dev proxy forwards
`/api/socket-io` to this port. WebSocket clients must send the configured Origin.
Production requires HTTPS APP_ORIGIN, rediss:// REDIS_URL and an explicit namespace.

## Verification

```sh
npm run typecheck:server
npm test
npm run smoke:server
npm run test:server:concurrency
```

Smoke and concurrency scripts use REDIS_URL or localhost:6380, create random test
namespaces, and remove only their own test keys. Smoke starts two temporary app instances.
Set SMOKE_URL to test an already running server/Preview; set APP_ORIGIN to its allowed
origin. Remote smoke creates one room that expires after 24 hours.

## Implementation notes

Redis is the sole authority; outages fail closed. Room mutations and encrypted replay
records commit together in Lua using a full-document compare-and-set. The full document
comparison serializes claims even when public revision does not change. Collision retries
are bounded. This is optimistic CAS, not a lock with a lease that can expire mid-command.

Keys share a namespace hash tag. Use a standalone Redis endpoint; Redis Cluster discovery
is not implemented. Fixed expiry applies to rooms, replay records and presence leases.
Short-lived rate-limit keys have their own window TTL. Request IDs are temporary secrets:
never log payloads. Replay credentials are AES-GCM encrypted with an HKDF request-ID key.

Pub/Sub carries only room codes. Each instance reads current room/presence once per
coalesced notification and emits role-filtered snapshots to its own connected sockets.
Socket.IO rooms are joined before hydration. No Redis Socket.IO adapter is needed because
no transport emit is expected to cross instances; the dedicated subscriber handles fan-out.
Periodic 15-second hydration recovers missed publications and checks expiry.

Public revision changes for create/configure/join/start/pause/resume/end/draw only.
Claims and claim decisions do not increment it. Frontend must merge claims monotonically.
Presence uses per-socket Redis sorted-set leases (60 seconds), refreshed every 15 seconds.
