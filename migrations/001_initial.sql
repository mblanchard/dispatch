-- Initial schema for Dispatch
-- Creates sessions and work_queue tables

-- Sessions table: stores work contracts and their execution state
CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,

    -- Work contract fields (denormalized)
    task_id TEXT NOT NULL,
    project_id TEXT,
    agent_type TEXT NOT NULL DEFAULT 'claude-code',
    mode TEXT NOT NULL,
    kind TEXT NOT NULL,

    -- Workspace
    repo TEXT NOT NULL,
    workspace TEXT,
    worktree_path TEXT,

    -- Input (JSON serialized)
    input_json TEXT NOT NULL,
    constraints_json TEXT,
    acceptance_json TEXT,

    -- Callback
    callback_url TEXT,
    callback_attempts INTEGER NOT NULL DEFAULT 0,
    callback_success INTEGER NOT NULL DEFAULT 0,

    -- Session state
    status TEXT NOT NULL DEFAULT 'queued',
    pid INTEGER,
    exit_code INTEGER,
    error_message TEXT,

    -- Timestamps (ISO 8601 strings)
    created_at TEXT NOT NULL,
    started_at TEXT,
    completed_at TEXT
);

-- Index for querying by status (common operation)
CREATE INDEX IF NOT EXISTS idx_sessions_status ON sessions(status);

-- Index for querying by task_id (lookup by client ID)
CREATE INDEX IF NOT EXISTS idx_sessions_task_id ON sessions(task_id);

-- Work queue table: tracks queued work with FIFO ordering
CREATE TABLE IF NOT EXISTS work_queue (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL UNIQUE,
    priority INTEGER NOT NULL DEFAULT 0,
    queued_at TEXT NOT NULL,

    FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
);

-- Index for efficient dequeue: highest priority first, then oldest
CREATE INDEX IF NOT EXISTS idx_work_queue_priority_time
    ON work_queue(priority DESC, queued_at ASC);

-- Migrations tracking table
CREATE TABLE IF NOT EXISTS migrations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE,
    applied_at TEXT NOT NULL
);
