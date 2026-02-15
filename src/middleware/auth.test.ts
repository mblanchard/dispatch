/**
 * Tests for authentication middleware.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { Request, Response } from 'express';
import { authMiddleware, strictAuthMiddleware } from './auth.js';

// Mock Express request/response
function createMockReq(overrides: Partial<Request> = {}): Request {
  const headers: Record<string, string> = {};
  return {
    method: 'GET',
    path: '/test',
    url: '/test',
    headers,
    get: vi.fn((name: string) => headers[name.toLowerCase()]),
    ...overrides,
  } as unknown as Request;
}

function createMockReqWithAuth(token: string, method = 'GET'): Request {
  const headers: Record<string, string> = {
    authorization: `Bearer ${token}`,
  };
  return {
    method,
    path: '/test',
    url: '/test',
    headers,
    get: vi.fn((name: string) => headers[name.toLowerCase()]),
  } as unknown as Request;
}

interface MockRes extends Response {
  _statusCode: number;
  _json: unknown;
}

function createMockRes(): MockRes {
  const res = {
    _statusCode: 200,
    _json: null as unknown,
    status(code: number) {
      this._statusCode = code;
      return this;
    },
    json(data: unknown) {
      this._json = data;
      return this;
    },
  };
  return res as unknown as MockRes;
}

describe('authMiddleware', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    vi.clearAllMocks();
    // Clone env to restore later
    process.env = { ...originalEnv };
  });

  afterEach(() => {
    process.env = originalEnv;
    vi.restoreAllMocks();
  });

  describe('when DISPATCH_API_TOKEN is not set', () => {
    beforeEach(() => {
      delete process.env.DISPATCH_API_TOKEN;
    });

    it('should allow GET requests without auth', () => {
      const middleware = authMiddleware();
      const req = createMockReq({ method: 'GET' });
      const res = createMockRes();
      const next = vi.fn();

      middleware(req, res, next);

      expect(next).toHaveBeenCalled();
      expect(res._statusCode).toBe(200);
    });

    it('should allow POST requests without auth (dev mode)', () => {
      const middleware = authMiddleware();
      const req = createMockReq({ method: 'POST' });
      const res = createMockRes();
      const next = vi.fn();

      middleware(req, res, next);

      expect(next).toHaveBeenCalled();
      expect(res._statusCode).toBe(200);
    });

    it('should allow DELETE requests without auth (dev mode)', () => {
      const middleware = authMiddleware();
      const req = createMockReq({ method: 'DELETE' });
      const res = createMockRes();
      const next = vi.fn();

      middleware(req, res, next);

      expect(next).toHaveBeenCalled();
      expect(res._statusCode).toBe(200);
    });
  });

  describe('when DISPATCH_API_TOKEN is set', () => {
    const testToken = 'test-secret-token';

    beforeEach(() => {
      process.env.DISPATCH_API_TOKEN = testToken;
    });

    describe('GET requests (read operations)', () => {
      it('should allow GET requests without auth header', () => {
        const middleware = authMiddleware();
        const req = createMockReq({ method: 'GET' });
        const res = createMockRes();
        const next = vi.fn();

        middleware(req, res, next);

        expect(next).toHaveBeenCalled();
        expect(res._statusCode).toBe(200);
      });
    });

    describe('POST requests (mutation operations)', () => {
      it('should reject POST without Authorization header', () => {
        const middleware = authMiddleware();
        const req = createMockReq({ method: 'POST' });
        const res = createMockRes();
        const next = vi.fn();

        middleware(req, res, next);

        expect(next).not.toHaveBeenCalled();
        expect(res._statusCode).toBe(401);
        expect(res._json).toEqual({
          error: 'unauthorized',
          message: 'Authorization header required',
        });
      });

      it('should reject POST with invalid token', () => {
        const middleware = authMiddleware();
        const req = createMockReqWithAuth('wrong-token', 'POST');
        const res = createMockRes();
        const next = vi.fn();

        middleware(req, res, next);

        expect(next).not.toHaveBeenCalled();
        expect(res._statusCode).toBe(401);
        expect(res._json).toEqual({
          error: 'unauthorized',
          message: 'Invalid token',
        });
      });

      it('should reject POST with malformed Authorization header', () => {
        const middleware = authMiddleware();
        const headers: Record<string, string> = {
          authorization: 'InvalidFormat token',
        };
        const req = {
          method: 'POST',
          path: '/test',
          url: '/test',
          headers,
          get: vi.fn((name: string) => headers[name.toLowerCase()]),
        } as unknown as Request;
        const res = createMockRes();
        const next = vi.fn();

        middleware(req, res, next);

        expect(next).not.toHaveBeenCalled();
        expect(res._statusCode).toBe(401);
        expect(res._json).toEqual({
          error: 'unauthorized',
          message: 'Authorization header must be in format: Bearer <token>',
        });
      });

      it('should allow POST with valid token', () => {
        const middleware = authMiddleware();
        const req = createMockReqWithAuth(testToken, 'POST');
        const res = createMockRes();
        const next = vi.fn();

        middleware(req, res, next);

        expect(next).toHaveBeenCalled();
        expect(res._statusCode).toBe(200);
      });
    });

    describe('DELETE requests (mutation operations)', () => {
      it('should reject DELETE without Authorization header', () => {
        const middleware = authMiddleware();
        const req = createMockReq({ method: 'DELETE' });
        const res = createMockRes();
        const next = vi.fn();

        middleware(req, res, next);

        expect(next).not.toHaveBeenCalled();
        expect(res._statusCode).toBe(401);
      });

      it('should allow DELETE with valid token', () => {
        const middleware = authMiddleware();
        const req = createMockReqWithAuth(testToken, 'DELETE');
        const res = createMockRes();
        const next = vi.fn();

        middleware(req, res, next);

        expect(next).toHaveBeenCalled();
      });
    });

    describe('PUT and PATCH requests', () => {
      it('should reject PUT without auth', () => {
        const middleware = authMiddleware();
        const req = createMockReq({ method: 'PUT' });
        const res = createMockRes();
        const next = vi.fn();

        middleware(req, res, next);

        expect(next).not.toHaveBeenCalled();
        expect(res._statusCode).toBe(401);
      });

      it('should reject PATCH without auth', () => {
        const middleware = authMiddleware();
        const req = createMockReq({ method: 'PATCH' });
        const res = createMockRes();
        const next = vi.fn();

        middleware(req, res, next);

        expect(next).not.toHaveBeenCalled();
        expect(res._statusCode).toBe(401);
      });
    });
  });

  describe('config.token override', () => {
    beforeEach(() => {
      // Even if env var is set, config.token should take precedence
      process.env.DISPATCH_API_TOKEN = 'env-token';
    });

    it('should use config.token instead of env var', () => {
      const configToken = 'config-override-token';
      const middleware = authMiddleware({ token: configToken });

      // Request with env token should fail
      const req1 = createMockReqWithAuth('env-token', 'POST');
      const res1 = createMockRes();
      const next1 = vi.fn();
      middleware(req1, res1, next1);
      expect(next1).not.toHaveBeenCalled();
      expect(res1._statusCode).toBe(401);

      // Request with config token should succeed
      const req2 = createMockReqWithAuth(configToken, 'POST');
      const res2 = createMockRes();
      const next2 = vi.fn();
      middleware(req2, res2, next2);
      expect(next2).toHaveBeenCalled();
    });
  });

  describe('custom tokenEnvVar', () => {
    beforeEach(() => {
      delete process.env.DISPATCH_API_TOKEN;
      process.env.CUSTOM_TOKEN = 'custom-env-token';
    });

    it('should use custom env var name', () => {
      const middleware = authMiddleware({ tokenEnvVar: 'CUSTOM_TOKEN' });
      const req = createMockReqWithAuth('custom-env-token', 'POST');
      const res = createMockRes();
      const next = vi.fn();

      middleware(req, res, next);

      expect(next).toHaveBeenCalled();
    });
  });

  describe('Bearer format validation', () => {
    beforeEach(() => {
      process.env.DISPATCH_API_TOKEN = 'test-token';
    });

    it('should accept lowercase bearer', () => {
      const middleware = authMiddleware();
      const headers: Record<string, string> = {
        authorization: 'bearer test-token',
      };
      const req = {
        method: 'POST',
        path: '/test',
        url: '/test',
        headers,
        get: vi.fn((name: string) => headers[name.toLowerCase()]),
      } as unknown as Request;
      const res = createMockRes();
      const next = vi.fn();

      middleware(req, res, next);

      expect(next).toHaveBeenCalled();
    });

    it('should accept uppercase BEARER', () => {
      const middleware = authMiddleware();
      const headers: Record<string, string> = {
        authorization: 'BEARER test-token',
      };
      const req = {
        method: 'POST',
        path: '/test',
        url: '/test',
        headers,
        get: vi.fn((name: string) => headers[name.toLowerCase()]),
      } as unknown as Request;
      const res = createMockRes();
      const next = vi.fn();

      middleware(req, res, next);

      expect(next).toHaveBeenCalled();
    });

    it('should reject missing space after Bearer', () => {
      const middleware = authMiddleware();
      const headers: Record<string, string> = {
        authorization: 'Bearertest-token',
      };
      const req = {
        method: 'POST',
        path: '/test',
        url: '/test',
        headers,
        get: vi.fn((name: string) => headers[name.toLowerCase()]),
      } as unknown as Request;
      const res = createMockRes();
      const next = vi.fn();

      middleware(req, res, next);

      expect(next).not.toHaveBeenCalled();
      expect(res._statusCode).toBe(401);
    });
  });
});

describe('strictAuthMiddleware', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    vi.clearAllMocks();
    process.env = { ...originalEnv };
  });

  afterEach(() => {
    process.env = originalEnv;
    vi.restoreAllMocks();
  });

  describe('when DISPATCH_API_TOKEN is set', () => {
    const testToken = 'strict-test-token';

    beforeEach(() => {
      process.env.DISPATCH_API_TOKEN = testToken;
    });

    it('should require auth for GET requests', () => {
      const middleware = strictAuthMiddleware();
      const req = createMockReq({ method: 'GET' });
      const res = createMockRes();
      const next = vi.fn();

      middleware(req, res, next);

      expect(next).not.toHaveBeenCalled();
      expect(res._statusCode).toBe(401);
    });

    it('should allow GET with valid token', () => {
      const middleware = strictAuthMiddleware();
      const req = createMockReqWithAuth(testToken, 'GET');
      const res = createMockRes();
      const next = vi.fn();

      middleware(req, res, next);

      expect(next).toHaveBeenCalled();
    });

    it('should require auth for POST requests', () => {
      const middleware = strictAuthMiddleware();
      const req = createMockReq({ method: 'POST' });
      const res = createMockRes();
      const next = vi.fn();

      middleware(req, res, next);

      expect(next).not.toHaveBeenCalled();
      expect(res._statusCode).toBe(401);
    });

    it('should allow POST with valid token', () => {
      const middleware = strictAuthMiddleware();
      const req = createMockReqWithAuth(testToken, 'POST');
      const res = createMockRes();
      const next = vi.fn();

      middleware(req, res, next);

      expect(next).toHaveBeenCalled();
    });
  });

  describe('when DISPATCH_API_TOKEN is not set', () => {
    beforeEach(() => {
      delete process.env.DISPATCH_API_TOKEN;
    });

    it('should allow all requests (dev mode)', () => {
      const middleware = strictAuthMiddleware();

      // GET without auth
      const req1 = createMockReq({ method: 'GET' });
      const res1 = createMockRes();
      const next1 = vi.fn();
      middleware(req1, res1, next1);
      expect(next1).toHaveBeenCalled();

      // POST without auth
      const req2 = createMockReq({ method: 'POST' });
      const res2 = createMockRes();
      const next2 = vi.fn();
      middleware(req2, res2, next2);
      expect(next2).toHaveBeenCalled();
    });
  });
});
