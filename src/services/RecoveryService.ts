/**
 * Recovery service for crash recovery on startup.
 *
 * Detects sessions that were running when Dispatch crashed and passes
 * them to the reconciliation service for resolution. Also restores
 * queued work items to ensure no work is lost.
 */

import type { DatabaseService } from './DatabaseService.js';
import type { SessionManager } from '../SessionManager.js';
import type { WorkQueueService } from './WorkQueueService.js';
import type { SessionRecord } from '../types.js';
import { createLogger } from '../logging/index.js';

const log = createLogger('RecoveryService');

// ============================================================================
// Types
// ============================================================================

/**
 * Result of a recovery operation.
 */
export interface RecoveryResult {
  /** Number of running sessions detected that need reconciliation */
  sessionsRecovered: number;
  /** Number of queued items restored to the work queue */
  queueItemsRestored: number;
  /** Session IDs passed to reconciliation */
  reconciledSessionIds: string[];
}

/**
 * Interface for reconciliation service (to be implemented in P05_T02).
 *
 * The reconciliation service handles sessions that were running when
 * Dispatch crashed. It determines if the agent process is still running
 * (orphaned) or has exited (needs to be marked as failed).
 */
export interface ReconciliationService {
  /**
   * Reconcile a session that was running when Dispatch crashed.
   *
   * @param session - The session record from the database
   * @returns Promise that resolves when reconciliation is complete
   */
  reconcile(session: SessionRecord): Promise<void>;
}

/**
 * No-op reconciliation service for when reconciliation is not available.
 *
 * Simply marks sessions as failed since we cannot verify process state
 * without the real reconciliation implementation.
 */
export class NoOpReconciliationService implements ReconciliationService {
  constructor(private db: DatabaseService) {}

  async reconcile(session: SessionRecord): Promise<void> {
    // Without proper reconciliation, we must mark the session as failed
    // since we cannot verify if the agent process is still running
    this.db.updateSessionStatus(session.id, 'failed', {
      error_message: 'Session was running when Dispatch crashed (no reconciliation available)',
    });
  }
}

// ============================================================================
// RecoveryService
// ============================================================================

/**
 * Recovery service for crash recovery on startup.
 *
 * Responsibilities:
 * - Query for sessions that were running when Dispatch crashed
 * - Pass them to the reconciliation service for resolution
 * - Restore queued work items (already in work_queue table)
 * - Log recovery statistics
 *
 * Recovery is idempotent: running it multiple times has no effect if
 * there's nothing to recover.
 */
export class RecoveryService {
  constructor(
    private db: DatabaseService,
    private sessionManager: SessionManager,
    private reconciliation: ReconciliationService,
    private queue: WorkQueueService
  ) {}

  /**
   * Perform crash recovery.
   *
   * This method should be called on startup, before the server begins
   * accepting new requests. It:
   *
   * 1. Queries for sessions with status 'running' (were running at crash time)
   * 2. Passes each to the reconciliation service
   * 3. Counts queued items (they're already persisted in work_queue table)
   *
   * @returns Recovery statistics
   */
  async recover(): Promise<RecoveryResult> {
    // 1. Find sessions that were running when we crashed
    const runningSessions = this.db.listSessionsByStatus('running');

    // 2. Pass to reconciliation service
    const reconciledSessionIds: string[] = [];

    for (const session of runningSessions) {
      try {
        await this.reconciliation.reconcile(session);
        reconciledSessionIds.push(session.id);
      } catch (error) {
        // Log error but continue with other sessions
        log.error({ err: error, sessionId: session.id }, 'Failed to reconcile session');
        // Mark as failed since reconciliation couldn't process it
        try {
          this.db.updateSessionStatus(session.id, 'failed', {
            error_message: `Reconciliation failed: ${error instanceof Error ? error.message : String(error)}`,
          });
          reconciledSessionIds.push(session.id);
        } catch {
          // Database update also failed, skip this session
        }
      }
    }

    // 3. Restore queued sessions to in-memory state
    // Query sessions that are in the work_queue table and restore them to SessionManager
    const queuedSessions = this.db.listSessionsByStatus('queued');
    let queueItemsRestored = 0;

    for (const record of queuedSessions) {
      // Only restore if actually in the work_queue table
      if (!this.db.isQueued(record.id)) {
        continue;
      }

      try {
        // Restore to SessionManager's in-memory state
        this.sessionManager.restoreSession(record);
        queueItemsRestored++;
        log.debug({ sessionId: record.id }, 'Restored queued session to memory');
      } catch (error) {
        // Session may already be tracked (shouldn't happen on fresh restart)
        log.warn({ err: error, sessionId: record.id }, 'Failed to restore queued session');
      }
    }

    if (queueItemsRestored > 0) {
      log.info({ count: queueItemsRestored }, 'Restored queued sessions to memory');
    }

    return {
      sessionsRecovered: runningSessions.length,
      queueItemsRestored,
      reconciledSessionIds,
    };
  }
}
