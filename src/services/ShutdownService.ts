/**
 * Graceful shutdown service for Dispatch.
 *
 * Handles clean shutdown when receiving SIGTERM/SIGINT signals:
 * - Stops accepting new work (queue pauses)
 * - Waits for running sessions to complete (with configurable timeout)
 * - Force-kills remaining sessions after timeout
 * - Closes WebSocket connections, HTTP server, and database
 *
 * Key behaviors:
 * - Idempotent: multiple shutdown calls have no effect after the first
 * - Configurable wait timeout for running sessions
 * - Clean exit code 0 on successful shutdown
 */

import { EventEmitter } from 'events';
import type { Server } from 'http';
import type { SessionManager } from '../SessionManager.js';
import type { WorkQueueService } from './WorkQueueService.js';
import type { DatabaseService } from './DatabaseService.js';
import type { ConfigService } from './ConfigService.js';
import type { AdapterRegistry } from '../adapters/AdapterRegistry.js';
import { createLogger } from '../logging/index.js';

const log = createLogger('ShutdownService');

// ============================================================================
// Constants
// ============================================================================

/**
 * Default shutdown timeout in seconds.
 */
const DEFAULT_SHUTDOWN_TIMEOUT_SECONDS = 30;

/**
 * Interval between session completion checks during shutdown (ms).
 */
const SHUTDOWN_POLL_INTERVAL_MS = 1000;

// ============================================================================
// Types
// ============================================================================

/**
 * Events emitted by ShutdownService.
 */
export interface ShutdownServiceEvents {
  /** Emitted when shutdown is initiated */
  shutdownStarted: [signal: string];
  /** Emitted when all sessions have completed (or timeout reached) */
  sessionsComplete: [graceful: boolean, remaining: number];
  /** Emitted when shutdown is complete */
  shutdownComplete: [];
}

/**
 * Options for ShutdownService configuration.
 */
export interface ShutdownServiceOptions {
  /** Override the shutdown timeout (for testing) */
  timeoutSeconds?: number;
  /** Whether to call process.exit (set to false for testing) */
  exitProcess?: boolean;
  /** Poll interval for session completion checks (ms) */
  pollIntervalMs?: number;
}

/**
 * Dependencies required by ShutdownService.
 */
export interface ShutdownServiceDependencies {
  sessionManager: SessionManager;
  queue: WorkQueueService;
  db: DatabaseService;
  registry: AdapterRegistry;
  wsServer: { close: () => void };
  httpServer: Server;
  config: ConfigService;
  /** Optional additional cleanup functions */
  additionalCleanup?: Array<() => Promise<void> | void>;
}

// ============================================================================
// ShutdownService
// ============================================================================

/**
 * Service for managing graceful server shutdown.
 *
 * Coordinates the orderly shutdown of all server components:
 * 1. Pause queue (stop accepting new work)
 * 2. Wait for running sessions to complete
 * 3. Force-kill remaining sessions after timeout
 * 4. Close WebSocket server
 * 5. Close HTTP server
 * 6. Close database connections
 */
export class ShutdownService extends EventEmitter {
  private shuttingDown = false;
  private readonly exitProcess: boolean;
  private readonly pollIntervalMs: number;
  private timeoutOverride?: number;

  constructor(
    private deps: ShutdownServiceDependencies,
    options: ShutdownServiceOptions = {}
  ) {
    super();
    this.exitProcess = options.exitProcess ?? true;
    this.pollIntervalMs = options.pollIntervalMs ?? SHUTDOWN_POLL_INTERVAL_MS;
    this.timeoutOverride = options.timeoutSeconds;
  }

  // ==========================================================================
  // Public API
  // ==========================================================================

  /**
   * Check if shutdown is in progress.
   */
  isShuttingDown(): boolean {
    return this.shuttingDown;
  }

  /**
   * Initiate graceful shutdown.
   *
   * This method is idempotent - subsequent calls after the first have no effect.
   *
   * @param signal - The signal that triggered shutdown (e.g., 'SIGTERM', 'SIGINT')
   */
  async shutdown(signal: string): Promise<void> {
    // Prevent multiple concurrent shutdowns
    if (this.shuttingDown) {
      log.debug({ signal }, 'Shutdown already in progress, ignoring signal');
      return;
    }
    this.shuttingDown = true;

    log.info({ signal }, 'Graceful shutdown initiated');
    this.emit('shutdownStarted', signal);

    // 1. Stop accepting new work
    log.info('Pausing work queue');
    this.deps.queue.pause();

    // 2. Wait for running sessions with timeout
    const timeoutSeconds = this.getShutdownTimeout();
    const completed = await this.waitForSessions(timeoutSeconds * 1000);

    // 3. Force kill remaining sessions if timeout exceeded
    const activeSessions = this.deps.sessionManager.getActiveSessions();
    const running = activeSessions.filter((s) => s.status === 'running');

    if (!completed && running.length > 0) {
      log.warn({ remainingSessions: running.length }, 'Timeout exceeded - force killing sessions');
      await this.forceKillSessions();
    }

    this.emit('sessionsComplete', completed, running.length);

    // 4. Close resources
    await this.closeResources();

    // 5. Run additional cleanup
    if (this.deps.additionalCleanup) {
      for (const cleanup of this.deps.additionalCleanup) {
        try {
          await cleanup();
        } catch (error) {
          log.error({ err: error }, 'Additional cleanup error');
        }
      }
    }

    log.info('Shutdown complete');
    this.emit('shutdownComplete');

    // 6. Exit process
    if (this.exitProcess) {
      process.exit(0);
    }
  }

