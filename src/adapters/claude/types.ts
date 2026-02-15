/**
 * Shared types for Claude Code adapter internal modules.
 *
 * These types are used by InteractiveSession, AutomatedSession, and ClaudeCodeAdapter.
 */

import type { EventEmitter } from 'events';
import type { ChildProcess } from 'child_process';
import type * as pty from 'node-pty';
import type { WorkContract } from '../../types.js';
import type { SessionStatus, AgentEvent } from '../types.js';
import type { ClaudeEventParser } from './EventParser.js';

// ============================================================================
// Constants
// ============================================================================

/**
 * Exit codes that indicate intentional termination rather than failure.
 *
 * These are treated as "cancelled" rather than "failed" status.
 */
export const IGNORED_EXIT_CODES = [
  130, // SIGINT (Ctrl+C on Unix)
  143, // SIGTERM
  -1073741510, // STATUS_CONTROL_C_EXIT (Windows Ctrl+C)
] as const;

/**
 * Default timeout for graceful shutdown (ms).
 */
export const GRACEFUL_STOP_TIMEOUT_MS = 5000;

/**
 * Maximum output history size in bytes (200KB sliding window).
 */
export const MAX_HISTORY_SIZE = 200 * 1024;

/**
 * Default terminal dimensions for PTY sessions.
 */
export const DEFAULT_COLS = 120;
export const DEFAULT_ROWS = 40;

// ============================================================================
// Session State Types
// ============================================================================

/**
 * Base session state shared by both automated and interactive modes.
 */
interface BaseSessionState {
  /** Session identifier */
  sessionId: string;

  /** Work contract being executed */
  contract: WorkContract;

  /** Working directory path */
  worktreePath: string;

  /** Current status */
  status: SessionStatus;

  /** Event emitter for callbacks */
  emitter: EventEmitter;

  /** JSONL event parser for output */
  eventParser: ClaudeEventParser;

  /** Collected AgentEvents for this session */
  events: AgentEvent[];
}

/**
 * Internal state for a running session (automated mode using child_process).
 */
export interface AutomatedSessionState extends BaseSessionState {
  /** Spawned child process */
  process: ChildProcess;

  /** Accumulated stdout data */
  stdout: string;

  /** Accumulated stderr data */
  stderr: string;

  /** Session mode indicator */
  mode: 'automated';
}

/**
 * Internal state for an interactive PTY session.
 */
export interface InteractiveSessionState extends BaseSessionState {
  /** PTY process instance */
  ptyProcess: pty.IPty;

  /** Output history buffer (sliding window) */
  outputHistory: string;

  /** Session mode indicator */
  mode: 'interactive';
}

/**
 * Union type for all session state types.
 */
export type AnySessionState = AutomatedSessionState | InteractiveSessionState;

// ============================================================================
// Session Configuration
// ============================================================================

/**
 * Configuration for spawning sessions.
 */
export interface SessionConfig {
  /** Path to claude binary */
  claudePath: string;
}

/**
 * Result from starting a session - the state and cleanup function.
 */
export interface SessionStartResult {
  /** The session state */
  state: AnySessionState;
}

// ============================================================================
// Type Guards
// ============================================================================

/**
 * Type guard to check if session state is interactive mode.
 */
export function isInteractiveState(state: AnySessionState): state is InteractiveSessionState {
  return state.mode === 'interactive';
}

/**
 * Type guard to check if session state is automated mode.
 */
export function isAutomatedState(state: AnySessionState): state is AutomatedSessionState {
  return state.mode === 'automated';
}
