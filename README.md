# Bingo Bonanza

Real-time 75-ball multiplayer Bingo, planned for Vercel deployment.

Phase 1 independent review is approved. The Phase 2 Redis/Socket.IO backend is
implemented and locally tested; the React frontend is implemented and locally tested. No deployment
has been made. See the [backend](docs/BACKEND_HANDOFF.md) and [frontend](docs/FRONTEND_HANDOFF.md) handoffs.

- `shared/types.ts`: role-aware room state and typed Socket.IO protocol.
- `shared/patterns.ts`: 19 presets and default room configuration.
- `API_CONTRACT.md`: validation, authorization, lifecycle and recovery rules.
- `docs/VERCEL.md`: deployment design and required shared storage.
- `client/`, `server/`, `qa/`: implementation and verification boundaries.

Use Node 22.14+ and npm. On Windows PowerShell use `npm.cmd` if npm.ps1 is blocked.

```sh
npm install
npm run typecheck
npm test
```

Phases: (1) architecture and review; (2) backend/client implementation plus Vercel
preview proof; (3) integration, security, latency and multi-client QA;
(4) fixes, regression and release. Runtime dev scripts arrive in Phase 2.
Backend startup: configure REDIS_URL and APP_ORIGIN in `.env`, then run
`npm run dev:server`. See [server instructions](server/README.md).
