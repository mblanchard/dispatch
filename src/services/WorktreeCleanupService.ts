/**
 * Worktree cleanup service for managing worktree lifecycle.
 *
 * Handles auto-cleanup on successful completion, preservation for failed sessions,
 * and detection of orphaned/stale worktrees.
 *
 * Key safety rule: NEVER auto-delete worktrees during startup - only log for manual review.
 */

import type { GitService } from './GitService.js';
import type { DatabaseService } from './DatabaseService.js';
import type { SessionCompletionEvent } from '../session-types.js';
import { createLogger } from '../logging/index.js';
import { killProcessesInPath, type KillResult } from '../utils/index.js';

const log = createLogger('WorktreeCleanupService');

// ============================================================================
// Types
// ============================================================================

/**
 * Information about a detected worktree.
 */
export interface WorktreeInfo {
  /** Absolute path to the worktree */
  path: string;
  /** Branch checked out in the worktree */
  branch?: string;
  /** Session ID extracted from path (if dispatch worktree) */
  sessionId?: string;
}

/**
 * An item in the deferred cleanup queue.
 */
export interface DeferredCleanupItem {
  /** Session ID associated with the worktree */
  sessionId: string;
  /** Absolute path to the worktree */
  worktreePath: string;
  /** Timestamp when item was added to queue */
  addedAt: number;
  /** Number of deferred cleanup attempts */
  attempts: number;
  /** Last error message from cleanup attempt */
  lastError?: string;
}

/**
 * Information about an orphaned worktree.
 */
export interface OrphanedWorktree {
  /** Absolute path to the worktree */
  path: string;
  /** Session ID extracted from path (if dispatch worktree) */
  sessionId?: string;
  /** Age in days (based on file system stats) */
  ageInDays: number;
  /** Whether this worktree is considered stale (> maxAgeDays) */
  isStale: boolean;
}

/**
 * Result of a cleanup operation.
 */
export interface CleanupResult {
  success: boolean;
  error?: string;
  /** Path that was cleaned up */
  path?: string;
}

// ============================================================================
// WorktreeCleanupService
// ============================================================================

/**
 * Service for managing worktree cleanup and orphan detection.
 *
 * Cleanup rules:
 * - Exit code 0: Auto-delete worktree
 * - Exit code non-zero: Preserve worktree for triage
 * - No matching session: Log only (may be from previous instance)
 * - Orphaned > 7 days: Log warning for operator review
 *
 * CRITICAL: Never auto-delete worktrees on startup. Always log for manual review.
 */
export class WorktreeCleanupService {
  /** Default stale threshold in days */
  static readonly DEFAULT_STALE_AGE_DAYS = 7;

  /** Default interval for deferred cleanup processing (5 minutes) */
  static readonly DEFAULT_DEFERRED_INTERVAL_MS = 5 * 60 * 1000;

  /** Maximum number of items in the deferred queue */
  static readonly MAX_DEFERRED_ITEMS = 100;

  /** Maximum age in milliseconds for deferred items (24 hours) */
  static readonly MAX_DEFERRED_AGE_MS = 24 * 60 * 60 * 1000;

  /** Maximum deferred cleanup attempts per item */
  static readonly MAX_DEFERRED_ATTEMPTS = 10;

  private gitService: GitService;
  private db: DatabaseService;

  /** In-memory deferred cleanup queue */
  private deferredQueue: Map<string, DeferredCleanupItem> = new Map();

  /** Timer handle for periodic deferred cleanup */
  private deferredTimer: ReturnType<typeof setInterval> | null = null;

  /** Flag indicating if deferred processing is running */
  private deferredProcessing = false;

  /**
   * Create a new WorktreeCleanupService.
   *
   * @param gitService - Git service for worktree operations
   * @param db - Database service for session lookups
   */
  constructor(gitService: GitService, db: DatabaseService) {
    this.gitService = gitService;
    this.db = db;
  }

  // ==========================================================================
  // Session Completion Handling
  // ==========================================================================

