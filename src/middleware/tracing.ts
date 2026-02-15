/**
 * Tracing middleware for Express requests.
 *
 * Creates OpenTelemetry spans for each HTTP request, tracking:
 * - Request method and path
 * - Response status code
 * - Request duration
 * - Session ID if present
 */

import type { Request, Response, NextFunction, RequestHandler } from 'express';
import { trace, SpanStatusCode, Span, context, propagation } from '@opentelemetry/api';
import type { MetricsService } from '../services/MetricsService.js';

// ============================================================================
// Types
// ============================================================================

/**
 * Configuration for the tracing middleware.
 */
export interface TracingMiddlewareConfig {
  /** Optional metrics service for recording request metrics */
  metricsService?: MetricsService;
  /** Paths to exclude from tracing (e.g., /health for liveness probes) */
  excludePaths?: string[];
  /** Service name for the tracer */
  serviceName?: string;
}

/**
 * Extended Request type with tracing context.
 */
export interface TracedRequest extends Request {
  /** The active span for this request */
  span?: Span;
  /** Trace ID for correlation */
  traceId?: string;
}

// ============================================================================
// Middleware Factory
// ============================================================================

/**
 * Create Express middleware for request tracing.
 *
 * Features:
 * - Creates a span for each request
 * - Propagates trace context from incoming headers
 * - Records request/response attributes
 * - Integrates with MetricsService for latency recording
 * - Adds trace ID to response headers for correlation
 *
 * @param config - Middleware configuration
 * @returns Express middleware function
 */
export function tracingMiddleware(config: TracingMiddlewareConfig = {}): RequestHandler {
  const { metricsService, excludePaths = [], serviceName = 'dispatch' } = config;

  const tracer = trace.getTracer(serviceName);

  return (req: Request, res: Response, next: NextFunction): void => {
    // Skip excluded paths
    if (excludePaths.includes(req.path)) {
      next();
      return;
    }

    // Extract trace context from incoming headers
    const parentContext = propagation.extract(context.active(), req.headers);

    // Create span name from method and route
    const spanName = `${req.method} ${req.path}`;

    // Start the span within parent context
    const span = tracer.startSpan(
      spanName,
      {
        attributes: {
          'http.method': req.method,
          'http.url': req.url,
          'http.route': req.path,
          'http.host': req.hostname,
          'http.user_agent': req.get('user-agent') || 'unknown',
        },
      },
      parentContext
    );

    // Get trace ID for correlation
    const traceId = span.spanContext().traceId;

    // Attach to request for downstream use
    const tracedReq = req as TracedRequest;
    tracedReq.span = span;
    tracedReq.traceId = traceId;

    // Add trace ID to response headers
    res.setHeader('X-Trace-Id', traceId);

    // Track request start time
    const startTime = Date.now();

    // Handle response completion
    const finishSpan = () => {
      const latencyMs = Date.now() - startTime;

      // Add response attributes
      span.setAttribute('http.status_code', res.statusCode);

      // Set span status based on HTTP status
      if (res.statusCode >= 400) {
        span.setStatus({
          code: SpanStatusCode.ERROR,
          message: `HTTP ${res.statusCode}`,
        });
      } else {
        span.setStatus({ code: SpanStatusCode.OK });
      }

      // Record metrics if service available
      if (metricsService) {
        // Normalize path for metrics (remove IDs)
        const normalizedPath = normalizePath(req.path);
        metricsService.recordRequest({
          endpoint: normalizedPath,
          method: req.method,
          statusCode: res.statusCode,
          latencyMs,
        });
      }

      span.end();
    };

    // Listen for response finish
    res.on('finish', finishSpan);

    // Handle errors
    res.on('error', (err) => {
      span.recordException(err);
      span.setStatus({
        code: SpanStatusCode.ERROR,
        message: err.message,
      });
    });

    // Continue with request processing in span context
    context.with(trace.setSpan(parentContext, span), () => {
      next();
    });
  };
}

// ============================================================================
// Helpers
// ============================================================================

/**
 * Normalize a path for metrics by replacing dynamic segments.
 *
 * Examples:
 * - /work/abc-123 -> /work/:id
 * - /health -> /health
 *
 * @param path - Original request path
 * @returns Normalized path with placeholders
 */
function normalizePath(path: string): string {
  return path
    // Replace UUIDs
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, ':id')
    // Replace numeric IDs
    .replace(/\/\d+(?=\/|$)/g, '/:id');
}

/**
 * Get the current span from request context.
 *
 * Utility for adding attributes or events from route handlers.
 *
 * @param req - Express request (must be TracedRequest)
 * @returns The active span, or undefined if not traced
 */
export function getSpanFromRequest(req: Request): Span | undefined {
  return (req as TracedRequest).span;
}

/**
 * Get the trace ID from request context.
 *
 * Useful for logging correlation.
 *
 * @param req - Express request
 * @returns The trace ID, or undefined if not traced
 */
export function getTraceId(req: Request): string | undefined {
  return (req as TracedRequest).traceId;
}

/**
 * Add session context to the current span.
 *
 * Should be called from route handlers when session ID is known.
 *
 * @param req - Express request
 * @param sessionId - Session identifier
 */
export function addSessionContext(req: Request, sessionId: string): void {
  const span = getSpanFromRequest(req);
  if (span) {
    span.setAttribute('dispatch.session_id', sessionId);
  }
}

/**
 * Record an exception on the current request span.
 *
 * @param req - Express request
 * @param error - The error to record
 */
export function recordException(req: Request, error: Error): void {
  const span = getSpanFromRequest(req);
  if (span) {
    span.recordException(error);
    span.setStatus({
      code: SpanStatusCode.ERROR,
      message: error.message,
    });
  }
}
