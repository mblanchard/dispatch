/**
 * Timeout enforcement service for sessions exceeding their configured timeout.
 *
 * Monitors active sessions and terminates those that exceed their timeout_minutes.
 * Uses graceful termination (SIGTERM → grace period → SIGKILL) to give agents
 * the opportunity to clean up before forced termination.
 *
 * Key behaviors:
 * - Sessions tracked with start time and timeout value
 * - Background timer checks for expired sessions (every 30 seconds)
 * - Expired sessions receive SIGTERM first, then SIGKILL after grace period
 * - Failed sessions preserve worktree for triage
 * - Default timeout from config if not in work contract
 * - Timeout disabled if set to 0
 */

import { EventEmitter } from 'events';
import type { SessionManager } from '../SessionManager.js';
import type { ConfigService } from './ConfigService.js';
import type { AdapterRegistry } from '../adapters/AdapterRegistry.js';
import type { SessionInfo } from '../types.js';
import { createLogger } from '../logging/index.js';

const log = createLogger('TimeoutService');

// ============================================================================
// Constants
// ============================================================================

/**
 * Default interval between timeout checks (30 seconds).
 */
const DEFAULT_CHECK_INTERVAL_MS = 30_000;

/**
 * Grace period for SIGTERM before escalating to SIGKILL (5 seconds).
 */
const GRACEFUL_TERMINATION_GRACE_MS = 5_000;

// ============================================================================
// Types
// ============================================================================

/**
 * Events emitted by TimeoutService.
 */
export interface TimeoutServiceEvents {
  /** Emitted when a session is terminated due to timeout */
  sessionTimedOut: [sessionId: string, elapsedMinutes: number];
  /** Emitted when a timeout check completes */
  checkCompleted: [checkedCount: number, timedOutCount: number];
}

/**
 * Options for TimeoutService configuration.
 */
export interface TimeoutServiceOptions {
  /** Interval between timeout checks in milliseconds */
  checkIntervalMs?: number;
  /** Grace period for graceful termination in milliseconds */
  gracePeriodMs?: number;
}

// ============================================================================
// TimeoutService
// ============================================================================

/**
 * Service for enforcing session timeouts.
 *
 * Periodically checks active sessions and terminates those that have exceeded
 * their configured timeout. Uses graceful termination to allow agents to
 * clean up before forced termination.
 */
export class TimeoutService extends EventEmitter {
  private checkInterval: NodeJS.Timeout | null = null;
  private readonly checkIntervalMs: number;
  private readonly gracePeriodMs: number;
  private started = false;

  constructor(
    private sessionManager: SessionManager,
    private registry: AdapterRegistry,
    private config: ConfigService,
    options: TimeoutServiceOptions = {}
  ) {
    super();
    this.checkIntervalMs = options.checkIntervalMs ?? DEFAULT_CHECK_INTERVAL_MS;
    this.gracePeriodMs = options.gracePeriodMs ?? GRACEFUL_TERMINATION_GRACE_MS;
  }

  // ==========================================================================
  // Lifecycle
  // ==========================================================================

  /**
   * Start the timeout enforcement service.
   *
   * Begins periodic checking for timed-out sessions.
   * Safe to call multiple times - subsequent calls are no-ops.
   */
  start(): void {
    if (this.started) {
      return;
    }

    this.started = true;
    this.checkInterval = setInterval(() => {
      this.checkTimeouts().catch((error) => {
        log.error({ err: error }, 'Error during timeout check');
      });
    }, this.checkIntervalMs);

    // Don't block process exit for this interval
    this.checkInterval.unref();

    log.info({ checkIntervalMs: this.checkIntervalMs }, 'Started timeout enforcement');
  }

  /**
   * Stop the timeout enforcement service.
   *
   * Clears the periodic check interval.
   * Safe to call multiple times or when not started.
   */
  stop(): void {
    if (this.checkInterval) {
      clearInterval(this.checkInterval);
      this.checkInterval = null;
    }
    this.started = false;
    log.info('Stopped');
  }

