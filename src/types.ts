/**
 * Core type definitions for Dispatch.
 *
 * These types form the contract between Dispatch and its clients.
 * All types are referenced by subsequent tasks in the system.
 */

import type { AgentEvent } from './adapters/types.js';

// ============================================================================
// Configuration Types
// ============================================================================

/**
 * Log level for structured logging.
 */
export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

/**
 * Application configuration.
 * Loaded from config.json with environment variable overrides.
 */
export interface AppConfig {
  /** Server port (default: 3001) */
  port: number;
  /** Maximum concurrent agent sessions (default: 5) */
  max_concurrent_sessions: number;
  /** Maximum queue depth before rejecting new work (default: 100) */
  max_queue_depth: number;
  /** Directory for SQLite database (default: ./data) */
  data_dir?: string;
  /** Path to claude CLI binary */
  claude_path?: string;
  /** Path to codex CLI binary */
  codex_path?: string;
  /** Default timeout for work execution in minutes (default: 60) */
  default_timeout_minutes: number;
  /** Logging level (default: info) */
  log_level: LogLevel;
  /** Graceful shutdown timeout in seconds (default: 30) */
  shutdown_timeout_seconds?: number;
  /** Default repository path for orphan worktree detection on startup */
  default_repo?: string;
}

// ============================================================================
// Enums
// ============================================================================

/**
 * Status of a work session through its lifecycle.
 *
 * State machine: queued -> running -> completed | failed | cancelled
 */
export type WorkStatus =
  | 'queued' // Waiting in the queue
  | 'running' // Currently being executed by an agent
  | 'completed' // Successfully finished
  | 'failed' // Execution failed (non-zero exit code or error)
  | 'cancelled'; // Cancelled by user or system

/**
 * Type of agent runtime to use for task execution.
 * Extensible for future agent integrations.
 */
export type AgentType = 'claude-code' | 'codex' | 'mock';

/**
 * Classification of work being requested.
 * Helps agents understand the nature of the task.
 */
export type WorkKind =
  | 'plan' // Create implementation plans
  | 'implement' // Write new code
  | 'refactor' // Restructure existing code
  | 'debug' // Investigate and fix issues
  | 'review' // Review code or PRs
  | 'verify' // Run tests and validation
  | 'doc' // Write documentation
  | 'research' // Explore codebase or gather information
  | 'tests'; // Write or modify tests

/**
 * Mode of agent execution.
 */
export type WorkMode = 'interactive' | 'automated';

// ============================================================================
// Work Contract Types
// ============================================================================

/**
 * Input specification for a work contract.
 */
export interface WorkInput {
  /** Markdown task description */
  prompt: string;
  /** Optional Jira ticket URL */
  jira?: string;
  /** Additional context items */
  context?: string[];
}

/**
 * Constraints for work execution.
 */
export interface WorkConstraints {
  /** Maximum execution time in minutes */
  timeout_minutes?: number;
  /** MCP servers, allowed tools, web access */
  additional_tools?: string[];
}

/**
 * Acceptance criteria for work completion.
 */
export interface WorkAcceptance {
  /** Plaintext criteria */
  requirements?: string[];
  /** Commands for agent to run for validation */
  tests?: string[];
}

/**
 * A work contract submitted by clients for agent execution.
 *
 * This is the primary input type for the Dispatch service.
 */
export interface WorkContract {
  // Identification
  /** Required, client-provided unique identifier */
  task_id: string;
  /** Optional grouping for related tasks */
  project_id?: string;

  // Agent selection
  /** Agent runtime to use (default: "claude-code") */
  agent_type?: AgentType;
  /** Execution mode */
  mode: WorkMode;

  // Task classification
  /** Type of work being requested */
  kind: WorkKind;

  // Workspace
  /** Local path to git repository */
  repo: string;
  /** Worktree/branch ref (created if missing) */
  workspace?: string;

  // Input
  /** Task input specification */
  input: WorkInput;

  // Constraints
  /** Execution constraints */
  constraints?: WorkConstraints;

  // Acceptance
  /** Acceptance criteria */
  acceptance?: WorkAcceptance;

  // Notifications
  /** URL to POST on completion/failure */
  callback_url?: string;
}

// ============================================================================
// Session Types
// ============================================================================

/**
 * Runtime state of a work session.
 *
 * Tracks the execution lifecycle of a submitted work contract.
 */
export interface SessionInfo {
  /** Unique session identifier (UUID) */
  id: string;
  /** The work contract being executed */
  workContract: WorkContract;
  /** Current status */
  status: WorkStatus;
  /** Process ID of the agent (when running) */
  pid?: number;
  /** Path to the git worktree (when created) */
  worktreePath?: string;
  /** When the session was created */
  createdAt: Date;
  /** When execution started */
  startedAt?: Date;
  /** When execution completed */
  completedAt?: Date;
  /** Exit code from the agent process */
  exitCode?: number;
  /** Error message if failed */
  error?: string;
}

// ============================================================================
// Database Record Types
// ============================================================================

/**
 * Database record for a session.
 *
 * This is the persisted form of SessionInfo, with all fields serialized
 * as database-compatible types. JSON fields are stored as strings.
 */
