/**
 * Shutdown middleware for rejecting requests during graceful shutdown.
 *
 * When the server is shutting down, this middleware returns 503 Service Unavailable
 * with a Retry-After header to indicate when the client should retry.
 */

import type { Request, Response, NextFunction, RequestHandler } from 'express';
import type { ShutdownService } from '../services/ShutdownService.js';

/**
 * Configuration for shutdown middleware.
 */
export interface ShutdownMiddlewareConfig {
  /** Seconds to suggest client retry after (default: 60) */
  retryAfter?: number;
}

/**
 * Create middleware that rejects requests during shutdown.
 *
 * Returns 503 Service Unavailable when the server is shutting down,
 * with a Retry-After header suggesting when to retry.
 *
 * @param shutdownService - The shutdown service to check
 * @param config - Optional configuration
 */
export function shutdownMiddleware(
  shutdownService: ShutdownService,
  config: ShutdownMiddlewareConfig = {}
): RequestHandler {
  const retryAfter = config.retryAfter ?? 60;

  return (req: Request, res: Response, next: NextFunction): void => {
    if (shutdownService.isShuttingDown()) {
      res.setHeader('Retry-After', retryAfter.toString());
      res.status(503).json({
        error: 'Service shutting down',
        retry_after: retryAfter,
      });
      return;
    }
    next();
  };
}
