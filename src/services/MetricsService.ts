/**
 * Metrics service for collecting and exposing Dispatch operational metrics.
 *
 * Uses OpenTelemetry API to define counters, gauges, and histograms
 * that track session lifecycle, request latency, and queue state.
 */

import { metrics, Counter, Histogram, Meter, ObservableGauge } from '@opentelemetry/api';

// ============================================================================
// Types
// ============================================================================

/**
 * Session metrics for tracking lifecycle.
 */
export interface SessionMetrics {
  /** Agent type (e.g., 'claude-code', 'codex') */
  agentType: string;
  /** Final status of the session */
  status: 'completed' | 'failed' | 'cancelled';
  /** Duration in milliseconds */
  durationMs: number;
  /** Exit code if available */
  exitCode?: number;
}

/**
 * Request metrics for tracking API calls.
 */
export interface RequestMetrics {
  /** HTTP endpoint (e.g., '/work', '/health') */
  endpoint: string;
  /** HTTP method */
  method: string;
  /** HTTP status code */
  statusCode: number;
  /** Request latency in milliseconds */
  latencyMs: number;
}

/**
 * Callbacks for observable gauges.
 * These functions should return current values when called.
 */
export interface GaugeCallbacks {
  /** Returns current number of active sessions */
  getActiveSessions: () => number;
  /** Returns current queue depth */
  getQueueDepth: () => number;
}

// ============================================================================
// MetricsService
// ============================================================================

/**
 * Metrics service for Dispatch operational metrics.
 *
 * Tracks:
 * - Session lifecycle (start, completion, failures)
 * - Request latency and counts
 * - Queue depth and active session counts
 * - Context window usage (when available)
 *
 * All metrics use the OpenTelemetry API and are exported
 * according to the configured exporter (console, OTLP, etc.).
 */
export class MetricsService {
  private meter: Meter;
  private initialized = false;

  // Counters
  private sessionsTotal!: Counter;
  private requestsTotal!: Counter;
  private errorsTotal!: Counter;
  private eventsTotal!: Counter;

  // Histograms
  private sessionDuration!: Histogram;
  private requestLatency!: Histogram;

  // Observable Gauges (set via callbacks)
  private activeSessions!: ObservableGauge;
  private queueDepth!: ObservableGauge;

  // Store context usage per session
  private contextUsage = new Map<string, number>();

  constructor(serviceName: string = 'dispatch') {
    this.meter = metrics.getMeter(serviceName);
  }

  /**
   * Initialize metrics with gauge callbacks.
   *
   * Must be called after service initialization to provide
   * callbacks for observable gauges.
   */
  initialize(callbacks: GaugeCallbacks): void {
    if (this.initialized) {
      return;
    }

    // Create counters
    this.sessionsTotal = this.meter.createCounter('dispatch_sessions_total', {
      description: 'Total number of sessions started',
      unit: '1',
    });

    this.requestsTotal = this.meter.createCounter('dispatch_requests_total', {
      description: 'Total number of HTTP requests',
      unit: '1',
    });

    this.errorsTotal = this.meter.createCounter('dispatch_errors_total', {
      description: 'Total number of errors',
      unit: '1',
    });

    this.eventsTotal = this.meter.createCounter('dispatch_events_total', {
      description: 'Total number of agent events processed',
      unit: '1',
    });

    // Create histograms
    this.sessionDuration = this.meter.createHistogram('dispatch_session_duration_seconds', {
      description: 'Session duration in seconds',
      unit: 's',
    });

    this.requestLatency = this.meter.createHistogram('dispatch_request_latency_seconds', {
      description: 'HTTP request latency in seconds',
      unit: 's',
    });

    // Create observable gauges
    this.activeSessions = this.meter.createObservableGauge('dispatch_sessions_active', {
      description: 'Number of currently active sessions',
      unit: '1',
    });
    this.activeSessions.addCallback((result) => {
      result.observe(callbacks.getActiveSessions());
    });

    this.queueDepth = this.meter.createObservableGauge('dispatch_queue_depth', {
      description: 'Number of items in the work queue',
      unit: '1',
    });
    this.queueDepth.addCallback((result) => {
      result.observe(callbacks.getQueueDepth());
    });

    // Context usage gauge (per session)
    const contextGauge = this.meter.createObservableGauge('dispatch_context_usage_percent', {
      description: 'Context window usage percentage per session',
      unit: '%',
    });
    contextGauge.addCallback((result) => {
      for (const [sessionId, usage] of this.contextUsage.entries()) {
        result.observe(usage, { session_id: sessionId });
      }
    });

    this.initialized = true;
  }

