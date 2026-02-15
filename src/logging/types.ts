/**
 * Type definitions for the logging module.
 */

import type { Logger } from 'pino';

/**
 * Context that can be bound to a logger via child().
 * All fields are optional and will be included in every log entry from that logger.
 */
export interface LogContext {
  /** Service name (e.g., 'TimeoutService', 'SessionManager') */
  service?: string;
  /** Correlation ID for request tracing */
  correlationId?: string;
  /** Session ID for session-scoped logging */
  sessionId?: string;
  /** Task ID for task-scoped logging */
  taskId?: string;
  /** Agent type (e.g., 'claude-code', 'codex') */
  agentType?: string;
  /** Any additional context fields */
  [key: string]: unknown;
}

/**
 * Extended Logger type with Dispatch-specific context.
 * This is the standard pino Logger - the type alias exists for documentation purposes
 * and to make it clear this is the logger type used throughout Dispatch.
 */
export type DispatchLogger = Logger<never>;
