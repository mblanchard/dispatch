/**
 * Agent adapter type definitions.
 *
 * Defines the interfaces for agent adapters that abstract different CLI agent runtimes
 * (Claude Code, Codex, etc.) behind a common API. Also includes AgentEvent types and
 * type guards for event handling.
 */

import type { WorkStatus } from '../types.js';

// ============================================================================
// Capability Types
// ============================================================================

/**
 * Capabilities that an agent adapter may support.
 *
 * - interactive: Supports PTY-based interactive sessions
 * - automated: Supports headless/print mode execution
 * - jsonl_events: Supports JSONL event streaming
 */
export type AdapterCapability = 'interactive' | 'automated' | 'jsonl_events';

// ============================================================================
// Session Status
// ============================================================================

/**
 * Real-time status of an agent session.
 *
 * More granular than WorkStatus for monitoring purposes.
 */
export interface SessionStatus {
  /** Current work status */
  status: WorkStatus;
  /** Process ID if running */
  pid?: number;
  /** Exit code if completed */
  exitCode?: number;
  /** Error message if failed */
  error?: string;
}

// ============================================================================
// Session Handle
// ============================================================================

/**
 * Handle returned when starting a session.
 *
 * Provides callbacks for monitoring session state and I/O.
 */
export interface SessionHandle {
  /** Unique session identifier */
  sessionId: string;

  /** Process ID of the spawned agent */
  pid: number;

  /** Path to the working directory (worktree) */
  worktreePath: string;

  /**
   * Register callback for process exit.
   *
   * @param callback - Called when the process exits with code and optional signal
   */
  onExit(callback: (exitCode: number, signal?: string) => void): void;

  /**
   * Register callback for process output data.
   *
   * @param callback - Called with output data (stdout/stderr combined for PTY)
   */
  onData(callback: (data: string) => void): void;

  /**
   * Register callback for stderr data.
   *
   * @param callback - Called with stderr data
   */
  onStderr?(callback: (data: string) => void): void;

  /**
   * Register callback for parsed AgentEvent data.
   * Events are parsed from JSONL output (typically stderr in automated mode).
   *
   * @param callback - Called with each parsed AgentEvent
   */
  onAgentEvent?(callback: (event: AgentEvent) => void): void;

  /**
   * Get all AgentEvents collected for this session.
   *
   * @returns Array of AgentEvents collected so far
   */
  getEvents?(): AgentEvent[];

  // --- PTY-specific methods (interactive mode only) ---

  /**
   * Write input to the PTY session.
   * Only available in interactive mode.
   *
   * @param data - Raw data to send to the PTY (including control characters)
   */
  write?(data: string): void;

  /**
   * Resize the PTY terminal.
   * Only available in interactive mode.
   *
   * @param cols - New terminal width in columns
   * @param rows - New terminal height in rows
   */
  resize?(cols: number, rows: number): void;

  /**
   * Get accumulated output history.
   * Only available in interactive mode.
   * History is limited to a sliding window (200KB by default).
   *
   * @returns The accumulated output history (with ANSI escapes preserved)
   */
  getHistory?(): string;
}

// ============================================================================
// Health Result
// ============================================================================

/**
 * Result of an adapter health check.
 */
export interface HealthResult {
  /** Whether the adapter is healthy and ready to accept work */
  healthy: boolean;

  /** Human-readable message describing health state */
  message?: string;

  /** Status of each required dependency */
  dependencies: DependencyStatus[];
}

/**
 * Status of a single dependency.
 */
export interface DependencyStatus {
  /** Name of the dependency (e.g., 'claude', 'git') */
  name: string;

  /** Whether the dependency is available */
  available: boolean;

  /** Version string if available */
  version?: string;
}

// ============================================================================
// PTY Stream (Phase 2)
// ============================================================================

/**
 * PTY stream for interactive sessions.
 * Defined here for interface completeness, implemented in Phase 2.
 */
export interface PtyStream {
  /** Write data to the PTY */
  write(data: string): void;

  /** Resize the PTY */
  resize(cols: number, rows: number): void;

  /** Register data handler */
  onData(handler: (data: string) => void): void;

  /** Close the PTY stream */
  close(): void;
}

// ============================================================================
// Agent Events
// ============================================================================

/**
 * Base interface for all agent events.
 * All event types extend this with their specific fields.
 */
interface BaseAgentEvent {
  /** Session ID this event belongs to */
  sessionId: string;
  /** Timestamp of the event */
  timestamp: Date;
}

/**
 * Emitted when the agent is thinking/processing.
 */
export interface ThinkingEvent extends BaseAgentEvent {
  type: 'thinking';
  /** Optional descriptive message about what the agent is thinking about */
  message?: string;
}