  /**
   * Check if the service has been initialized.
   */
  isInitialized(): boolean {
    return this.initialized;
  }

  // ==========================================================================
  // Session Metrics
  // ==========================================================================

  /**
   * Record a session start.
   *
   * @param agentType - Type of agent (e.g., 'claude-code')
   */
  recordSessionStart(agentType: string): void {
    if (!this.initialized) return;

    this.sessionsTotal.add(1, {
      agent_type: agentType,
      event: 'started',
    });
  }

  /**
   * Record a session completion.
   *
   * @param metrics - Session metrics including status and duration
   */
  recordSessionComplete(sessionMetrics: SessionMetrics): void {
    if (!this.initialized) return;

    const { agentType, status, durationMs, exitCode } = sessionMetrics;

    // Increment completion counter with status
    this.sessionsTotal.add(1, {
      agent_type: agentType,
      event: 'completed',
      status,
      ...(exitCode !== undefined && { exit_code: String(exitCode) }),
    });

    // Record duration histogram (convert to seconds)
    this.sessionDuration.record(durationMs / 1000, {
      agent_type: agentType,
      status,
    });

    // Clean up context usage tracking
    // Note: We don't have sessionId here, so this is handled separately
  }

  /**
   * Record a session failure.
   *
   * @param agentType - Type of agent
   * @param errorType - Category of error
   */
  recordSessionFailure(agentType: string, errorType: string): void {
    if (!this.initialized) return;

    this.errorsTotal.add(1, {
      agent_type: agentType,
      error_type: errorType,
      scope: 'session',
    });
  }

  // ==========================================================================
  // Request Metrics
  // ==========================================================================

  /**
   * Record an HTTP request.
   *
   * @param metrics - Request metrics including endpoint and latency
   */
  recordRequest(requestMetrics: RequestMetrics): void {
    if (!this.initialized) return;

    const { endpoint, method, statusCode, latencyMs } = requestMetrics;

    // Increment request counter
    this.requestsTotal.add(1, {
      endpoint,
      method,
      status_code: String(statusCode),
    });

    // Record latency histogram (convert to seconds)
    this.requestLatency.record(latencyMs / 1000, {
      endpoint,
      method,
    });

    // Track errors separately
    if (statusCode >= 400) {
      this.errorsTotal.add(1, {
        error_type: statusCode >= 500 ? 'server_error' : 'client_error',
        scope: 'request',
        endpoint,
      });
    }
  }

  // ==========================================================================
  // Event Metrics
  // ==========================================================================

  /**
   * Record an agent event.
   *
   * @param sessionId - Session the event belongs to
   * @param eventType - Type of agent event
   */
  recordAgentEvent(sessionId: string, eventType: string): void {
    if (!this.initialized) return;

    this.eventsTotal.add(1, {
      session_id: sessionId,
      event_type: eventType,
    });
  }

  // ==========================================================================
  // Context Usage
  // ==========================================================================

  /**
   * Update context window usage for a session.
   *
   * @param sessionId - Session identifier
   * @param usagePercent - Context usage percentage (0-100)
   */
  updateContextUsage(sessionId: string, usagePercent: number): void {
    if (!this.initialized) return;

    this.contextUsage.set(sessionId, usagePercent);
  }

  /**
   * Clear context usage tracking for a session.
   *
   * Should be called when a session completes.
   *
   * @param sessionId - Session identifier
   */
  clearContextUsage(sessionId: string): void {
    this.contextUsage.delete(sessionId);
  }

  /**
   * Get current context usage for a session.
   *
   * @param sessionId - Session identifier
   * @returns Context usage percentage, or undefined if not tracked
   */
  getContextUsage(sessionId: string): number | undefined {
    return this.contextUsage.get(sessionId);
  }

  // ==========================================================================
  // General Error Tracking
  // ==========================================================================

  /**
   * Record a general error.
   *
   * @param errorType - Category of error
   * @param scope - Where the error occurred (e.g., 'startup', 'shutdown')
   */
  recordError(errorType: string, scope: string = 'general'): void {
    if (!this.initialized) return;

    this.errorsTotal.add(1, {
      error_type: errorType,
      scope,
    });
  }
}

// Export singleton instance
export const metricsService = new MetricsService();
