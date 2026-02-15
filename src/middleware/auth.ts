/**
 * Authentication middleware for protecting mutation endpoints.
 *
 * Uses static token authentication via DISPATCH_API_TOKEN environment variable.
 * If the env var is not set, auth is disabled (dev convenience).
 * Read endpoints (GET) are allowed without auth; mutation endpoints (POST, DELETE) require auth.
 */

import type { Request, Response, NextFunction, RequestHandler } from 'express';
import { createLogger } from '../logging/index.js';

const log = createLogger('Auth');

/**
 * Configuration for auth middleware.
 */
export interface AuthMiddlewareConfig {
  /** Environment variable name for the token (default: DISPATCH_API_TOKEN) */
  tokenEnvVar?: string;
  /** Override token value for testing (if set, takes precedence over env var) */
  token?: string;
}

/**
 * Result of token validation.
 */
interface TokenValidationResult {
  valid: boolean;
  reason?: 'missing_header' | 'invalid_format' | 'invalid_token';
}

/**
 * Validate the Authorization header against the expected token.
 *
 * @param authHeader - The Authorization header value
 * @param expectedToken - The expected token
 * @returns Validation result with reason if invalid
 */
function validateToken(authHeader: string | undefined, expectedToken: string): TokenValidationResult {
  if (!authHeader) {
    return { valid: false, reason: 'missing_header' };
  }

  // Expect "Bearer <token>" format
  const parts = authHeader.split(' ');
  if (parts.length !== 2 || parts[0].toLowerCase() !== 'bearer') {
    return { valid: false, reason: 'invalid_format' };
  }

  const providedToken = parts[1];
  if (providedToken !== expectedToken) {
    return { valid: false, reason: 'invalid_token' };
  }

  return { valid: true };
}

/**
 * Get error message for validation failure reason.
 */
function getErrorMessage(reason: TokenValidationResult['reason']): string {
  switch (reason) {
    case 'missing_header':
      return 'Authorization header required';
    case 'invalid_format':
      return 'Authorization header must be in format: Bearer <token>';
    case 'invalid_token':
      return 'Invalid token';
    default:
      return 'Unauthorized';
  }
}

/**
 * Create authentication middleware for mutation endpoints.
 *
 * This middleware:
 * 1. Checks if DISPATCH_API_TOKEN env var is set
 * 2. If not set, allows all requests (dev mode)
 * 3. If set, validates Authorization: Bearer <token> header
 * 4. Returns 401 Unauthorized for missing/invalid tokens
 *
 * @param config - Optional configuration
 * @returns Express middleware that enforces auth on mutation methods
 */
export function authMiddleware(config: AuthMiddlewareConfig = {}): RequestHandler {
  const { tokenEnvVar = 'DISPATCH_API_TOKEN', token: configToken } = config;

  return (req: Request, res: Response, next: NextFunction): void => {
    // Get token - config override takes precedence over env var
    const expectedToken = configToken ?? process.env[tokenEnvVar];

    // If no token configured, auth is disabled (dev mode)
    if (!expectedToken) {
      next();
      return;
    }

    // Only require auth for mutation methods (POST, PUT, PATCH, DELETE)
    const mutationMethods = ['POST', 'PUT', 'PATCH', 'DELETE'];
    if (!mutationMethods.includes(req.method)) {
      next();
      return;
    }

    // Validate the token
    const authHeader = req.get('Authorization');
    const result = validateToken(authHeader, expectedToken);

    if (!result.valid) {
      log.warn({ method: req.method, path: req.path, reason: result.reason }, 'Auth failed');
      res.status(401).json({
        error: 'unauthorized',
        message: getErrorMessage(result.reason),
      });
      return;
    }

    next();
  };
}

/**
 * Create middleware that requires auth for all requests (regardless of method).
 *
 * Use this for routes that should always require authentication,
 * including GET requests (e.g., sensitive data endpoints).
 *
 * @param config - Optional configuration
 * @returns Express middleware that enforces auth on all requests
 */
export function strictAuthMiddleware(config: AuthMiddlewareConfig = {}): RequestHandler {
  const { tokenEnvVar = 'DISPATCH_API_TOKEN', token: configToken } = config;

  return (req: Request, res: Response, next: NextFunction): void => {
    // Get token - config override takes precedence over env var
    const expectedToken = configToken ?? process.env[tokenEnvVar];

    // If no token configured, auth is disabled (dev mode)
    if (!expectedToken) {
      next();
      return;
    }

    // Validate the token for ALL requests
    const authHeader = req.get('Authorization');
    const result = validateToken(authHeader, expectedToken);

    if (!result.valid) {
      log.warn({ method: req.method, path: req.path, reason: result.reason }, 'Auth failed');
      res.status(401).json({
        error: 'unauthorized',
        message: getErrorMessage(result.reason),
      });
      return;
    }

    next();
  };
}
