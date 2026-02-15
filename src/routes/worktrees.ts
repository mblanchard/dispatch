/**
 * Worktree routes for managing worktree cleanup.
 *
 * Provides REST API endpoints for:
 * - GET /worktrees/orphaned - List orphaned worktrees
 * - DELETE /worktrees/:sessionId - Manually clean up a worktree
 */

import { Router } from 'express';
import type { WorktreeCleanupService, OrphanedWorktree } from '../services/WorktreeCleanupService.js';
import type { DatabaseService } from '../services/DatabaseService.js';
import type { ConfigService } from '../services/ConfigService.js';

// ============================================================================
// Types
// ============================================================================

/**
 * Configuration for worktree routes.
 */
export interface WorktreeRoutesConfig {
  /** Worktree cleanup service */
  cleanupService: WorktreeCleanupService;
  /** Database service for session lookups */
  db: DatabaseService;
  /** Config service for data directory */
  configService: ConfigService;
}

/**
 * Error response format.
 */
interface ErrorResponse {
  error: string;
  message?: string;
}

/**
 * Response for listing orphaned worktrees.
 */
interface OrphanedResponse {
  orphaned: OrphanedWorktree[];
  total: number;
  stale: number;
}

/**
 * Response for successful cleanup.
 */
interface CleanupResponse {
  success: true;
  path: string;
}

// ============================================================================
// Route Factory
// ============================================================================

/**
 * Create worktree routes.
 *
 * @param config - Route configuration with services
 * @returns Express router with worktree endpoints
 */
export function createWorktreeRoutes(config: WorktreeRoutesConfig): Router {
  const router = Router();
  const { cleanupService, db, configService } = config;

  /**
   * GET /worktrees/orphaned - List orphaned worktrees.
   *
   * Returns worktrees that have no corresponding active session.
   * These may be from crashed sessions or previous Dispatch instances.
   *
   * Query params:
   * - repo: Repository path to scan (optional, uses DISPATCH_DEFAULT_REPO or config.json default_repo)
   *
   * Success: 200 with { orphaned: OrphanedWorktree[], total: number, stale: number }
   * Error: 400 if no repo param and no default_repo configured
   */
  router.get('/orphaned', async (req, res) => {
    try {
      const repoParam = req.query.repo as string | undefined;
      const appConfig = configService.load();
      const repoPath = repoParam ?? appConfig.default_repo;

      if (!repoPath) {
        const response: ErrorResponse = {
          error: 'missing_parameter',
          message: 'repo query parameter is required (no default_repo configured)',
        };
        res.status(400).json(response);
        return;
      }

      const orphaned = await cleanupService.detectOrphaned(repoPath);
      const stale = orphaned.filter((wt) => wt.isStale);

      const response: OrphanedResponse = {
        orphaned,
        total: orphaned.length,
        stale: stale.length,
      };

      res.json(response);
    } catch (error) {
      const response: ErrorResponse = {
        error: 'internal_error',
        message: error instanceof Error ? error.message : 'Unknown error',
      };
      res.status(500).json(response);
    }
  });

  /**
   * DELETE /worktrees/:sessionId - Manually clean up a worktree.
   *
   * Removes the worktree for a completed/failed session.
   * Cannot clean up worktrees for running sessions.
   *
   * Success: 200 with { success: true, path: string }
   * Errors:
   * - 400: Session is still running
   * - 404: Session or worktree not found
   */
  router.delete('/:sessionId', async (req, res) => {
    const { sessionId } = req.params;

    // Look up session in database
    const session = db.getSession(sessionId);

    if (!session) {
      const response: ErrorResponse = {
        error: 'not_found',
        message: `Session not found: ${sessionId}`,
      };
      res.status(404).json(response);
      return;
    }

    if (!session.worktree_path) {
      const response: ErrorResponse = {
        error: 'not_found',
        message: `Session has no worktree: ${sessionId}`,
      };
      res.status(404).json(response);
      return;
    }

    // Safety check: don't delete if session is still running
    if (session.status === 'running') {
      const response: ErrorResponse = {
        error: 'invalid_state',
        message: `Cannot delete worktree for running session: ${sessionId}`,
      };
      res.status(400).json(response);
      return;
    }

    // Perform cleanup
    const result = await cleanupService.cleanup(sessionId, session.worktree_path);

    if (result.success) {
      const response: CleanupResponse = {
        success: true,
        path: session.worktree_path,
      };
      res.json(response);
    } else {
      const response: ErrorResponse = {
        error: 'cleanup_failed',
        message: result.error ?? 'Unknown error during cleanup',
      };
      res.status(500).json(response);
    }
  });

  return router;
}
