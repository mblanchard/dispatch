/**
 * Unit tests for shutdown middleware.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { shutdownMiddleware } from './shutdown.js';
import type { Request, Response, NextFunction } from 'express';
import type { ShutdownService } from '../services/ShutdownService.js';

// ============================================================================
// Mocks
// ============================================================================

/**
 * Create a mock ShutdownService.
 */
function createMockShutdownService(isShuttingDown: boolean): ShutdownService {
  return {
    isShuttingDown: () => isShuttingDown,
  } as unknown as ShutdownService;
}

/**
 * Create a mock Express request.
 */
function createMockRequest(): Request {
  return {} as Request;
}

/**
 * Create a mock Express response.
 */
interface MockResponse {
  statusCode?: number;
  body?: unknown;
  headers: Map<string, string>;
  setHeader(name: string, value: string): MockResponse;
  status(code: number): MockResponse;
  json(body: unknown): MockResponse;
}

function createMockResponse(): MockResponse {
  const res: MockResponse = {
    headers: new Map<string, string>(),
    statusCode: undefined,
    body: undefined,
    setHeader(name: string, value: string) {
      res.headers.set(name, value);
      return res;
    },
    status(code: number) {
      res.statusCode = code;
      return res;
    },
    json(body: unknown) {
      res.body = body;
      return res;
    },
  };
  return res;
}

// ============================================================================
// Tests
// ============================================================================

describe('shutdownMiddleware', () => {
  let next: NextFunction;

  beforeEach(() => {
    next = vi.fn();
  });

  describe('when not shutting down', () => {
    it('calls next()', () => {
      const service = createMockShutdownService(false);
      const middleware = shutdownMiddleware(service);

      const req = createMockRequest();
      const res = createMockResponse();

      middleware(req, res as unknown as Response, next);

      expect(next).toHaveBeenCalledTimes(1);
    });

    it('does not set response status', () => {
      const service = createMockShutdownService(false);
      const middleware = shutdownMiddleware(service);

      const req = createMockRequest();
      const res = createMockResponse();

      middleware(req, res as unknown as Response, next);

      expect(res.statusCode).toBeUndefined();
    });
  });

  describe('when shutting down', () => {
    it('returns 503 status', () => {
      const service = createMockShutdownService(true);
      const middleware = shutdownMiddleware(service);

      const req = createMockRequest();
      const res = createMockResponse();

      middleware(req, res as unknown as Response, next);

      expect(res.statusCode).toBe(503);
    });

    it('does not call next()', () => {
      const service = createMockShutdownService(true);
      const middleware = shutdownMiddleware(service);

      const req = createMockRequest();
      const res = createMockResponse();

      middleware(req, res as unknown as Response, next);

      expect(next).not.toHaveBeenCalled();
    });

    it('returns JSON body with error message', () => {
      const service = createMockShutdownService(true);
      const middleware = shutdownMiddleware(service);

      const req = createMockRequest();
      const res = createMockResponse();

      middleware(req, res as unknown as Response, next);

      expect(res.body).toEqual({
        error: 'Service shutting down',
        retry_after: 60,
      });
    });

    it('sets Retry-After header with default value', () => {
      const service = createMockShutdownService(true);
      const middleware = shutdownMiddleware(service);

      const req = createMockRequest();
      const res = createMockResponse();

      middleware(req, res as unknown as Response, next);

      expect(res.headers.get('Retry-After')).toBe('60');
    });

    it('uses configured retryAfter value', () => {
      const service = createMockShutdownService(true);
      const middleware = shutdownMiddleware(service, { retryAfter: 120 });

      const req = createMockRequest();
      const res = createMockResponse();

      middleware(req, res as unknown as Response, next);

      expect(res.headers.get('Retry-After')).toBe('120');
      expect(res.body).toEqual({
        error: 'Service shutting down',
        retry_after: 120,
      });
    });
  });

  describe('configuration', () => {
    it('uses default retryAfter of 60 when not configured', () => {
      const service = createMockShutdownService(true);
      const middleware = shutdownMiddleware(service);

      const req = createMockRequest();
      const res = createMockResponse();

      middleware(req, res as unknown as Response, next);

      expect(res.headers.get('Retry-After')).toBe('60');
    });

    it('accepts custom retryAfter of 0', () => {
      const service = createMockShutdownService(true);
      const middleware = shutdownMiddleware(service, { retryAfter: 0 });

      const req = createMockRequest();
      const res = createMockResponse();

      middleware(req, res as unknown as Response, next);

      expect(res.headers.get('Retry-After')).toBe('0');
      expect(res.body).toEqual({
        error: 'Service shutting down',
        retry_after: 0,
      });
    });
  });
});