export interface SessionRecord {
  /** Unique session identifier (UUID) */
  id: string;

  // Work contract fields (denormalized for query efficiency)
  /** Client-provided task identifier */
  task_id: string;
  /** Optional project grouping */
  project_id: string | null;
  /** Agent runtime type */
  agent_type: AgentType;
  /** Execution mode */
  mode: WorkMode;
  /** Work classification */
  kind: WorkKind;

  // Workspace
  /** Path to git repository */
  repo: string;
  /** Worktree/branch ref */
  workspace: string | null;
  /** Path to git worktree */
  worktree_path: string | null;

  // Input (JSON serialized)
  /** WorkInput as JSON string */
  input_json: string;
  /** WorkConstraints as JSON string, null if not provided */
  constraints_json: string | null;
  /** WorkAcceptance as JSON string, null if not provided */
  acceptance_json: string | null;

  // Callback
  /** URL to POST on completion/failure */
  callback_url: string | null;
  /** Number of callback attempts made */
  callback_attempts: number;
  /** Whether callback succeeded */
  callback_success: boolean;
  /** Timestamp of last callback attempt (ISO string) */
  callback_last_attempt: string | null;

  // Git info (populated on successful completion)
  /** SHA of the commit created by the agent */
  commit_sha: string | null;
  /** Branch name for this session (dispatch/{session_id}) */
  branch: string | null;
  /** Project branch if project_id specified (project/{project_id}) */
  project_branch: string | null;
  /** Number of files changed */
  files_changed: number | null;
  /** Number of insertions */
  insertions: number | null;
  /** Number of deletions */
  deletions: number | null;
  /** Full diff content (may be truncated) */
  diff: string | null;

  // Session state
  /** Current status */
  status: WorkStatus;
  /** Process ID of the agent */
  pid: number | null;
  /** Exit code from the agent process */
  exit_code: number | null;
  /** Error message if failed */
  error_message: string | null;

  // Timestamps (ISO strings)
  /** When the session was created */
  created_at: string;
  /** When execution started */
  started_at: string | null;
  /** When execution completed */
  completed_at: string | null;
}

/**
 * Database record for a queued work item.
 */
export interface QueueRecord {
  /** Auto-increment queue ID */
  id: number;
  /** Foreign key to sessions table */
  session_id: string;
  /** Priority (higher = more urgent) */
  priority: number;
  /** When the item was queued (ISO string) */
  queued_at: string;
}

// ============================================================================
// Adapter Types (re-exported from adapters/types.ts)
// ============================================================================

export type {
  AdapterCapability,
  SessionStatus as AdapterSessionStatus,
  SessionHandle,
  HealthResult,
  DependencyStatus,
  PtyStream,
  AgentEvent,
  AgentEventType,
  ThinkingEvent,
  ToolStartEvent,
  ToolEndEvent,
  FileReadEvent,
  FileWriteEvent,
  ContextUpdateEvent,
  ErrorEvent,
  CompletionEvent,
  AgentAdapter,
} from './adapters/types.js';

export {
  isToolEvent,
  isFileEvent,
  isThinkingEvent,
  isToolStartEvent,
  isToolEndEvent,
  isFileReadEvent,
  isFileWriteEvent,
  isContextUpdateEvent,
  isErrorEvent,
  isCompletionEvent,
} from './adapters/types.js';

// ============================================================================
// WebSocket Message Types
// ============================================================================

/**
 * Filter options for event subscriptions.
 * Allows clients to subscribe to specific event types only.
 */
export interface EventFilter {
  /** Event types to receive (empty or undefined means all types) */
  types?: string[];
}

/**
 * Messages sent from client to server over WebSocket.
 */
export type WsClientMessage =
  // PTY subscriptions (existing)
  | { type: 'subscribe'; sessionId: string }
  | { type: 'unsubscribe'; sessionId: string }
  | { type: 'input'; sessionId: string; data: string }
  | { type: 'resize'; sessionId: string; cols: number; rows: number }
  | { type: 'ping' }
  // Event subscriptions (new)
  | { type: 'subscribe_events'; sessionId: string; filter?: EventFilter }
  | { type: 'unsubscribe_events'; sessionId: string };

/**
 * Messages sent from server to client over WebSocket.
 */
export type WsServerMessage =
  // PTY messages (existing)
  | { type: 'output'; sessionId: string; data: string }
  | { type: 'status'; sessionId: string; status: WorkStatus }
  | { type: 'subscribed'; sessionId: string }
  | { type: 'unsubscribed'; sessionId: string }
  | { type: 'history'; sessionId: string; data: string }
  | { type: 'exit'; sessionId: string; exitCode: number }
  | { type: 'resized'; sessionId: string; cols: number; rows: number }
  | { type: 'pong' }
  | { type: 'error'; message: string }
  // Event messages (new)
  | { type: 'event'; sessionId: string; event: AgentEvent }
  | { type: 'event_history'; sessionId: string; events: AgentEvent[] }
  | { type: 'subscribed_events'; sessionId: string }
  | { type: 'unsubscribed_events'; sessionId: string };