  /**
   * Handle worktree cleanup after a session completes.
   *
   * - Successful sessions (exit 0): Auto-delete worktree
   * - Failed sessions: Preserve worktree for triage
   *
   * @param session - The session completion event with status and worktree info
   */
  async onSessionComplete(session: SessionCompletionEvent): Promise<CleanupResult> {
    if (!session.worktree_path) {
      return { success: true }; // No worktree to clean up
    }

    // Only clean up successful sessions
    if (session.status === 'completed' && session.exit_code === 0) {
      return this.cleanup(session.id, session.worktree_path);
    }

    // Preserve failed sessions for triage
    log.info(
      { sessionId: session.id, path: session.worktree_path, exitCode: session.exit_code, status: session.status },
      'Preserving worktree for non-successful session'
    );

    return { success: true, path: session.worktree_path };
  }

  /**
   * Clean up a worktree for a session.
   *
   * Steps:
   * 1. Terminate any processes with working directory or open files in the worktree
   * 2. Remove the worktree via git
   * 3. If removal fails after retries, add to deferred cleanup queue
   *
   * @param sessionId - Session ID for logging
   * @param worktreePath - Path to the worktree
   */
  async cleanup(sessionId: string, worktreePath: string): Promise<CleanupResult> {
    try {
      // Step 1: Kill processes that may hold file locks in the worktree
      // This is critical on Windows where child processes (vite, tsc, etc.) can block removal
      const killResult = this.terminateProcessesInWorktree(worktreePath, sessionId);
      if (killResult.killed > 0) {
        // Give processes a moment to release file handles
        await this.delay(500);
      }

      // Step 2: Remove the worktree
      const result = this.gitService.removeWorktree(worktreePath);

      if (result.success) {
        log.info({ sessionId, path: worktreePath }, 'Cleaned up worktree');
        return { success: true, path: worktreePath };
      } else {
        // Step 3: Cleanup failed - add to deferred queue for later retry
        log.error({ sessionId, path: worktreePath, error: result.error }, 'Failed to clean up worktree, adding to deferred queue');
        this.addToDeferred(sessionId, worktreePath, result.error);
        return { success: false, error: result.error, path: worktreePath };
      }
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      log.error({ sessionId, path: worktreePath, error }, 'Exception during cleanup, adding to deferred queue');
      this.addToDeferred(sessionId, worktreePath, error);
      return { success: false, error, path: worktreePath };
    }
  }

  /**
   * Terminate processes that may be holding file locks in the worktree.
   *
   * This is a best-effort operation - if it fails, cleanup will still be attempted.
   * On Windows, uses taskkill /T /F to kill process trees.
   * On Unix, uses lsof/fuser + kill -9.
   *
   * @param worktreePath - Path to the worktree
   * @param sessionId - Session ID for logging context
   */
  private terminateProcessesInWorktree(worktreePath: string, sessionId: string): KillResult {
    log.debug({ sessionId, path: worktreePath }, 'Checking for processes to terminate');
    return killProcessesInPath(worktreePath);
  }

  /**
   * Delay execution for a given number of milliseconds.
   * Used to allow processes to release file handles after termination.
   */
  private delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  // ==========================================================================
  // Orphan Detection
  // ==========================================================================

