# Operations Runbook

## Start and Stop

### Start (development)

```bash
npm run dev
```

### Start (built artifact)

```bash
npm run build
npm run start
```

### Graceful shutdown

Send `SIGTERM` or `SIGINT`.

Shutdown sequence:

1. reject new requests (`503` with `Retry-After`)
2. pause queue
3. wait for running sessions up to configured timeout
4. force-stop remaining sessions
5. close WebSocket server, HTTP server, database, telemetry

## Data and State

Default data location is `./data`.

- SQLite: `data/dispatch.db`
- WAL files: `data/dispatch.db-wal`, `data/dispatch.db-shm`
- Worktrees: `data/worktrees/<session-uuid>`

## Migrations

Migrations run at startup from `<repo>/migrations`.

- Missing migration directory is fatal and startup fails fast.
- If you embed Dispatch via `createApp`, you can pass `migrationsDir` explicitly.

## Health and Readiness

Use `GET /health`.

- `status=healthy` means required adapters are healthy.
- `status=degraded` means queue is paused.
- `status=unhealthy` returns HTTP `503`.

Adapter fields include:

- `healthy`
- `message`
- `capabilities`
- `validation_status`

## Recovery Behavior

On startup:

- previously `running` sessions are reconciled
- queued sessions in DB queue are restored to in-memory state
- orphaned worktrees are scanned and logged
- deferred cleanup timer starts

## Worktree Cleanup Model

- Successful sessions: worktree cleanup attempted automatically.
- Failed/cancelled sessions: worktree is preserved for debugging.
- Cleanup failures are added to deferred retry queue.
- Deferred queue is in-memory and retried periodically.

Manual tools:

- `GET /worktrees/orphaned?repo=...`
- `DELETE /worktrees/:sessionId`

## Authentication Operations

Set `DISPATCH_API_TOKEN` to enforce bearer auth on mutation routes.

Example:

```bash
curl -X POST http://localhost:3001/work \
  -H "Authorization: Bearer $DISPATCH_API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"task_id":"t1","mode":"automated","kind":"implement","repo":"C:/repo","input":{"prompt":"test"}}'
```

If token is unset, mutation routes are open.

## Logging and Observability

- Structured logs via pino.
- Set `LOG_FORMAT=pretty` for local readability.
- Set `LOG_LEVEL=debug` for troubleshooting.
- Optional OpenTelemetry via `OTEL_*` env vars.

## Common Troubleshooting

### Startup fails with config error

- Validate `config.json` values and `DISPATCH_*` env vars.
- Ensure you are running from project root or that env overrides are complete.

### Startup fails due to migrations directory

- Confirm `migrations/` exists in repo.
- For embedded usage, pass `migrationsDir` to `createApp`.

### Sessions time out or get stuck

- Check adapter health in `/health`.
- Check logs for termination errors and session IDs.
- Confirm CLI tools are installed and authenticated.

### Worktree cleanup fails on Windows

- File locks from child processes are common.
- Use orphan listing endpoint and manual delete endpoint.
- Retry after processes release handles.

### Queue is not progressing

- Check `/queue` for `paused=true`.
- Check shutdown state and recent errors.
- Verify `max_concurrent_sessions` and adapter availability.

## Handy Commands

```bash
npm run lint
npm run test
npm run test:e2e
npm run test:e2e:claude
npm run test:e2e:codex
```

Manual API smoke tests:

- `scripts/manual-test.sh`
- `scripts/manual-test.ps1`