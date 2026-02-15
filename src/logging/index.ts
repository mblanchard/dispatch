/**
 * Structured logging module using pino.
 *
 * Configuration via environment variables:
 *   - LOG_LEVEL: Logging level (trace, debug, info, warn, error, fatal). Default: info
 *   - LOG_FORMAT: Output format (json | pretty). Default: json
 *
 * Usage examples:
 *
 * 1. Service-specific logger:
 *    ```typescript
 *    import { createLogger } from './logging/index.js';
 *    const log = createLogger('TimeoutService');
 *    log.info({ sessionId }, 'Session timed out');
 *    ```
 *
 * 2. Request-scoped logger with correlation ID:
 *    ```typescript
 *    import { createRequestLogger } from './logging/index.js';
 *    const reqLog = createRequestLogger(correlationId);
 *    reqLog.info({ path: req.path }, 'Request received');
 *    ```
 *
 * 3. Child logger with additional context:
 *    ```typescript
 *    const sessionLog = log.child({ sessionId: 'abc-123' });
 *    sessionLog.info('Session started');
 *    ```
 */

import pino, { type Logger, type LoggerOptions } from 'pino';
import type { DispatchLogger, LogContext } from './types.js';

/**
 * Valid log levels supported by the logger
 */
export type LogLevel = 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal';

/**
 * Get the configured log level from environment, with validation
 */
function getLogLevel(): LogLevel {
  const level = process.env.LOG_LEVEL?.toLowerCase() as LogLevel | undefined;
  const validLevels: LogLevel[] = ['trace', 'debug', 'info', 'warn', 'error', 'fatal'];

  if (level && validLevels.includes(level)) {
    return level;
  }
  return 'info';
}

/**
 * Check if pretty printing is enabled
 */
function isPrettyFormat(): boolean {
  return process.env.LOG_FORMAT === 'pretty';
}

/**
 * Custom serializer for Error objects to ensure stack traces are included
 */
function errorSerializer(err: Error): Record<string, unknown> {
  return {
    type: err.constructor.name,
    message: err.message,
    stack: err.stack,
    ...(err as unknown as Record<string, unknown>),
  };
}

/**
 * Custom serializer for session objects to extract relevant fields
 */
function sessionSerializer(
  session: Record<string, unknown>
): Record<string, unknown> {
  // Only include fields that are safe and useful for logging
  const { id, taskId, status, agentType, worktreePath } = session;
  return {
    id,
    taskId,
    status,
    agentType,
    worktreePath,
  };
}

/**
 * Build pino configuration based on environment
 */
function buildLoggerOptions(serviceName?: string): LoggerOptions {
  const level = getLogLevel();
  const prettyPrint = isPrettyFormat();

  const baseOptions: LoggerOptions = {
    level,
    serializers: {
      err: errorSerializer,
      error: errorSerializer,
      session: sessionSerializer,
    },
    // Add base fields that appear in every log entry
    base: serviceName ? { service: serviceName } : undefined,
  };

  if (prettyPrint) {
    return {
      ...baseOptions,
      transport: {
        target: 'pino-pretty',
        options: {
          colorize: true,
          translateTime: 'SYS:standard',
          ignore: 'pid,hostname',
        },
      },
    };
  }

  return baseOptions;
}

/**
 * Root logger instance - configured from environment variables.
 * Generally prefer using createLogger() for service-specific loggers.
 */
export const rootLogger: Logger = pino(buildLoggerOptions());

/**
 * Create a service-specific logger with the service name included in all log entries.
 *
 * @param serviceName - Name of the service (e.g., 'TimeoutService', 'SessionManager')
 * @returns A pino Logger instance with the service name bound
 *
 * @example
 * ```typescript
 * const log = createLogger('WorkQueueService');
 * log.info({ queueLength: 5 }, 'Processing queue');
 * // Output: {"level":30,"time":...,"service":"WorkQueueService","queueLength":5,"msg":"Processing queue"}
 * ```
 */
export function createLogger(serviceName: string): DispatchLogger {
  return rootLogger.child({ service: serviceName }) as DispatchLogger;
}

/**
 * Create a request-scoped logger with a correlation ID for request tracing.
 * Use this in Express middleware to create loggers that include the request's correlation ID.
 *
 * @param correlationId - Unique identifier for the request (typically from x-correlation-id header or generated UUID)
 * @param serviceName - Optional service name to include
 * @returns A pino Logger instance with the correlation ID bound
 *
 * @example
 * ```typescript
 * // In Express middleware:
 * const correlationId = req.headers['x-correlation-id'] as string || uuid();
 * const log = createRequestLogger(correlationId);
 * log.info({ method: req.method, path: req.path }, 'Request received');
 * // Output: {"level":30,"time":...,"correlationId":"abc-123","method":"GET","path":"/health","msg":"Request received"}
 * ```
 */
export function createRequestLogger(
  correlationId: string,
  serviceName?: string
): DispatchLogger {
  const context: LogContext = { correlationId };
  if (serviceName) {
    context.service = serviceName;
  }
  return rootLogger.child(context) as DispatchLogger;
}

/**
 * Create a child logger with additional context bound to all log entries.
 * Useful for adding session-specific or operation-specific context.
 *
 * @param parent - Parent logger to create child from
 * @param context - Additional context to bind to the child logger
 * @returns A child logger with the context bound
 *
 * @example
 * ```typescript
 * const log = createLogger('SessionManager');
 * const sessionLog = createChildLogger(log, { sessionId: 'sess-123', taskId: 'task-456' });
 * sessionLog.info('Session started');
 * // Output includes: "service":"SessionManager","sessionId":"sess-123","taskId":"task-456"
 * ```
 */
export function createChildLogger(
  parent: Logger,
  context: LogContext
): DispatchLogger {
  return parent.child(context) as DispatchLogger;
}

// Re-export types for convenience
export type { DispatchLogger, LogContext } from './types.js';
export type { Logger } from 'pino';