  /**
   * Detect orphaned worktrees (dispatch worktrees with no active session).
   *
   * An orphaned worktree is one that:
   * - Has a path containing "dispatch-" or is in the worktrees directory
   * - Has no corresponding running or queued session
   *
   * NOTE: This does NOT auto-delete - only detects for reporting.
   *
   * @param repoPath - Path to the main repository
   */
  async detectOrphaned(repoPath: string): Promise<OrphanedWorktree[]> {
    // Get all worktrees from git
    const allWorktrees = this.gitService.listWorktrees(repoPath);

    // Get paths of all active (running/queued) sessions
    const runningSessions = this.db.listSessionsByStatus('running');
    const queuedSessions = this.db.listSessionsByStatus('queued');
    const activePaths = new Set<string>();

    for (const session of [...runningSessions, ...queuedSessions]) {
      if (session.worktree_path) {
        activePaths.add(this.normalizePath(session.worktree_path));
      }
    }

    // Filter to dispatch worktrees that have no active session
    const orphaned: OrphanedWorktree[] = [];

    for (const worktreePath of allWorktrees) {
      // Skip the main repo worktree
      if (this.normalizePath(worktreePath) === this.normalizePath(repoPath)) {
        continue;
      }

      // Check if this is a dispatch worktree (contains session ID pattern)
      const sessionId = this.extractSessionId(worktreePath);
      if (!sessionId) {
        continue; // Not a dispatch worktree
      }

      // Check if it has an active session
      const normalizedPath = this.normalizePath(worktreePath);
      if (activePaths.has(normalizedPath)) {
        continue; // Has active session
      }

      // Calculate age
      const ageInDays = this.getWorktreeAge(worktreePath);

      orphaned.push({
        path: worktreePath,
        sessionId,
        ageInDays,
        isStale: ageInDays >= WorktreeCleanupService.DEFAULT_STALE_AGE_DAYS,
      });
    }

    return orphaned;
  }

  /**
   * Detect stale worktrees (orphaned and older than threshold).
   *
   * @param repoPath - Path to the main repository
   * @param maxAgeDays - Age threshold in days (default: 7)
   */
  async detectStale(
    repoPath: string,
    maxAgeDays: number = WorktreeCleanupService.DEFAULT_STALE_AGE_DAYS
  ): Promise<OrphanedWorktree[]> {
    const orphaned = await this.detectOrphaned(repoPath);
    return orphaned.filter((wt) => wt.ageInDays >= maxAgeDays);
  }

  /**
   * Log orphaned worktrees on startup (does NOT auto-delete).
   *
   * This is called during server startup to warn about orphaned worktrees.
   * Operators should manually review and clean up using the REST API.
   *
   * @param repoPath - Path to the main repository
   */
  async logOrphanedOnStartup(repoPath: string): Promise<void> {
    try {
      const orphaned = await this.detectOrphaned(repoPath);

      if (orphaned.length === 0) {
        return;
      }

      const stale = orphaned.filter((wt) => wt.isStale);

      log.warn(
        {
          total: orphaned.length,
          stale: stale.length,
          paths: orphaned.map((w) => w.path),
          hint: 'Use GET /worktrees/orphaned to review, DELETE /worktrees/:sessionId to clean up',
        },
        'Found orphaned worktrees - manual review required'
      );

      // Additional warning for stale worktrees
      if (stale.length > 0) {
        log.warn(
          {
            staleCount: stale.length,
            staleAgeDays: WorktreeCleanupService.DEFAULT_STALE_AGE_DAYS,
            stalePaths: stale.map((w) => ({ path: w.path, ageInDays: w.ageInDays })),
          },
          'Stale worktrees found'
        );
      }
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      log.error({ error }, 'Failed to detect orphaned worktrees on startup');
    }
  }

  // ==========================================================================
  // Manual Cleanup
  // ==========================================================================

  /**
   * Manually clean up a worktree by session ID.
   *
   * Validates that the session is not running before allowing cleanup.
   *
   * @param sessionId - Session ID to clean up
   * @returns CleanupResult with success status
   */
  async cleanupBySessionId(sessionId: string): Promise<CleanupResult> {
    // Look up session in database
    const session = this.db.getSession(sessionId);

    if (!session) {
      return { success: false, error: `Session not found: ${sessionId}` };
    }

    if (!session.worktree_path) {
      return { success: false, error: `Session has no worktree path: ${sessionId}` };
    }

    // Safety check: don't delete if session is still running
    if (session.status === 'running') {
      return {
        success: false,
        error: `Cannot delete worktree for running session: ${sessionId}`,
      };
    }

    return this.cleanup(sessionId, session.worktree_path);
  }

  // ==========================================================================
  // Deferred Cleanup Queue
  // ==========================================================================

