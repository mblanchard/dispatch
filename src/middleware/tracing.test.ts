/**
 * Tests for tracing middleware.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { Request, Response } from 'express';
import {
  tracingMiddleware,
  getSpanFromRequest,
  getTraceId,
  addSessionContext,
  recordException,
} from './tracing.js';
import type { TracedRequest } from './tracing.js';
import { MetricsService } from '../services/MetricsService.js';

// Mock Express request/response
function createMockReq(overrides: Partial<Request> = {}): Request {
  return {
    method: 'GET',
    path: '/test',
    url: '/test',
    hostname: 'localhost',
    headers: {},
    get: vi.fn().mockReturnValue('test-agent'),
    ...overrides,
  } as unknown as Request;
}

type EventHandler = (...args: unknown[]) => void;

interface MockRes extends Response {
  _statusCode: number;
  _headers: Record<string, string>;
  _finished: boolean;
  _listeners: Record<string, EventHandler[]>;
  finish(): void;
  error(err: Error): void;
}

function createMockRes(): MockRes {
  const listeners: Record<string, EventHandler[]> = {};

  const res = {
    _statusCode: 200,
    _headers: {} as Record<string, string>,
    _finished: false,
    _listeners: listeners,

    get statusCode() {
      return this._statusCode;
    },
    set statusCode(val: number) {
      this._statusCode = val;
    },

    setHeader(name: string, value: string) {
      this._headers[name] = value;
      return this;
    },

    on(event: string, handler: EventHandler) {
      if (!listeners[event]) {
        listeners[event] = [];
      }
      listeners[event].push(handler);
      return this;
    },

    // Simulate response finish
    finish() {
      this._finished = true;
      if (listeners['finish']) {
        listeners['finish'].forEach(fn => fn());
      }
    },

    // Simulate response error
    error(err: Error) {
      if (listeners['error']) {
        listeners['error'].forEach(fn => fn(err));
      }
    },
  };

  return res as unknown as MockRes;
}

describe('tracingMiddleware', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('basic functionality', () => {
    it('should call next() to continue request processing', () => {
      const middleware = tracingMiddleware();
      const req = createMockReq();
      const res = createMockRes();
      const next = vi.fn();

      middleware(req, res, next);

      expect(next).toHaveBeenCalled();
    });

    it('should add X-Trace-Id header to response', () => {
      const middleware = tracingMiddleware();
      const req = createMockReq();
      const res = createMockRes();
      const next = vi.fn();

      middleware(req, res, next);

      expect(res._headers['X-Trace-Id']).toBeDefined();
      expect(res._headers['X-Trace-Id'].length).toBeGreaterThan(0);
    });

    it('should attach span to request', () => {
      const middleware = tracingMiddleware();
      const req = createMockReq();
      const res = createMockRes();
      const next = vi.fn();

      middleware(req, res, next);

      const tracedReq = req as TracedRequest;
      expect(tracedReq.span).toBeDefined();
    });

    it('should attach traceId to request', () => {
      const middleware = tracingMiddleware();
      const req = createMockReq();
      const res = createMockRes();
      const next = vi.fn();

      middleware(req, res, next);

      const tracedReq = req as TracedRequest;
      expect(tracedReq.traceId).toBeDefined();
      expect(tracedReq.traceId).toBe(res._headers['X-Trace-Id']);
    });
  });

  describe('path exclusion', () => {
    it('should skip tracing for excluded paths', () => {
      const middleware = tracingMiddleware({ excludePaths: ['/health'] });
      const req = createMockReq({ path: '/health' });
      const res = createMockRes();
      const next = vi.fn();

      middleware(req, res, next);

      expect(next).toHaveBeenCalled();
      const tracedReq = req as TracedRequest;
      expect(tracedReq.span).toBeUndefined();
    });

    it('should trace non-excluded paths', () => {
      const middleware = tracingMiddleware({ excludePaths: ['/health'] });
      const req = createMockReq({ path: '/work' });
      const res = createMockRes();
      const next = vi.fn();

      middleware(req, res, next);

      const tracedReq = req as TracedRequest;
      expect(tracedReq.span).toBeDefined();
    });
  });

  describe('metrics integration', () => {
    it('should record request metrics when MetricsService provided', () => {
      const metricsService = new MetricsService('test');
      metricsService.initialize({
        getActiveSessions: () => 0,
        getQueueDepth: () => 0,
      });

      const recordRequestSpy = vi.spyOn(metricsService, 'recordRequest');

      const middleware = tracingMiddleware({ metricsService });
      const req = createMockReq();
      const res = createMockRes();
      const next = vi.fn();

      middleware(req, res, next);

      // Simulate response completion
      res.finish();

      expect(recordRequestSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          endpoint: '/test',
          method: 'GET',
          statusCode: 200,
        })
      );
    });

    it('should not fail when MetricsService not provided', () => {
      const middleware = tracingMiddleware();
      const req = createMockReq();
      const res = createMockRes();
      const next = vi.fn();

      expect(() => {
        middleware(req, res, next);
        res.finish();
      }).not.toThrow();
    });
  });

  describe('response handling', () => {
    it('should handle successful responses', () => {
      const middleware = tracingMiddleware();
      const req = createMockReq();
      const res = createMockRes();
      res._statusCode = 200;
      const next = vi.fn();

      middleware(req, res, next);
      res.finish();

      // Should not throw
      expect(next).toHaveBeenCalled();
    });

    it('should handle error responses (4xx)', () => {
      const middleware = tracingMiddleware();
      const req = createMockReq();
      const res = createMockRes();
      res._statusCode = 404;
      const next = vi.fn();

      middleware(req, res, next);
      res.finish();

      expect(next).toHaveBeenCalled();
    });

    it('should handle server errors (5xx)', () => {
      const middleware = tracingMiddleware();
      const req = createMockReq();
      const res = createMockRes();
      res._statusCode = 500;
      const next = vi.fn();

      middleware(req, res, next);
      res.finish();

      expect(next).toHaveBeenCalled();
    });

    it('should handle response errors', () => {
      const middleware = tracingMiddleware();
      const req = createMockReq();
      const res = createMockRes();
      const next = vi.fn();

      middleware(req, res, next);
      res.error(new Error('Connection reset'));

      // Should not throw
      expect(next).toHaveBeenCalled();
    });
  });
});

describe('getSpanFromRequest', () => {
  it('should return span from traced request', () => {
    const middleware = tracingMiddleware();
    const req = createMockReq();
    const res = createMockRes();
    const next = vi.fn();

    middleware(req, res, next);

    const span = getSpanFromRequest(req);
    expect(span).toBeDefined();
  });

  it('should return undefined for untraced request', () => {
    const req = createMockReq();

    const span = getSpanFromRequest(req);
    expect(span).toBeUndefined();
  });
});

describe('getTraceId', () => {
  it('should return trace ID from traced request', () => {
    const middleware = tracingMiddleware();
    const req = createMockReq();
    const res = createMockRes();
    const next = vi.fn();

    middleware(req, res, next);

    const traceId = getTraceId(req);
    expect(traceId).toBeDefined();
    expect(traceId!.length).toBeGreaterThan(0);
  });

  it('should return undefined for untraced request', () => {
    const req = createMockReq();

    const traceId = getTraceId(req);
    expect(traceId).toBeUndefined();
  });
});

describe('addSessionContext', () => {
  it('should add session ID to traced request span', () => {
    const middleware = tracingMiddleware();
    const req = createMockReq();
    const res = createMockRes();
    const next = vi.fn();

    middleware(req, res, next);

    // Should not throw
    expect(() => addSessionContext(req, 'session-123')).not.toThrow();
  });

  it('should not fail for untraced request', () => {
    const req = createMockReq();

    expect(() => addSessionContext(req, 'session-123')).not.toThrow();
  });
});

describe('recordException', () => {
  it('should record exception on traced request span', () => {
    const middleware = tracingMiddleware();
    const req = createMockReq();
    const res = createMockRes();
    const next = vi.fn();

    middleware(req, res, next);

    const error = new Error('Test error');
    expect(() => recordException(req, error)).not.toThrow();
  });

  it('should not fail for untraced request', () => {
    const req = createMockReq();
    const error = new Error('Test error');

    expect(() => recordException(req, error)).not.toThrow();
  });
});

describe('path normalization', () => {
  it('should normalize UUID path segments', () => {
    const metricsService = new MetricsService('test');
    metricsService.initialize({
      getActiveSessions: () => 0,
      getQueueDepth: () => 0,
    });

    const recordRequestSpy = vi.spyOn(metricsService, 'recordRequest');

    const middleware = tracingMiddleware({ metricsService });
    const req = createMockReq({ path: '/work/a1b2c3d4-e5f6-7890-abcd-ef1234567890' });
    const res = createMockRes();
    const next = vi.fn();

    middleware(req, res, next);
    res.finish();

    expect(recordRequestSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        endpoint: '/work/:id',
      })
    );
  });

  it('should normalize numeric path segments', () => {
    const metricsService = new MetricsService('test');
    metricsService.initialize({
      getActiveSessions: () => 0,
      getQueueDepth: () => 0,
    });

    const recordRequestSpy = vi.spyOn(metricsService, 'recordRequest');

    const middleware = tracingMiddleware({ metricsService });
    const req = createMockReq({ path: '/users/12345/profile' });
    const res = createMockRes();
    const next = vi.fn();

    middleware(req, res, next);
    res.finish();

    expect(recordRequestSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        endpoint: '/users/:id/profile',
      })
    );
  });
});
