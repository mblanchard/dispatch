/**
 * Metrics wiring for session lifecycle events.
 *
 * Connects session manager events to the metrics service for observability.
 */

import type { SessionManager } from '../SessionManager.js';
import type { WorkQueueService } from './WorkQueueService.js';
import type { MetricsService } from './MetricsService.js';
import type { ContextUpdateEvent } from '../adapters/types.js';

/**
 * Wire session lifecycle events to metrics service.
 */
export function wireSessionMetrics(
  sessionManager: SessionManager,
  metricsService: MetricsService
): void {
  sessionManager.on('sessionStarted', (session) => {
    metricsService.recordSessionStart(session.workContract.agent_type ?? 'claude-code');
  });

  sessionManager.on('sessionCompleted', (session) => {
    const durationMs = session.completedAt && session.startedAt
      ? session.completedAt.getTime() - session.startedAt.getTime()
      : 0;

    metricsService.recordSessionComplete({
      agentType: session.workContract.agent_type ?? 'claude-code',
      status: 'completed',
      durationMs,
      exitCode: session.exitCode,
    });

    metricsService.clearContextUsage(session.id);
  });

  sessionManager.on('sessionFailed', (session) => {
    const durationMs = session.completedAt && session.startedAt
      ? session.completedAt.getTime() - session.startedAt.getTime()
      : 0;

    metricsService.recordSessionComplete({
      agentType: session.workContract.agent_type ?? 'claude-code',
      status: 'failed',
      durationMs,
      exitCode: session.exitCode,
    });

    metricsService.recordSessionFailure(
      session.workContract.agent_type ?? 'claude-code',
      session.error ?? 'unknown'
    );

    metricsService.clearContextUsage(session.id);
  });
}

/**
 * Wire agent events from work queue to metrics service.
 */
export function wireAgentEventMetrics(
  workQueueService: WorkQueueService,
  metricsService: MetricsService
): void {
  workQueueService.on('workStarted', (session) => {
    const handle = workQueueService.getSessionHandle(session.id);
    if (handle?.onAgentEvent) {
      handle.onAgentEvent((event) => {
        metricsService.recordAgentEvent(session.id, event.type);

        if (event.type === 'context_update') {
          const contextEvent = event as ContextUpdateEvent;
          if (contextEvent.usagePercent !== undefined) {
            metricsService.updateContextUsage(session.id, contextEvent.usagePercent);
          }
        }
      });
    }
  });
}
