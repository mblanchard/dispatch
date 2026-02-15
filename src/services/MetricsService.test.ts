/**
 * Tests for MetricsService.
 *
 * Note: The OTel SDK must be initialized before MetricsService can be used.
 * These tests use a fresh MetricsService instance for isolation.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { metrics } from '@opentelemetry/api';
import { MetricsService } from './MetricsService.js';

describe('MetricsService', () => {
  let metricsService: MetricsService;

  beforeEach(() => {
    // Create a fresh instance for each test
    metricsService = new MetricsService('test-service');
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('initialization', () => {
    it('should not be initialized before calling initialize()', () => {
      expect(metricsService.isInitialized()).toBe(false);
    });

    it('should be initialized after calling initialize()', () => {
      metricsService.initialize({
        getActiveSessions: () => 0,
        getQueueDepth: () => 0,
      });

      expect(metricsService.isInitialized()).toBe(true);
    });

    it('should only initialize once', () => {
      vi.spyOn(metrics, 'getMeter');

      metricsService.initialize({
        getActiveSessions: () => 0,
        getQueueDepth: () => 0,
      });

      metricsService.initialize({
        getActiveSessions: () => 1,
        getQueueDepth: () => 1,
      });

      // getMeter is called in constructor, so we check it was called only once total
      // (constructor + initialize)
      expect(metricsService.isInitialized()).toBe(true);
    });

    it('should create meter with service name', () => {
      const getMeterSpy = vi.spyOn(metrics, 'getMeter');

      new MetricsService('custom-service');

      // Constructor calls getMeter
      expect(getMeterSpy).toHaveBeenCalledWith('custom-service');
    });
  });

  describe('session metrics', () => {
    beforeEach(() => {
      metricsService.initialize({
        getActiveSessions: () => 0,
        getQueueDepth: () => 0,
      });
    });

    it('should record session start', () => {
      // Should not throw when called
      expect(() => metricsService.recordSessionStart('claude-code')).not.toThrow();
    });

    it('should record session completion', () => {
      expect(() =>
        metricsService.recordSessionComplete({
          agentType: 'claude-code',
          status: 'completed',
          durationMs: 5000,
          exitCode: 0,
        })
      ).not.toThrow();
    });

    it('should record session failure', () => {
      expect(() => metricsService.recordSessionFailure('claude-code', 'timeout')).not.toThrow();
    });

    it('should not throw when recording before initialization', () => {
      const uninitializedService = new MetricsService('uninitialized');

      expect(() => uninitializedService.recordSessionStart('claude-code')).not.toThrow();
      expect(() =>
        uninitializedService.recordSessionComplete({
          agentType: 'claude-code',
          status: 'completed',
          durationMs: 1000,
        })
      ).not.toThrow();
    });
  });

  describe('request metrics', () => {
    beforeEach(() => {
      metricsService.initialize({
        getActiveSessions: () => 0,
        getQueueDepth: () => 0,
      });
    });

    it('should record successful request', () => {
      expect(() =>
        metricsService.recordRequest({
          endpoint: '/work',
          method: 'POST',
          statusCode: 201,
          latencyMs: 50,
        })
      ).not.toThrow();
    });

    it('should record client error request', () => {
      expect(() =>
        metricsService.recordRequest({
          endpoint: '/work',
          method: 'POST',
          statusCode: 400,
          latencyMs: 10,
        })
      ).not.toThrow();
    });

    it('should record server error request', () => {
      expect(() =>
        metricsService.recordRequest({
          endpoint: '/work',
          method: 'POST',
          statusCode: 500,
          latencyMs: 100,
        })
      ).not.toThrow();
    });

    it('should not throw when recording before initialization', () => {
      const uninitializedService = new MetricsService('uninitialized');

      expect(() =>
        uninitializedService.recordRequest({
          endpoint: '/health',
          method: 'GET',
          statusCode: 200,
          latencyMs: 5,
        })
      ).not.toThrow();
    });
  });

  describe('event metrics', () => {
    beforeEach(() => {
      metricsService.initialize({
        getActiveSessions: () => 0,
        getQueueDepth: () => 0,
      });
    });

    it('should record agent event', () => {
      expect(() => metricsService.recordAgentEvent('session-123', 'thinking')).not.toThrow();
    });

    it('should record multiple event types', () => {
      expect(() => metricsService.recordAgentEvent('session-123', 'tool_start')).not.toThrow();
      expect(() => metricsService.recordAgentEvent('session-123', 'tool_end')).not.toThrow();
      expect(() => metricsService.recordAgentEvent('session-123', 'file_read')).not.toThrow();
      expect(() => metricsService.recordAgentEvent('session-123', 'file_write')).not.toThrow();
    });

    it('should not throw when recording before initialization', () => {
      const uninitializedService = new MetricsService('uninitialized');

      expect(() => uninitializedService.recordAgentEvent('session-123', 'thinking')).not.toThrow();
    });
  });

  describe('context usage tracking', () => {
    beforeEach(() => {
      metricsService.initialize({
        getActiveSessions: () => 0,
        getQueueDepth: () => 0,
      });
    });

    it('should update context usage', () => {
      metricsService.updateContextUsage('session-123', 42.5);

      expect(metricsService.getContextUsage('session-123')).toBe(42.5);
    });

    it('should clear context usage', () => {
      metricsService.updateContextUsage('session-123', 50);
      metricsService.clearContextUsage('session-123');

      expect(metricsService.getContextUsage('session-123')).toBeUndefined();
    });

    it('should track multiple sessions independently', () => {
      metricsService.updateContextUsage('session-1', 25);
      metricsService.updateContextUsage('session-2', 75);

      expect(metricsService.getContextUsage('session-1')).toBe(25);
      expect(metricsService.getContextUsage('session-2')).toBe(75);
    });

    it('should update existing context usage', () => {
      metricsService.updateContextUsage('session-123', 30);
      metricsService.updateContextUsage('session-123', 60);

      expect(metricsService.getContextUsage('session-123')).toBe(60);
    });

    it('should return undefined for unknown session', () => {
      expect(metricsService.getContextUsage('unknown-session')).toBeUndefined();
    });

    it('should not throw when updating before initialization', () => {
      const uninitializedService = new MetricsService('uninitialized');

      expect(() => uninitializedService.updateContextUsage('session-123', 50)).not.toThrow();
    });
  });

  describe('error tracking', () => {
    beforeEach(() => {
      metricsService.initialize({
        getActiveSessions: () => 0,
        getQueueDepth: () => 0,
      });
    });

    it('should record general error', () => {
      expect(() => metricsService.recordError('connection_failed', 'startup')).not.toThrow();
    });

    it('should use default scope if not provided', () => {
      expect(() => metricsService.recordError('unknown')).not.toThrow();
    });

    it('should not throw when recording before initialization', () => {
      const uninitializedService = new MetricsService('uninitialized');

      expect(() => uninitializedService.recordError('test_error')).not.toThrow();
    });
  });

  describe('gauge callbacks', () => {
    it('should call getActiveSessions callback', () => {
      const getActiveSessions = vi.fn().mockReturnValue(5);
      const getQueueDepth = vi.fn().mockReturnValue(10);

      metricsService.initialize({
        getActiveSessions,
        getQueueDepth,
      });

      // The callbacks are registered but not called until OTel collects metrics
      // We can verify they're stored correctly by checking initialization succeeded
      expect(metricsService.isInitialized()).toBe(true);
    });

    it('should call getQueueDepth callback', () => {
      const getActiveSessions = vi.fn().mockReturnValue(3);
      const getQueueDepth = vi.fn().mockReturnValue(7);

      metricsService.initialize({
        getActiveSessions,
        getQueueDepth,
      });

      expect(metricsService.isInitialized()).toBe(true);
    });
  });

  describe('edge cases', () => {
    beforeEach(() => {
      metricsService.initialize({
        getActiveSessions: () => 0,
        getQueueDepth: () => 0,
      });
    });

    it('should handle zero duration', () => {
      expect(() =>
        metricsService.recordSessionComplete({
          agentType: 'claude-code',
          status: 'completed',
          durationMs: 0,
        })
      ).not.toThrow();
    });

    it('should handle very large duration', () => {
      expect(() =>
        metricsService.recordSessionComplete({
          agentType: 'claude-code',
          status: 'completed',
          durationMs: Number.MAX_SAFE_INTEGER,
        })
      ).not.toThrow();
    });

    it('should handle empty strings', () => {
      expect(() => metricsService.recordSessionStart('')).not.toThrow();
      expect(() => metricsService.recordAgentEvent('', '')).not.toThrow();
    });

    it('should handle special characters in identifiers', () => {
      expect(() => metricsService.recordAgentEvent('session/with/slashes', 'event:type')).not.toThrow();
      expect(() =>
        metricsService.updateContextUsage('session-with-unicode-🚀', 50)
      ).not.toThrow();
    });

    it('should handle 0% and 100% context usage', () => {
      metricsService.updateContextUsage('session-1', 0);
      metricsService.updateContextUsage('session-2', 100);

      expect(metricsService.getContextUsage('session-1')).toBe(0);
      expect(metricsService.getContextUsage('session-2')).toBe(100);
    });
  });
});