/**
 * Emitted when the agent starts executing a tool.
 */
export interface ToolStartEvent extends BaseAgentEvent {
  type: 'tool_start';
  /** Name of the tool being executed (e.g., 'Read', 'Edit', 'Bash') */
  tool: string;
  /** Tool arguments, if available */
  args?: Record<string, unknown>;
}

/**
 * Emitted when the agent finishes executing a tool.
 */
export interface ToolEndEvent extends BaseAgentEvent {
  type: 'tool_end';
  /** Name of the tool that was executed */
  tool: string;
  /** Duration of tool execution in milliseconds */
  durationMs: number;
  /** Whether the tool execution succeeded */
  success: boolean;
  /** Error message if tool failed */
  error?: string;
}

/**
 * Emitted when the agent reads a file.
 */
export interface FileReadEvent extends BaseAgentEvent {
  type: 'file_read';
  /** Path to the file that was read */
  path: string;
  /** Number of lines read, if available */
  lines?: number;
}

/**
 * Emitted when the agent writes/modifies a file.
 */
export interface FileWriteEvent extends BaseAgentEvent {
  type: 'file_write';
  /** Path to the file that was written */
  path: string;
  /** Number of lines changed, if available */
  linesChanged?: number;
}

/**
 * Emitted when context window usage is updated.
 */
export interface ContextUpdateEvent extends BaseAgentEvent {
  type: 'context_update';
  /** Percentage of context window used (0-100) */
  usagePercent?: number;
  /** Raw token count used */
  tokensUsed?: number;
}

/**
 * Emitted when an error occurs during agent execution.
 */
export interface ErrorEvent extends BaseAgentEvent {
  type: 'error';
  /** Human-readable error message */
  message: string;
  /** Error code for programmatic handling */
  code?: string;
}

/**
 * Emitted when the agent session completes.
 */
export interface CompletionEvent extends BaseAgentEvent {
  type: 'completion';
  /** Exit code from the agent process */
  exitCode: number;
  /** Total duration of the session in milliseconds */
  durationMs: number;
}

/**
 * All possible agent event types as a discriminated union.
 * Use the `type` field as the discriminator.
 */
export type AgentEvent =
  | ThinkingEvent
  | ToolStartEvent
  | ToolEndEvent
  | FileReadEvent
  | FileWriteEvent
  | ContextUpdateEvent
  | ErrorEvent
  | CompletionEvent;

/**
 * All possible event type discriminator values.
 */
export type AgentEventType = AgentEvent['type'];

// ============================================================================
// Agent Event Type Guards
// ============================================================================

/**
 * Type guard to check if an event is a tool-related event.
 */
export function isToolEvent(event: AgentEvent): event is ToolStartEvent | ToolEndEvent {
  return event.type === 'tool_start' || event.type === 'tool_end';
}

/**
 * Type guard to check if an event is a file operation event.
 */
export function isFileEvent(event: AgentEvent): event is FileReadEvent | FileWriteEvent {
  return event.type === 'file_read' || event.type === 'file_write';
}

/**
 * Type guard for ThinkingEvent.
 */
export function isThinkingEvent(event: AgentEvent): event is ThinkingEvent {
  return event.type === 'thinking';
}

/**
 * Type guard for ToolStartEvent.
 */
export function isToolStartEvent(event: AgentEvent): event is ToolStartEvent {
  return event.type === 'tool_start';
}

/**
 * Type guard for ToolEndEvent.
 */
export function isToolEndEvent(event: AgentEvent): event is ToolEndEvent {
  return event.type === 'tool_end';
}

/**
 * Type guard for FileReadEvent.
 */
export function isFileReadEvent(event: AgentEvent): event is FileReadEvent {
  return event.type === 'file_read';
}

/**
 * Type guard for FileWriteEvent.
 */
export function isFileWriteEvent(event: AgentEvent): event is FileWriteEvent {
  return event.type === 'file_write';
}

/**
 * Type guard for ContextUpdateEvent.
 */
export function isContextUpdateEvent(event: AgentEvent): event is ContextUpdateEvent {
  return event.type === 'context_update';
}

/**
 * Type guard for ErrorEvent.
 */
export function isErrorEvent(event: AgentEvent): event is ErrorEvent {
  return event.type === 'error';
}

/**
 * Type guard for CompletionEvent.
 */
export function isCompletionEvent(event: AgentEvent): event is CompletionEvent {
  return event.type === 'completion';
}

// ============================================================================
// Agent Adapter Interface (re-exported from AgentAdapter.ts)
// ============================================================================

export { type AgentAdapter } from './AgentAdapter.js';
