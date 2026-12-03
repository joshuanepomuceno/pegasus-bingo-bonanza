# Bingo Bonanza protocol v1

Status: Phase 1 approved with QA guardrails; Phase 2 backend implemented locally. Canonical definitions:
`shared/types.ts`; preset definitions: `shared/patterns.ts`. Update this document
and both implementations together for contract changes. See docs/BACKEND_HANDOFF.md.

## Transport and identity

Socket.IO, websocket transport only, path `/api/socket-io/socket.io`. Local development
uses the same path on the local server. Require TLS in production and an explicit
origin allowlist. Each socket authenticates into one room/role via ROOM_CREATE,
PLAYER_JOIN, or SESSION_RESUME; reject re-binding to a different principal. Identical
create/join retries and same-principal resume are allowed, with fresh hydration.
Tokens never appear in URLs, logs, room broadcasts, or public state. Generate
256-bit opaque random bearer tokens; store their hashes. A playerId is not a credential.
GM and player tokens expire with the room. No account-based recovery in v1.

All commands use a UUID requestId and protocolVersion: 1, and receive exactly one
Socket.IO acknowledgement shaped as `{ok:true,data:...}` or
`{ok:false,error:{code,message,retryable}}`. Validate at runtime before executing.
Error codes are exhaustive in shared/types.ts. Unknown events are ignored.

| Command | Role / allowed state | Additional payload | Success data |
|---|---|---|---|
| ROOM_CREATE | Unauthenticated | config | gmToken, joinUrl, GM snapshot |
| PLAYER_JOIN | Unauthenticated / lobby; active or paused if late join enabled | roomCode, playerName | playerToken, player snapshot |
| SESSION_RESUME | Unauthenticated / any unexpired state | roomCode, token | role-specific snapshot |
| ROOM_SYNC_REQUEST | Member / any | roomCode | role-specific snapshot |
| ROOM_CONFIGURE | GM / lobby with no players | roomCode, expectedRevision, config | room |
| GAME_START | GM / lobby with at least one player | roomCode, expectedRevision | room |
| GAME_PAUSE | GM / in progress | roomCode, expectedRevision | room |
| GAME_RESUME | GM / paused | roomCode, expectedRevision | room |
| GAME_END | GM / lobby, active or paused | roomCode, expectedRevision | room |
| NUMBER_DRAW | GM / in progress | roomCode, expectedRevision | room |
| BINGO_CLAIM | Player / active or paused | roomCode, cardId, patternId, daubedNumbers | claim |
| CLAIM_REVIEW | GM / active, paused or ended | roomCode, expectedRevision, claimId, decision | claim |

Only one round per room in v1. Create a new room for another round. Settings lock
when the first player joins, avoiding silently replacing issued cards. Ending is
terminal; reviewing a claim does not automatically end the game. Auto-draw is
deferred: initial release uses the GM draw button, with no in-process timers.

## Validation and game rules

- 75-ball only, 1–6 cards/player; maximum 100 players/room for initial release.
- Trim nicknames to 1–32 Unicode code points; reject control characters. Duplicate
  names are allowed; identity is the server-issued player ID. Render names as text.
- Room codes: 8 uppercase characters from `ABCDEFGHJKLMNPQRSTUVWXYZ23456789`,
  allocated atomically with collision retry. Join input is trimmed and uppercased.
- Select 1–32 unique patterns. Matrices are exactly 5x5 booleans with at least one
  required non-center cell. Preset IDs must match canonical matrices. Custom IDs
  start with `custom-`, total ID length <=64; name 1–80 and description <=240 characters.
- Each card has 25 cells, center [2,2] null and no other null. Columns B/I/N/G/O
  use 1–15/16–30/31–45/46–60/61–75 with no repeated number. Generate using
  cryptographic unbiased randomness; enforce unique whole grids within a room.
- Draw from remaining numbers with cryptographic unbiased randomness. Commit the
  draw atomically; after 75 draws return NUMBERS_EXHAUSTED without a state change.
- Standard Line is a UI group selecting all 12 distinct line patterns. Postage
  Stamp selects four distinct corner 2x2 alternatives. A single matrix means AND
  across its true cells, never OR between rows. Center FREE is always satisfied.
- Marking is always MANUAL: players find and daub each called number themselves,
  and only daubed, called cells plus FREE count. Nothing is marked or claimed on a
  player's behalf. The player card does not reveal which cells were called; tapping
  an uncalled number is refused. The server stores every new room as MANUAL (a
  legacy AUTO request is accepted and stored as MANUAL), and clients treat old AUTO
  rooms as MANUAL. Preserve daubs locally across refresh. Late joiners receive
  the complete history and can win against it.