  /**
   * Check if the service is running.
   */
  isRunning(): boolean {
    return this.started;
  }

  // ==========================================================================
  // Timeout Checking
  // ==========================================================================

  /**
   * Check all active sessions for timeout violations.
   *
   * For each running session:
   * 1. Determines the effective timeout (contract override or config default)
   * 2. Calculates elapsed time since session start
   * 3. Terminates sessions that have exceeded their timeout
   *
   * This method is called periodically by the check interval and can also
   * be called manually for testing.
   */
  async checkTimeouts(): Promise<void> {
    const sessions = this.sessionManager.getActiveSessions();
    const now = Date.now();
    let timedOutCount = 0;

    for (const session of sessions) {
      // Only check running sessions (not queued)
      if (session.status !== 'running') {
        continue;
      }

      // Get effective timeout
      const timeoutMinutes = this.getEffectiveTimeout(session);

      // Timeout of 0 means disabled
      if (timeoutMinutes === 0) {
        continue;
      }

      // Calculate elapsed time
      const startedAt = session.startedAt?.getTime();
      if (!startedAt) {
        continue; // Session hasn't started yet
      }

      const elapsedMinutes = (now - startedAt) / 60_000;

      // Check if timeout exceeded
      if (elapsedMinutes >= timeoutMinutes) {
        await this.terminateSession(session, elapsedMinutes);
        timedOutCount++;
      }
    }

    // Emit check completed event
    this.emit('checkCompleted', sessions.length, timedOutCount);
  }

  // ==========================================================================
  // Session Termination
  // ==========================================================================

  /**
   * Terminate a session that has exceeded its timeout.
   *
   * Uses graceful termination sequence:
   * 1. Send SIGTERM to give agent opportunity to clean up
   * 2. Wait for grace period
   * 3. Send SIGKILL if still running
   * 4. Mark session as failed with timeout reason
   *
   * Worktree is preserved for triage (failed sessions keep their worktree).
   *
   * @param session - The session to terminate
   * @param elapsedMinutes - How long the session has been running
   */
  private async terminateSession(
    session: SessionInfo,
    elapsedMinutes: number
  ): Promise<void> {
    const timeoutMinutes = Math.floor(elapsedMinutes);

    // Resolve adapter for this session's agent type
    const agentType = session.workContract.agent_type ?? 'claude-code';
    const adapter = this.registry.get(agentType);

    if (!adapter) {
      log.error({ sessionId: session.id, agentType }, 'No adapter found for session agent type');
      return;
    }

    log.warn({ sessionId: session.id, elapsedMinutes: elapsedMinutes.toFixed(1), agentType }, 'Session timed out');

    try {
      // Graceful termination sequence via adapter
      // The adapter.stop(sessionId, true) already implements SIGTERM → wait → SIGKILL
      await adapter.stop(session.id, true);

      // Mark session as failed with timeout reason
      // Note: The SessionManager.failSession method handles database updates and events
      this.sessionManager.failSession(
        session.id,
        `Timeout after ${timeoutMinutes} minutes`
      );

      // Emit event
      this.emit('sessionTimedOut', session.id, elapsedMinutes);
    } catch (error) {
      // Log but don't throw - we don't want one failed termination to block others
      log.error({ err: error, sessionId: session.id }, 'Error terminating session');
    }
  }

  // ==========================================================================
  // Helpers
  // ==========================================================================

  /**
   * Get the effective timeout for a session.
   *
   * Priority:
   * 1. Work contract constraints.timeout_minutes (if specified)
   * 2. Config default_timeout_minutes
   *
   * @param session - The session to get timeout for
   * @returns Timeout in minutes (0 means disabled)
   */
  private getEffectiveTimeout(session: SessionInfo): number {
    // Check contract constraints first
    const contractTimeout = session.workContract.constraints?.timeout_minutes;
    if (contractTimeout !== undefined) {
      return contractTimeout;
    }

    // Fall back to config default
    const appConfig = this.config.load();
    return appConfig.default_timeout_minutes;
  }
}
