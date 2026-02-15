/**
 * Reconciliation service for handling orphaned processes during crash recovery.
 *
 * Determines if processes are still running, marks abandoned sessions appropriately,
 * and handles platform-specific exit code semantics (including Windows STATUS_CONTROL_C_EXIT).
 */

import { execSync } from 'child_process';
import type { DatabaseService } from './DatabaseService.js';
import type { SessionRecord, WorkStatus } from '../types.js';
import type { ReconciliationService as IReconciliationService } from './RecoveryService.js';
import { createLogger } from '../logging/index.js';

const log = createLogger('ReconciliationService');

// ============================================================================
// Types
// ============================================================================

/**
 * Result of reconciling a single session.
 */
export interface ReconciliationResult {
  /** The action taken */
  action: 'marked_completed' | 'marked_failed' | 'marked_cancelled' | 'manual_review';
  /** Human-readable reason for the action */
  reason: string;
  /** The final status (if marked) */
  status?: WorkStatus;
  /** Worktree path (logged for reference) */
  worktreePath?: string | null;
}

// ============================================================================
// Constants
// ============================================================================

/**
 * Exit codes that indicate intentional termination rather than failure.
 * These result in 'cancelled' status rather than 'failed'.
 *
 * - 130: SIGINT (Ctrl+C on Unix)
 * - 143: SIGTERM
 * - -1073741510: STATUS_CONTROL_C_EXIT (Windows Ctrl+C / console close)
 */
const CANCELLED_EXIT_CODES = new Set([
  130, // SIGINT (Ctrl+C on Unix)
  143, // SIGTERM
  -1073741510, // STATUS_CONTROL_C_EXIT (Windows)
]);

// ============================================================================
// ReconciliationService
// ============================================================================

/**
 * Service for reconciling orphaned sessions discovered during crash recovery.
 *
 * Responsibilities:
 * - Check if the agent process is still alive (platform-specific)
 * - Live processes: log warning for manual intervention
 * - Dead processes: determine final status based on exit code
 * - Handle Windows-specific exit codes (STATUS_CONTROL_C_EXIT)
 * - Log worktree paths for orphaned sessions (but NOT auto-delete)
 */
export class ReconciliationService implements IReconciliationService {
  constructor(private db: DatabaseService) {}

  /**
   * Reconcile a session that was running when Dispatch crashed.
   *
   * Checks if the process is still alive and takes appropriate action:
   * - Live: Log for manual review (unusual - process survived crash)
   * - Dead: Mark with appropriate status based on exit code
   *
   * @param session - The session record from the database
   */
  async reconcile(session: SessionRecord): Promise<void> {
    const pid = session.pid;

    // If no PID recorded, mark as failed (orphaned without process info)
    if (pid === null) {
      this.markSession(session, 'failed', 'Session orphaned without PID information');
      this.logWorktreePath(session);
      return;
    }

    // Check if process is still alive
    const isAlive = this.checkProcessAlive(pid);

    if (isAlive) {
      // Process survived crash - unusual, needs manual review
      // We don't modify the session status since the process might still be working
      log.warn(
        { pid, sessionId: session.id },
        'Process is still running - manual intervention may be required'
      );
      this.logWorktreePath(session);
      // Note: We don't mark the session - it stays as 'running' for manual handling
      return;
    }

    // Process is dead - determine final status
    // Since we don't have access to the exit code of a dead process from the OS,
    // we check if there's an exit_code already recorded in the database
    const exitCode = session.exit_code;
    const finalStatus = this.interpretExitCode(exitCode);
    const reason = this.buildReason(exitCode, finalStatus);

    this.markSession(session, finalStatus, reason);
    this.logWorktreePath(session);
  }

  /**
   * Check if a process is still alive (platform-specific).
   *
   * On Windows: Uses tasklist to check for PID
   * On Unix: Uses process.kill(pid, 0) which checks existence without killing
   *
   * @param pid - Process ID to check
   * @returns true if process is alive, false otherwise
   */
  checkProcessAlive(pid: number): boolean {
    try {
      if (process.platform === 'win32') {
        // On Windows, use tasklist to check if PID exists
        // tasklist /FI "PID eq X" returns info if process exists, or "INFO: No tasks..."
        const output = execSync(`tasklist /FI "PID eq ${pid}" /NH /FO CSV`, {
          encoding: 'utf-8',
          stdio: ['pipe', 'pipe', 'pipe'],
          timeout: 5000,
        });

        // If process exists, output contains the PID; otherwise contains "INFO:"
        // The CSV format returns "INFO: No tasks are running..." when no match
        const trimmed = output.trim();
        return !trimmed.startsWith('INFO:') && trimmed.includes(String(pid));
      } else {
        // On Unix, signal 0 checks existence without killing
        process.kill(pid, 0);
        return true;
      }
    } catch {
      // On Unix: ESRCH = no such process, EPERM = exists but no permission
      // On Windows: tasklist error
      // In both cases, we consider the process dead (or inaccessible)
      return false;
    }
  }

  /**
   * Interpret exit code to determine final session status.
   *
   * - null: No exit code recorded → failed (orphaned)
   * - 0: Success → completed
   * - Cancelled codes (130, 143, -1073741510): → cancelled
   * - Other non-zero: → failed
   *
   * @param exitCode - The exit code from the process (or null if unknown)
   * @returns The appropriate WorkStatus
   */
  interpretExitCode(exitCode: number | null): WorkStatus {
    if (exitCode === null) {
      return 'failed'; // No exit code = orphaned
    }

    if (exitCode === 0) {
      return 'completed';
    }

    if (CANCELLED_EXIT_CODES.has(exitCode)) {
      return 'cancelled';
    }

    return 'failed';
  }

  /**
   * Build a human-readable reason for the reconciliation action.
   */
  private buildReason(exitCode: number | null, _status: WorkStatus): string {
    if (exitCode === null) {
      return 'Session orphaned during service restart (no exit code recorded)';
    }

    if (exitCode === 0) {
      return 'Session completed successfully before service restart';
    }

    if (exitCode === -1073741510) {
      return 'Session interrupted by Ctrl+C or console close (Windows STATUS_CONTROL_C_EXIT)';
    }

    if (CANCELLED_EXIT_CODES.has(exitCode)) {
      return `Session cancelled with exit code ${exitCode} before service restart`;
    }

    return `Session failed with exit code ${exitCode} before service restart`;
  }

  /**
   * Mark a session with the given status and error message.
   */
  private markSession(session: SessionRecord, status: WorkStatus, reason: string): void {
    const errorMessage = status === 'completed' ? undefined : reason;

    this.db.updateSessionStatus(session.id, status, {
      error_message: errorMessage ?? null,
    });

    log.info({ sessionId: session.id, pid: session.pid, status, reason }, 'Session reconciled');
  }

  /**
   * Log worktree path for manual cleanup reference.
   * Note: Worktrees are NOT auto-deleted - just logged for reference.
   */
  private logWorktreePath(session: SessionRecord): void {
    if (session.worktree_path) {
      log.info(
        { sessionId: session.id, worktreePath: session.worktree_path },
        'Worktree path logged for manual cleanup reference (NOT auto-deleted)'
      );
    }
  }
}
