/**
 * Health routes for system status checks.
 *
 * Provides REST API endpoints for:
 * - GET /health - Full system health with adapter status
 */

import { Router } from 'express';
import type { AdapterCapability } from '../adapters/types.js';
import type { AdapterRegistry } from '../adapters/AdapterRegistry.js';
import type { SessionManager } from '../SessionManager.js';
import type { WorkQueueService } from '../services/WorkQueueService.js';

// ============================================================================
// Types
// ============================================================================

/**
 * Configuration for health routes.
 */
export interface HealthRoutesConfig {
  /** Adapter registry for health checks across all adapters */
  registry: AdapterRegistry;
  /** Session manager for active session counts */
  sessionManager: SessionManager;
  /** Work queue service for queue status */
  workQueueService: WorkQueueService;
}

/**
 * Validation status for an adapter.
 * - `validated`: Adapter has passing E2E tests, proven to work
 * - `unverified`: Adapter is healthy but E2E validation is pending
 * - `unavailable`: Adapter CLI is missing or unhealthy
 */
export type ValidationStatus = 'validated' | 'unverified' | 'unavailable';

/**
 * Adapters with passing E2E tests.
 * These are marked as 'validated' when their health check passes.
 */
const VALIDATED_ADAPTERS = new Set(['claude-code', 'codex']);

/**
 * Health information for a single adapter.
 */
interface AdapterHealthInfo {
  /** Whether this adapter is healthy */
  healthy: boolean;
  /** Human-readable status message */
  message?: string;
  /** Capabilities supported by this adapter */
  capabilities: AdapterCapability[];
  /** E2E validation status */
  validation_status: ValidationStatus;
}

/**
 * Full health response.
 */
interface HealthResponse {
  /** Overall health status */
  status: 'healthy' | 'degraded' | 'unhealthy';
  /** Server uptime in seconds */
  uptime: number;
  /** Summary message about adapter health */
  message: string;
  /** Per-adapter health status */
  adapters: Record<string, AdapterHealthInfo>;
  /** Queue status */
  queue: {
    depth: number;
    paused: boolean;
  };
  /** Session counts */
  sessions: {
    active: number;
    running: number;
  };
}

// ============================================================================
// Route Factory
// ============================================================================

/**
 * Create health routes.
 *
 * @param config - Route configuration with services
 * @returns Express router with health endpoints
 */
export function createHealthRoutes(config: HealthRoutesConfig): Router {
  const router = Router();
  const { registry, sessionManager, workQueueService } = config;

  /**
   * GET /health - Full system health status.
   *
   * Returns comprehensive health information including:
   * - Overall status (healthy/degraded/unhealthy)
   * - Per-adapter health with capabilities
   * - Queue depth and pause state
   * - Active session counts
   *
   * Success: 200 if healthy/degraded, 503 if unhealthy
   */
  router.get('/', async (_req, res) => {
    // Check all adapter health via registry
    const { healthy, results, message } = await registry.checkDependencies();

    // Build adapters status object
    const adapters: Record<string, AdapterHealthInfo> = {};
    for (const [type, health] of results) {
      const adapter = registry.get(type);

      // Determine validation status
      let validation_status: ValidationStatus;
      if (!health.healthy) {
        validation_status = 'unavailable';
      } else if (VALIDATED_ADAPTERS.has(type)) {
        validation_status = 'validated';
      } else {
        validation_status = 'unverified';
      }

      adapters[type] = {
        healthy: health.healthy,
        message: health.message,
        capabilities: adapter ? Array.from(adapter.capabilities) : [],
        validation_status,
      };
    }

    // Get queue status
    const queueStatus = workQueueService.getQueueStatus();

    // Get session counts
    const activeSessions = sessionManager.getActiveSessions();
    const runningCount = activeSessions.filter((s) => s.status === 'running').length;

    // Determine overall status
    let overallStatus: 'healthy' | 'degraded' | 'unhealthy';
    if (!healthy) {
      overallStatus = 'unhealthy'; // Required adapter unavailable
    } else if (queueStatus.paused) {
      overallStatus = 'degraded';
    } else {
      overallStatus = 'healthy';
    }

    const response: HealthResponse = {
      status: overallStatus,
      uptime: process.uptime(),
      message,
      adapters,
      queue: {
        depth: queueStatus.depth,
        paused: queueStatus.paused,
      },
      sessions: {
        active: activeSessions.length,
        running: runningCount,
      },
    };

    // Return 503 if unhealthy
    const statusCode = overallStatus === 'unhealthy' ? 503 : 200;
    res.status(statusCode).json(response);
  });

  return router;
}