- Payload limit 16 KiB, daubedNumbers <=24 unique integers 1–75. Apply per-IP
  admission and per-session command rate limits (initial defaults: creation 5/min,
  joining 150/min/IP, authenticated commands 20/sec/principal; tune after load tests).
  Valid resumes use a separate 30/min/principal bucket, independent of venue join bursts.

## Claims and visibility

Client detection remains client-side. On each submitted claim the server verifies
ownership, active pattern, and coverage of all required cells using its stored
card and draw history. This limited verification is essential; merely checking
that submitted numbers were called would permit an empty or incomplete claim.
Claims must contain the required daubed numbers. Every submitted number must belong to this
card and have been called. Reject invalid claims with INVALID_CLAIM. Accepted
queue entries have isValidNumbers/isValidPattern true, but still await GM review.
Snapshots, names, coordinates and timestamps are server-derived, never client-trusted.
Manual mode cannot prove a human actually tapped a cell; it validates reported marks.

Deduplicate claims by (room, player, card, pattern) until room expiry; return the
original claim on repeats without notifications. A reviewed decision is final;
repeat same decision succeeds, opposite decision returns CONFLICT. No unique
first-winner rule: multiple legitimate winners can be reviewed.

ROOM_SYNC is sent individually after each committed mutation and on hydration.
GM snapshots include all claims, player snapshots only their own cards and claims.
Public RoomState contains no cards, tokens or claims. CLAIM_RECEIVED goes only to
the GM; CLAIM_UPDATED goes to GM and owning player. NUMBER_DRAWN goes to all room
members. Claim-related event envelopes carry roomCode and revision. These events
are UI hints; snapshots are the authoritative recovery path.

## Atomicity, retries, reconnection and expiry

Persist room state, issued cards, token hashes and idempotency records externally.
Serialize each room mutation using Redis CAS/transactions or a Lua script. Commit
revision increments and command result atomically, before publishing notifications.
Check duplicate requestId before expectedRevision. Cache exact results through room
expiry, including credentials for creation/join retries in private storage. For
unauthenticated create/join, scope requestId by command and treat the UUID as a
temporary secret; reject reuse with a different payload. Authenticated requests
are scoped by principal/room/command. Never expose this cache publicly.

A stale expectedRevision returns CONFLICT: resync and ask the UI to retry a new
intent with a new requestId. An acknowledgement timeout retries the same requestId
and same payload. Reconnect with exponential backoff plus jitter (1–30 seconds),
SESSION_RESUME, then restore the entire snapshot. Do not generate new cards on resume.
Cache credentials in browser storage; cached grids cannot override server state.

Revision starts at 1 and increases for configure, join, start, pause, resume, end and
draw. Claims, claim review and presence do not increase revision. Merge claims by ID
monotonically, including at equal revisions; never regress final decisions to PENDING.
Ignore older
snapshots; equal revision may hydrate private state. Subscribe before reading the
snapshot and buffer newer events while hydrating. After gaps, request full sync.
Because publication can fail after commit, also sync every 15 seconds while
connected; pub/sub is not a durable event log. UI feedback deduplicates by claim ID
and draw history length. NUMBER_DRAWN must not suppress same-revision ROOM_SYNC.

Presence uses per-socket 60-second leases, refreshed every 20 seconds; a player is
connected if any lease is live. Multiple tabs resume the same identity. Disconnect
never deletes cards or players. GM disconnect does not end or pause the game.
Rooms expire at a fixed 24 hours after creation (epoch milliseconds, UTC). Store
expiry on all associated keys; check it on each command. Periodic sync/heartbeat
must close expired sessions even if Redis expiry produces no notification.
Missing/expired codes can both return ROOM_NOT_FOUND when expiry metadata is gone.
Redis outage fails closed with retryable SERVICE_UNAVAILABLE; never use split local
state as fallback. Isolate preview and production namespaces and protocol versions.

## Sample payloads

Join command:
```json
{"protocolVersion":1,"requestId":"628df418-a6d7-47de-b47b-2f59343dc217","roomCode":"ABCD2345","playerName":"Jamie"}
```
Draw command (socket already authenticated as GM):
```json
{"protocolVersion":1,"requestId":"2a39eb14-b49c-4f19-aa56-c72bfaed476a","roomCode":"ABCD2345","expectedRevision":7}
```
Claim command:
```json
{"protocolVersion":1,"requestId":"531ebc56-74ef-4781-8323-5bd3ecc66539","roomCode":"ABCD2345","cardId":"card-1","patternId":"row-1","daubedNumbers":[3,18,31,50,65]}
```
Failure acknowledgement:
```json
{"ok":false,"error":{"code":"CONFLICT","message":"Room changed. Sync and retry.","retryable":true}}
```
Draw notification:
```json
{"roomCode":"ABCD2345","revision":8,"number":42,"history":[3,42]}
```
