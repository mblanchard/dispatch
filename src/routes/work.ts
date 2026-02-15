/**
 * Work routes for submitting and managing work contracts.
 *
 * Provides REST API endpoints for:
 * - POST /work - Submit a work contract
 * - GET /work/:id - Get session status
 * - DELETE /work/:id - Cancel a session
 */

import { Router } from 'express';
import { ZodError } from 'zod';
import type { WorkQueueService } from '../services/WorkQueueService.js';
import { QueueFullError, ValidationError, AdapterError } from '../services/WorkQueueService.js';
import type { SessionManager } from '../SessionManager.js';
import type { SessionInfo } from '../types.js';
import type { DatabaseService } from '../services/DatabaseService.js';

// ============================================================================
// Types
// ============================================================================

/**
 * Configuration for work routes.
 */
export interface WorkRoutesConfig {
  /** Work queue service for submission and cancellation */
  workQueueService: WorkQueueService;
  /** Session manager for status queries */
  sessionManager: SessionManager;
  /** Database service for historical session lookup */
  db: DatabaseService;
}

/**
 * Error response format.
 */
interface ErrorResponse {
  error: string;
  message?: string;
  details?: unknown;
}

/**
 * Success response for work submission.
 */
interface SubmitResponse {
  session_id: string;
}

/**
 * Response for session status.
 */
interface SessionStatusResponse {
  id: string;
  task_id: string;
  project_id?: string;
  status: string;
  pid?: number;
  worktree_path?: string;
  created_at: string;
  started_at?: string;
  completed_at?: string;
  exit_code?: number;
  error?: string;
}

// ============================================================================
// Helper Functions
// ============================================================================

/**
 * Convert SessionInfo to API response format.
 */
function sessionToResponse(session: SessionInfo): SessionStatusResponse {
  return {
    id: session.id,
    task_id: session.workContract.task_id,
    project_id: session.workContract.project_id,
    status: session.status,
    pid: session.pid,
    worktree_path: session.worktreePath,
    created_at: session.createdAt.toISOString(),
    started_at: session.startedAt?.toISOString(),
    completed_at: session.completedAt?.toISOString(),
    exit_code: session.exitCode,
    error: session.error,
  };
}

// ============================================================================
// Route Factory
// ============================================================================

/**
 * Create work routes.
 *
 * @param config - Route configuration with services
 * @returns Express router with work endpoints
 */
export function createWorkRoutes(config: WorkRoutesConfig): Router {
  const router = Router();
  const { workQueueService, sessionManager, db } = config;

  /**
   * POST /work - Submit a work contract.
   *
   * Request body: WorkContract
   * Success: 202 Accepted with { session_id: string }
   * Errors:
   * - 400: Validation error with details
   * - 503: Queue full
   */
  router.post('/', async (req, res) => {
    try {
      const result = await workQueueService.submit(req.body);

      const response: SubmitResponse = {
        session_id: result.sessionId,
      };

      res.status(202).json(response);
    } catch (error) {
      if (error instanceof ValidationError) {
        const response: ErrorResponse = {
          error: 'validation_error',
          message: error.message,
          details: error.issues,
        };
        res.status(400).json(response);
        return;
      }

      if (error instanceof ZodError) {
        const response: ErrorResponse = {
          error: 'validation_error',
          message: 'Invalid work contract',
          details: error.issues.map((i) => ({
            path: i.path.join('.'),
            message: i.message,
          })),
        };
        res.status(400).json(response);
        return;
      }

      if (error instanceof QueueFullError) {
        const response: ErrorResponse = {
          error: 'queue_full',
          message: error.message,
        };
        res.status(503).json(response);
        return;
      }

      if (error instanceof AdapterError) {
        const response: ErrorResponse = {
          error: 'adapter_error',
          message: error.message,
        };
        res.status(400).json(response);
        return;
      }

      // Unexpected error
      const response: ErrorResponse = {
        error: 'internal_error',
        message: error instanceof Error ? error.message : 'Unknown error',
      };
      res.status(500).json(response);
    }
  });

  /**
   * GET /work/:id - Get session status.
   *
   * Success: 200 with session details
   * Errors:
   * - 404: Session not found
   */
  router.get('/:id', (req, res) => {
    const { id } = req.params;

    // First check active sessions in memory
    const session = sessionManager.getSession(id);
    if (session) {
      res.json(sessionToResponse(session));
      return;
    }

    // Fall back to database for historical sessions
    const record = db.getSession(id);
    if (record) {
      const response: SessionStatusResponse = {
        id: record.id,
        task_id: record.task_id,
        project_id: record.project_id ?? undefined,
        status: record.status,
        pid: record.pid ?? undefined,
        worktree_path: record.worktree_path ?? undefined,
        created_at: record.created_at,
        started_at: record.started_at ?? undefined,
        completed_at: record.completed_at ?? undefined,
        exit_code: record.exit_code ?? undefined,
        error: record.error_message ?? undefined,
      };
      res.json(response);
      return;
    }

    const response: ErrorResponse = {
      error: 'not_found',
      message: `Session not found: ${id}`,
    };
    res.status(404).json(response);
  });

  /**
   * DELETE /work/:id - Cancel a session.
   *
   * Cancels a queued or running session.
   *
   * Success: 200 with { success: true }
   * Errors:
   * - 404: Session not found
   */
  router.delete('/:id', async (req, res) => {
    const { id } = req.params;

    // Check if session exists
    const session = sessionManager.getSession(id);
    if (!session) {
      // Check database for historical session (can't cancel completed sessions)
      const record = db.getSession(id);
      if (record) {
        if (
          record.status === 'completed' ||
          record.status === 'failed' ||
          record.status === 'cancelled'
        ) {
          const response: ErrorResponse = {
            error: 'invalid_state',
            message: `Cannot cancel session in ${record.status} state`,
          };
          res.status(400).json(response);
          return;
        }
      }

      const response: ErrorResponse = {
        error: 'not_found',
        message: `Session not found: ${id}`,
      };
      res.status(404).json(response);
      return;
    }

    // Cancel the session
    await workQueueService.cancel(id);

    res.json({ success: true });
  });

  return router;
}
