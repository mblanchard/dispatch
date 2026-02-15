# Dispatch

![Dispatch](images/dispatch.png)


Agent orchestration and monitoring service for running coding agents (Claude Code and Codex) against isolated git worktrees.

## What It Does

- Accepts work contracts over HTTP.
- Queues and executes sessions with concurrency limits.
- Routes work to the requested adapter (`claude-code` or `codex`).
- Tracks session lifecycle in SQLite.
- Cleans up successful worktrees and preserves failed ones for debugging.
- Exposes queue, health, and worktree cleanup APIs.
- Streams interactive session output/events over WebSocket.

## Quick Start

### 1. Install

```bash
npm install
```

### 2. Configure

Create `config.json` in the project root. Minimal example:

```json
{
  "port": 3001,
  "max_concurrent_sessions": 5,
  "max_queue_depth": 100,
  "data_dir": "./data",
  "default_timeout_minutes": 60,
  "log_level": "info"
}
```

Optional: set `DISPATCH_API_TOKEN` to require bearer auth on mutation endpoints (`POST/PUT/PATCH/DELETE`).

### 3. Run

```bash
npm run dev
```

Server starts on `http://localhost:3001` by default.

### 4. Submit Work

```bash
curl -X POST http://localhost:3001/work \
  -H "Content-Type: application/json" \
  -d '{
    "task_id": "demo-1",
    "agent_type": "claude-code",
    "mode": "automated",
    "kind": "implement",
    "repo": "C:/path/to/repo",
    "input": { "prompt": "Create hello.txt with Hello" }
  }'
```

Poll session status:

```bash
curl http://localhost:3001/work/<session_id>
```

## Engineer Onboarding Checklist

Use this as a fast first-run path.

1. Install dependencies:
```bash
npm install
```
2. Create `config.json` from the example in this README.
3. Start the service:
```bash
npm run dev
```
4. Verify service health:
```bash
curl http://localhost:3001/health
```
5. Submit one minimal work contract:
```bash
curl -X POST http://localhost:3001/work \
  -H "Content-Type: application/json" \
  -d '{
    "task_id": "onboard-1",
    "agent_type": "claude-code",
    "mode": "automated",
    "kind": "implement",
    "repo": "C:/path/to/repo",
    "input": { "prompt": "Create onboarding.txt with text: onboard ok" }
  }'
```
6. Poll to terminal state:
```bash
curl http://localhost:3001/work/<session_id>
```
7. Check queue status:
```bash
curl http://localhost:3001/queue
```
8. Run local quality checks:
```bash
npm run lint
npm run test
```

### Done Criteria For Onboarding

- `/health` responds and required adapter is healthy.
- submitted session reaches a terminal state (`completed`, `failed`, or `cancelled`).
- queue endpoint responds and shows expected depth/activity.

### First Failure Triage

1. If startup fails, validate `config.json` and `DISPATCH_*` env values.
2. If adapter is unhealthy, confirm CLI install/auth and `claude_path`/`codex_path`.
3. If work submission returns `401`, set or fix `Authorization: Bearer <token>` for `DISPATCH_API_TOKEN`.
4. If worktree cleanup fails, inspect `GET /worktrees/orphaned` and clean manually with `DELETE /worktrees/:sessionId`.
5. If queue stalls, inspect `/queue` for `paused=true` and `/health` for adapter degradation.

## WebSocket

Dispatch shares HTTP and WebSocket on the same port.

- URL: `ws://localhost:3001`
- Client messages include `subscribe`, `unsubscribe`, `input`, `resize`, `subscribe_events`, `unsubscribe_events`, `ping`.
- Server messages include `output`, `status`, `exit`, `history`, `event`, `event_history`, `pong`, `error`.

## Authentication

- If `DISPATCH_API_TOKEN` is not set: auth is disabled.
- If set: mutation methods require `Authorization: Bearer <token>`.
- Read endpoints (`GET`) remain open by default.

## Core Endpoints

- `POST /work` submit work
- `GET /work/:id` session status
- `DELETE /work/:id` cancel session
- `GET /queue` queue depth and pending items
- `GET /health` adapter and system health
- `GET /worktrees/orphaned?repo=...` list orphaned worktrees
- `DELETE /worktrees/:sessionId` manual worktree cleanup

## Docs

- `docs/API.md` HTTP and WebSocket contract
- `docs/CONFIGURATION.md` config file and environment variables
- `docs/OPERATIONS.md` runbook, troubleshooting, and maintenance
- `docs/E2E_TESTING.md` end-to-end test guidance
- `CONTRIBUTING.md` engineering standards

## Scripts

```bash
npm run dev
npm run build
npm run test
npm run test:e2e
npm run lint
```