  /**
   * Start the background timer for processing deferred cleanups.
   *
   * @param intervalMs - Interval between processing runs (default: 5 minutes)
   */
  startDeferredTimer(intervalMs: number = WorktreeCleanupService.DEFAULT_DEFERRED_INTERVAL_MS): void {
    if (this.deferredTimer) {
      log.debug('Deferred cleanup timer already running');
      return;
    }

    log.info({ intervalMs }, 'Starting deferred cleanup timer');
    this.deferredTimer = setInterval(() => {
      this.processDeferredQueue().catch((error) => {
        log.error({ err: error }, 'Error processing deferred cleanup queue');
      });
    }, intervalMs);
  }

  /**
   * Stop the background timer for deferred cleanups.
   */
  stopDeferredTimer(): void {
    if (this.deferredTimer) {
      log.info('Stopping deferred cleanup timer');
      clearInterval(this.deferredTimer);
      this.deferredTimer = null;
    }
  }

  /**
   * Add a failed cleanup to the deferred queue for later retry.
   *
   * @param sessionId - Session ID associated with the worktree
   * @param worktreePath - Path to the worktree
   * @param error - Error message from the failed cleanup attempt
   */
  addToDeferred(sessionId: string, worktreePath: string, error?: string): void {
    const normalizedPath = this.normalizePath(worktreePath);
    const existing = this.deferredQueue.get(normalizedPath);

    if (existing) {
      // Update existing entry with new attempt info
      existing.attempts++;
      existing.lastError = error;
      log.debug(
        { sessionId, path: worktreePath, attempts: existing.attempts },
        'Updated deferred cleanup entry'
      );
      return;
    }

    // Enforce queue size limit - remove oldest items if necessary
    if (this.deferredQueue.size >= WorktreeCleanupService.MAX_DEFERRED_ITEMS) {
      this.pruneOldestDeferred();
    }

    const item: DeferredCleanupItem = {
      sessionId,
      worktreePath,
      addedAt: Date.now(),
      attempts: 1,
      lastError: error,
    };

    this.deferredQueue.set(normalizedPath, item);
    log.info(
      { sessionId, path: worktreePath, queueSize: this.deferredQueue.size },
      'Added worktree to deferred cleanup queue'
    );
  }

  /**
   * Process the deferred cleanup queue.
   *
   * Attempts cleanup for each item in the queue. Items are removed on success
   * or when they exceed max attempts or max age.
   */
  async processDeferredQueue(): Promise<{ processed: number; succeeded: number; removed: number }> {
    if (this.deferredProcessing) {
      log.debug('Deferred cleanup already in progress, skipping');
      return { processed: 0, succeeded: 0, removed: 0 };
    }

    if (this.deferredQueue.size === 0) {
      return { processed: 0, succeeded: 0, removed: 0 };
    }

    this.deferredProcessing = true;
    const now = Date.now();
    let processed = 0;
    let succeeded = 0;
    let removed = 0;

    log.info({ queueSize: this.deferredQueue.size }, 'Processing deferred cleanup queue');

    try {
      // Process in a copy to avoid iteration issues during modification
      const items = Array.from(this.deferredQueue.entries());

      for (const [key, item] of items) {
        // Remove items that are too old
        if (now - item.addedAt > WorktreeCleanupService.MAX_DEFERRED_AGE_MS) {
          log.warn(
            { sessionId: item.sessionId, path: item.worktreePath, ageHours: Math.floor((now - item.addedAt) / 3600000) },
            'Removing expired deferred cleanup item'
          );
          this.deferredQueue.delete(key);
          removed++;
          continue;
        }

        // Remove items that have exceeded max attempts
        if (item.attempts >= WorktreeCleanupService.MAX_DEFERRED_ATTEMPTS) {
          log.warn(
            { sessionId: item.sessionId, path: item.worktreePath, attempts: item.attempts, lastError: item.lastError },
            'Removing deferred cleanup item after max attempts'
          );
          this.deferredQueue.delete(key);
          removed++;
          continue;
        }

        processed++;
        log.debug(
          { sessionId: item.sessionId, path: item.worktreePath, attempt: item.attempts + 1 },
          'Attempting deferred cleanup'
        );

        // Attempt cleanup (this will increment attempts if it fails again)
        const result = await this.cleanupDeferredItem(item);

        if (result.success) {
          this.deferredQueue.delete(key);
          succeeded++;
          log.info(
            { sessionId: item.sessionId, path: item.worktreePath },
            'Deferred cleanup succeeded'
          );
        } else {
          // Update attempt count and error (don't re-add, just update)
          item.attempts++;
          item.lastError = result.error;
        }
      }
    } finally {
      this.deferredProcessing = false;
    }

    log.info({ processed, succeeded, removed, remaining: this.deferredQueue.size }, 'Deferred cleanup queue processing complete');
    return { processed, succeeded, removed };
  }

