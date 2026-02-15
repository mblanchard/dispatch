# Architecture

This document describes how Dispatch is wired today, based on `createApp` and service implementations.

## High-Level Components

- `ConfigService`: loads and validates config (`config.json` + env overrides)
- `DatabaseService`: SQLite persistence + migrations
- `SessionManager`: in-memory session state + lifecycle transitions + git completion metadata
- `GitService`: worktree creation/removal and git operations
- `AdapterRegistry`: adapter registration, lookup, capability and health checks
- `WorkQueueService`: queue orchestration, concurrency, adapter start/stop coordination
- `TimeoutService`: periodic timeout enforcement
- `ShutdownService`: graceful shutdown orchestration
- `RecoveryService` + `ReconciliationService`: restart recovery and reconciliation
- `WorktreeCleanupService`: completion cleanup, orphan scan, deferred cleanup retries
- `CallbackService`: completion/failure callbacks
- `WebSocketHandler`: PTY and event streaming

## App Wiring (`createApp`)

```text
ConfigService
  -> DatabaseService (runMigrations)
  -> GitService
  -> SessionManager
  -> AdapterRegistry (ClaudeCodeAdapter, CodexAdapter)
  -> WorkQueueService
  -> RecoveryService (with ReconciliationService)
  -> TimeoutService
  -> CallbackService
  -> WorktreeCleanupService
  -> ShutdownService
  -> Express routes + WebSocketHandler
```

## Request/Execution Flow

### 1. Submit Work

`POST /work` -> `WorkQueueService.submit(contract)`

- validates contract schema
- validates adapter availability/capability
- checks queue depth limit
- creates session (`SessionManager.createSession`)
- enqueues session ID in `work_queue`
- triggers async queue processing

### 2. Queue Processing

`WorkQueueService.processQueue()` loop:

- exits early if paused or already processing
- enforces `max_concurrent_sessions`
- avoids running multiple active sessions for same `project_id`
- dequeues eligible session
- starts session via selected adapter (`agent_type` default `claude-code`)

### 3. Session Start

`WorkQueueService.startSession(sessionId)`:

- creates git worktree (`GitService.createWorktree`)
- passes worktree as workspace in contract
- starts adapter session and stores `SessionHandle`
- marks session `running` in memory + DB
- subscribes to adapter exit callback

### 4. Session Exit

adapter `onExit` -> `WorkQueueService.handleSessionExit`:

- removes active handle mapping
- delegates completion to `SessionManager.completeSession`

`SessionManager.completeSession`:

- `exitCode === 0`:
  - commit/push
  - optional project merge
  - capture diff metadata
  - mark `completed`
- `exitCode !== 0`:
  - mark `failed`

Events emitted:

- `sessionCompleted`
- `sessionFailed`

## Event-Driven Side Effects

`sessionCompleted/sessionFailed` listeners (wired in `createApp`):

- `CallbackService.notify(session)`
- `WorktreeCleanupService.onSessionComplete(event)`
- `WorkQueueService` wakes queue on completion/failure
- metrics wiring updates counters and event stats

## Session State Model

Primary states:

- `queued`
- `running`
- `completed`
- `failed`
- `cancelled`

Canonical transitions:

- `queued -> running`
- `running -> completed`
- `running -> failed`
- `queued|running -> cancelled`

Terminal states are persisted in DB for historical queries.

## Timeout Path

`TimeoutService` interval checks active running sessions:

- determines effective timeout from contract or default config
- resolves adapter by session `agent_type`
- calls `adapter.stop(session.id, true)` for graceful termination
- marks session failed with timeout reason

## Shutdown Path

Signal handlers call `ShutdownService.shutdown(signal)`:

1. set shutting-down flag
2. pause queue
3. wait for running sessions up to timeout
4. force-stop remaining running sessions by adapter
5. close websocket server
6. close HTTP server
7. close database
8. run additional cleanup (e.g., timeout service stop, telemetry shutdown)

During shutdown, middleware returns `503` + `Retry-After` for incoming requests.

## Recovery Path (Startup)

`startup()` in `createApp`:

1. `RecoveryService.recover()`
   - reconcile sessions left in `running`
   - restore queued sessions into `SessionManager` memory if still queued in DB
2. start timeout service
3. run adapter dependency health checks
4. scan orphaned worktrees (log only)
5. start deferred cleanup timer

## Worktree Lifecycle

- worktree created at session start
- successful completion attempts cleanup via `WorktreeCleanupService`
- failed/cancelled sessions preserve worktree for triage
- cleanup failures enter deferred in-memory queue with periodic retry
- orphan scan endpoint supports manual operator cleanup

## WebSocket Architecture

`WebSocketHandler` shares HTTP server port.

Supports:

- PTY subscriptions (`subscribe`, `input`, `resize`)
- event subscriptions (`subscribe_events` with optional type filter)
- history replay and event buffer
- ping/pong heartbeat and stale client termination

## Key Boundaries

- `SessionManager` owns session state transitions and completion metadata.
- `WorktreeCleanupService` owns worktree cleanup policy.
- `WorkQueueService` owns queue scheduling and adapter start/stop orchestration.
- `AdapterRegistry` is the only adapter resolution surface.
- route handlers should stay thin and delegate business logic to services.