  // ==========================================================================
  // Private Methods
  // ==========================================================================

  /**
   * Get the configured shutdown timeout in seconds.
   */
  private getShutdownTimeout(): number {
    if (this.timeoutOverride !== undefined) {
      return this.timeoutOverride;
    }

    try {
      const config = this.deps.config.load();
      return (config as unknown as { shutdown_timeout_seconds?: number })
        .shutdown_timeout_seconds ?? DEFAULT_SHUTDOWN_TIMEOUT_SECONDS;
    } catch {
      return DEFAULT_SHUTDOWN_TIMEOUT_SECONDS;
    }
  }

  /**
   * Wait for all running sessions to complete.
   *
   * @param timeoutMs - Maximum time to wait in milliseconds
   * @returns true if all sessions completed, false if timeout exceeded
   */
  private async waitForSessions(timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;

    // Check immediately if there are no running sessions
    const initialSessions = this.deps.sessionManager.getActiveSessions();
    const initialRunning = initialSessions.filter((s) => s.status === 'running');
    if (initialRunning.length === 0) {
      log.info('All sessions completed');
      return true;
    }

    // Wait for sessions with polling
    while (Date.now() < deadline) {
      const activeSessions = this.deps.sessionManager.getActiveSessions();
      const running = activeSessions.filter((s) => s.status === 'running');

      if (running.length === 0) {
        log.info('All sessions completed');
        return true;
      }

      log.debug({ runningSessions: running.length }, 'Waiting for sessions to complete');
      await this.sleep(this.pollIntervalMs);
    }

    return false;
  }

  /**
   * Force kill all remaining running sessions.
   *
   * Resolves the correct adapter for each session based on agent_type.
   */
  private async forceKillSessions(): Promise<void> {
    const activeSessions = this.deps.sessionManager.getActiveSessions();

    for (const session of activeSessions) {
      if (session.status === 'running') {
        // Resolve adapter for this session's agent type (default to claude-code)
        const agentType = session.workContract.agent_type ?? 'claude-code';
        const adapter = this.deps.registry.get(agentType);

        if (!adapter) {
          log.error({ sessionId: session.id, agentType }, 'No adapter for session during shutdown');
          continue;
        }

        try {
          // Use non-graceful stop (SIGKILL)
          await adapter.stop(session.id, false);
          // Mark as cancelled in SessionManager
          await this.deps.sessionManager.stopSession(session.id);
        } catch (error) {
          log.error({ err: error, sessionId: session.id }, 'Error force-killing session');
        }
      }
    }
  }

  /**
   * Close all server resources.
   */
  private async closeResources(): Promise<void> {
    // Close WebSocket server first (stops accepting new connections)
    log.info('Closing WebSocket server');
    try {
      this.deps.wsServer.close();
    } catch (error) {
      log.error({ err: error }, 'Error closing WebSocket server');
    }

    // Close HTTP server
    log.info('Closing HTTP server');
    await new Promise<void>((resolve) => {
      this.deps.httpServer.close((err) => {
        if (err) {
          log.error({ err }, 'Error closing HTTP server');
        }
        resolve();
      });
    });

    // Close database connection
    log.info('Closing database connection');
    try {
      this.deps.db.close();
    } catch (error) {
      log.error({ err: error }, 'Error closing database');
    }
  }

  /**
   * Sleep for the specified duration.
   */
  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}

/**
 * Register signal handlers for graceful shutdown.
 *
 * @param shutdownService - The shutdown service to use
 */
export function registerShutdownHandlers(shutdownService: ShutdownService): void {
  process.on('SIGTERM', () => {
    shutdownService.shutdown('SIGTERM').catch((error) => {
      log.error({ err: error }, 'Shutdown error');
      process.exit(1);
    });
  });

  process.on('SIGINT', () => {
    shutdownService.shutdown('SIGINT').catch((error) => {
      log.error({ err: error }, 'Shutdown error');
      process.exit(1);
    });
  });
}
