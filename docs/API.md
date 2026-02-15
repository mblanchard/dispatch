# API Reference

## Base URL

- HTTP: `http://<host>:<port>`
- WebSocket: `ws://<host>:<port>`

## Authentication

Auth is controlled by `DISPATCH_API_TOKEN`.

- Unset: all requests allowed.
- Set: mutation methods require `Authorization: Bearer <token>`.
- Protected methods: `POST`, `PUT`, `PATCH`, `DELETE`.
- `GET` routes do not require auth by default.

401 response shape:

```json
{
  "error": "unauthorized",
  "message": "Authorization header required"
}
```

## REST Endpoints

### POST `/work`

Submit a work contract.

Request body:

```json
{
  "task_id": "task-123",
  "project_id": "project-a",
  "agent_type": "claude-code",
  "mode": "automated",
  "kind": "implement",
  "repo": "C:/repo",
  "workspace": "optional/path",
  "input": {
    "prompt": "Implement feature X",
    "jira": "https://jira/...",
    "context": ["optional", "context"]
  },
  "constraints": {
    "timeout_minutes": 30,
    "additional_tools": ["tool-a"]
  },
  "acceptance": {
    "requirements": ["req-1"],
    "tests": ["npm test"]
  },
  "callback_url": "https://example.com/callback"
}
```

Success `202`:

```json
{ "session_id": "<uuid>" }
```

Common errors:

- `400` validation or adapter error
- `503` queue full
- `500` internal error

### GET `/work/:id`

Returns session status from in-memory state or database history.

Success `200`:

```json
{
  "id": "<uuid>",
  "task_id": "task-123",
  "project_id": "project-a",
  "status": "running",
  "pid": 12345,
  "worktree_path": "C:/...",
  "created_at": "2026-02-13T22:00:00.000Z",
  "started_at": "2026-02-13T22:00:02.000Z",
  "completed_at": null,
  "exit_code": null,
  "error": null
}
```

Error `404` if not found.

### DELETE `/work/:id`

Cancels queued or running session.

Success `200`:

```json
{ "success": true }
```

Common errors:

- `400` invalid state (already terminal)
- `404` not found

### GET `/queue`

Returns queue and active execution status.

Success `200`:

```json
{
  "depth": 3,
  "active_count": 2,
  "max_concurrent": 5,
  "paused": false,
  "items": [
    {
      "session_id": "<uuid>",
      "task_id": "task-1",
      "project_id": "project-a",
      "queued_at": "2026-02-13T22:00:00.000Z"
    }
  ]
}
```

### GET `/health`

Returns adapter and service health.

Success `200` or `503`:

```json
{
  "status": "healthy",
  "uptime": 123.45,
  "message": "All adapters healthy",
  "adapters": {
    "claude-code": {
      "healthy": true,
      "message": "Claude Code adapter is ready",
      "capabilities": ["interactive", "automated", "jsonl_events"],
      "validation_status": "validated"
    }
  },
  "queue": {
    "depth": 0,
    "paused": false
  },
  "sessions": {
    "active": 0,
    "running": 0
  }
}
```

Notes:

- HTTP `503` is returned when required adapter health is failing.
- During graceful shutdown, middleware returns `503` with `Retry-After`.

### GET `/worktrees/orphaned`

Lists orphaned dispatch worktrees.

Query params:

- `repo` optional. If omitted, falls back to `default_repo` from config.

Success `200`:

```json
{
  "orphaned": [
    {
      "path": "C:/.../worktrees/<session-id>",
      "sessionId": "<uuid>",
      "ageInDays": 8,
      "isStale": true
    }
  ],
  "total": 1,
  "stale": 1
}
```

Common errors:

- `400` when neither `repo` nor `default_repo` is configured
- `500` internal error

### DELETE `/worktrees/:sessionId`

Manual cleanup for a non-running session worktree.

Success `200`:

```json
{ "success": true, "path": "C:/..." }
```

Common errors:

- `400` session is still running
- `404` unknown session or no worktree
- `500` cleanup failure

## Shutdown Behavior

When shutdown starts:

- All routes return `503` with body:

```json
{
  "error": "Service shutting down",
  "retry_after": 60
}
```

- Header `Retry-After` is set.

## WebSocket Protocol

Connect to `ws://<host>:<port>`.

Client messages:

```json
{ "type": "subscribe", "sessionId": "<uuid>" }
{ "type": "unsubscribe", "sessionId": "<uuid>" }
{ "type": "input", "sessionId": "<uuid>", "data": "..." }
{ "type": "resize", "sessionId": "<uuid>", "cols": 120, "rows": 40 }
{ "type": "subscribe_events", "sessionId": "<uuid>", "filter": { "types": ["tool_start"] } }
{ "type": "unsubscribe_events", "sessionId": "<uuid>" }
{ "type": "ping" }
```

Server messages include:

- `subscribed`, `unsubscribed`
- `output`, `history`
- `status`, `exit`
- `event`, `event_history`
- `pong`, `error`