  /**
   * Get the current size of the deferred queue.
   */
  getDeferredQueueSize(): number {
    return this.deferredQueue.size;
  }

  /**
   * Get a copy of the deferred queue items (for monitoring/testing).
   */
  getDeferredQueueItems(): DeferredCleanupItem[] {
    return Array.from(this.deferredQueue.values());
  }

  /**
   * Clear the deferred queue (for testing).
   */
  clearDeferredQueue(): void {
    this.deferredQueue.clear();
  }

  /**
   * Attempt cleanup for a deferred item.
   * This is separate from cleanup() to avoid infinite recursion with addToDeferred.
   */
  private async cleanupDeferredItem(item: DeferredCleanupItem): Promise<CleanupResult> {
    try {
      // Step 1: Kill processes that may hold file locks in the worktree
      const killResult = this.terminateProcessesInWorktree(item.worktreePath, item.sessionId);
      if (killResult.killed > 0) {
        await this.delay(500);
      }

      // Step 2: Remove the worktree
      const result = this.gitService.removeWorktree(item.worktreePath);

      if (result.success) {
        return { success: true, path: item.worktreePath };
      } else {
        return { success: false, error: result.error, path: item.worktreePath };
      }
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      return { success: false, error, path: item.worktreePath };
    }
  }

  /**
   * Remove the oldest item from the deferred queue to make room.
   */
  private pruneOldestDeferred(): void {
    let oldest: { key: string; addedAt: number } | null = null;

    for (const [key, item] of this.deferredQueue.entries()) {
      if (!oldest || item.addedAt < oldest.addedAt) {
        oldest = { key, addedAt: item.addedAt };
      }
    }

    if (oldest) {
      const item = this.deferredQueue.get(oldest.key);
      this.deferredQueue.delete(oldest.key);
      log.warn(
        { sessionId: item?.sessionId, path: item?.worktreePath },
        'Pruned oldest deferred cleanup item to maintain queue limit'
      );
    }
  }

  // ==========================================================================
  // Private Helpers
  // ==========================================================================

  /**
   * Extract session ID from a worktree path.
   *
   * Dispatch worktrees are created with paths like:
   * - data/worktrees/{session-uuid}
   * - Or with branch name dispatch/{session-uuid}
   *
   * Returns undefined if not a dispatch worktree.
   */
  private extractSessionId(worktreePath: string): string | undefined {
    // Pattern 1: Path ends with UUID
    const uuidPattern = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
    const match = worktreePath.match(uuidPattern);
    if (match) {
      return match[1];
    }

    // Pattern 2: Check for dispatch worktree directory pattern
    const dispatchPattern = /[/\\]worktrees[/\\]([0-9a-f-]{36})/i;
    const dispatchMatch = worktreePath.match(dispatchPattern);
    if (dispatchMatch) {
      return dispatchMatch[1];
    }

    return undefined;
  }

  /**
   * Normalize a path for comparison (handle Windows vs Unix paths).
   */
  private normalizePath(p: string): string {
    return p.replace(/\\/g, '/').toLowerCase();
  }

  /**
   * Get the age of a worktree in days.
   *
   * Uses the modification time of the worktree directory.
   */
  private getWorktreeAge(worktreePath: string): number {
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const fs = require('fs');
      const stats = fs.statSync(worktreePath);
      const ageMs = Date.now() - stats.mtime.getTime();
      return Math.floor(ageMs / (24 * 60 * 60 * 1000));
    } catch {
      // If we can't stat the directory, assume it's very old
      return 999;
    }
  }
}
