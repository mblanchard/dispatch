/**
 * Queue routes for work queue status.
 *
 * Provides REST API endpoints for:
 * - GET /queue - Queue depth and status
 */

import { Router } from 'express';
import type { WorkQueueService } from '../services/WorkQueueService.js';

// ============================================================================
// Types
// ============================================================================

/**
 * Configuration for queue routes.
 */
export interface QueueRoutesConfig {
  /** Work queue service for status */
  workQueueService: WorkQueueService;
}

/**
 * Queue item summary for API response.
 */
interface QueueItemSummary {
  session_id: string;
  task_id: string;
  project_id?: string;
  queued_at: string;
}

/**
 * Queue status response.
 */
interface QueueResponse {
  /** Number of items waiting in the queue */
  depth: number;
  /** Number of currently running sessions */
  active_count: number;
  /** Maximum concurrent sessions allowed */
  max_concurrent: number;
  /** Whether the queue is paused */
  paused: boolean;
  /** Pending items in queue order */
  items: QueueItemSummary[];
}

// ============================================================================
// Route Factory
// ============================================================================

/**
 * Create queue routes.
 *
 * @param config - Route configuration with services
 * @returns Express router with queue endpoints
 */
export function createQueueRoutes(config: QueueRoutesConfig): Router {
  const router = Router();
  const { workQueueService } = config;

  /**
   * GET /queue - Queue status.
   *
   * Returns queue depth, active session count, and pending items.
   *
   * Success: 200 with queue status
   */
  router.get('/', (_req, res) => {
    const status = workQueueService.getQueueStatus();

    const response: QueueResponse = {
      depth: status.depth,
      active_count: status.activeCount,
      max_concurrent: status.maxConcurrent,
      paused: status.paused,
      items: status.pending.map((session) => ({
        session_id: session.id,
        task_id: session.workContract.task_id,
        project_id: session.workContract.project_id,
        queued_at: session.createdAt.toISOString(),
      })),
    };

    res.json(response);
  });

  return router;
}
