/**
 * Retry utility with exponential backoff for transient errors.
 *
 * Designed for Windows file locking scenarios where operations may fail
 * temporarily due to processes holding file handles.
 */

import { createLogger } from '../logging/index.js';

const log = createLogger('RetryUtil');

/**
 * Error codes considered retryable (transient file locking errors).
 * - EBUSY: Resource busy or locked
 * - EPERM: Permission error (often file locks on Windows)
 * - ENOTEMPTY: Directory not empty (race condition during removal)
 */
export const RETRYABLE_ERROR_CODES = ['EBUSY', 'EPERM', 'ENOTEMPTY'] as const;

/**
 * Configuration options for retry behavior.
 */
export interface RetryOptions {
  /** Maximum number of retry attempts (default: 4) */
  maxRetries?: number;
  /** Initial delay in milliseconds before first retry (default: 100) */
  initialDelayMs?: number;
  /** Maximum delay between retries in milliseconds (default: 5000) */
  maxDelayMs?: number;
  /** Multiplier for exponential backoff (default: 3) */
  backoffMultiplier?: number;
  /** Optional context for logging */
  context?: string;
}

/**
 * Result of a retry operation.
 */
export interface RetryResult<T> {
  success: boolean;
  value?: T;
  attempts: number;
  finalError?: Error;
  /** All errors encountered during retries */
  errors: Error[];
}

/**
 * Check if an error is retryable based on its code.
 *
 * Handles both Node.js system errors (with code property) and
 * errors with code embedded in the message.
 */
export function isRetryableError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }

  // Check error.code for Node.js system errors
  const nodeError = error as NodeJS.ErrnoException;
  if (nodeError.code && RETRYABLE_ERROR_CODES.includes(nodeError.code as typeof RETRYABLE_ERROR_CODES[number])) {
    return true;
  }

  // Check error message for error codes (fallback)
  const message = error.message;
  return RETRYABLE_ERROR_CODES.some((code) => message.includes(code));
}

/**
 * Calculate delay for a given attempt using exponential backoff.
 *
 * Delays follow pattern: initialDelay, initialDelay*multiplier, initialDelay*multiplier^2, ...
 * Example with defaults: 100ms, 300ms, 900ms, 2700ms (capped at maxDelay)
 */
export function calculateBackoffDelay(
  attempt: number,
  initialDelayMs: number,
  backoffMultiplier: number,
  maxDelayMs: number
): number {
  // attempt is 1-based, so for first retry (attempt=1), use initialDelay
  const delay = initialDelayMs * Math.pow(backoffMultiplier, attempt - 1);
  return Math.min(delay, maxDelayMs);
}

/**
 * Sleep for a given number of milliseconds.
 */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Execute an async operation with retry-on-transient-error behavior.
 *
 * Retries on EBUSY, EPERM, and ENOTEMPTY errors with exponential backoff.
 * Non-retryable errors cause immediate failure without retry.
 *
 * @param operation - Async function to execute
 * @param options - Retry configuration
 * @returns Result containing success status, value, and error information
 *
 * @example
 * ```typescript
 * const result = await retryWithBackoff(
 *   async () => fs.promises.rm(path, { recursive: true }),
 *   { maxRetries: 4, context: `removing ${path}` }
 * );
 * if (!result.success) {
 *   log.error({ error: result.finalError }, 'Failed after retries');
 * }
 * ```
 */
export async function retryWithBackoff<T>(
  operation: () => Promise<T>,
  options: RetryOptions = {}
): Promise<RetryResult<T>> {
  const {
    maxRetries = 4,
    initialDelayMs = 100,
    maxDelayMs = 5000,
    backoffMultiplier = 3,
    context = 'operation',
  } = options;

  const errors: Error[] = [];
  let attempts = 0;

  while (attempts <= maxRetries) {
    attempts++;
    try {
      const value = await operation();
      return { success: true, value, attempts, errors };
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      errors.push(err);

      const isLastAttempt = attempts > maxRetries;
      const shouldRetry = isRetryableError(error) && !isLastAttempt;

      if (shouldRetry) {
        const delay = calculateBackoffDelay(attempts, initialDelayMs, backoffMultiplier, maxDelayMs);
        log.warn(
          {
            attempt: attempts,
            maxRetries,
            delayMs: delay,
            errorCode: (err as NodeJS.ErrnoException).code,
            errorMessage: err.message,
            context,
          },
          `Retryable error during ${context}, attempt ${attempts}/${maxRetries + 1}, retrying in ${delay}ms`
        );
        await sleep(delay);
      } else {
        // Final attempt or non-retryable error
        if (!isRetryableError(error)) {
          log.debug(
            {
              attempt: attempts,
              errorCode: (err as NodeJS.ErrnoException).code,
              errorMessage: err.message,
              context,
            },
            `Non-retryable error during ${context}`
          );
        } else {
          log.error(
            {
              attempt: attempts,
              totalAttempts: attempts,
              errorCode: (err as NodeJS.ErrnoException).code,
              errorMessage: err.message,
              context,
            },
            `Failed after ${attempts} attempts during ${context}`
          );
        }
        return { success: false, attempts, finalError: err, errors };
      }
    }
  }

  // Should not reach here, but handle edge case
  const lastError = errors[errors.length - 1] || new Error('Unknown error');
  return { success: false, attempts, finalError: lastError, errors };
}

/**
 * Execute a sync operation with retry-on-transient-error behavior.
 *
 * Synchronous version that blocks between retries.
 * Prefer retryWithBackoff for async contexts.
 *
 * @param operation - Sync function to execute
 * @param options - Retry configuration
 * @returns Result containing success status, value, and error information
 */
export function retryWithBackoffSync<T>(
  operation: () => T,
  options: RetryOptions = {}
): RetryResult<T> {
  const {
    maxRetries = 4,
    initialDelayMs = 100,
    maxDelayMs = 5000,
    backoffMultiplier = 3,
    context = 'operation',
  } = options;

  const errors: Error[] = [];
  let attempts = 0;

  while (attempts <= maxRetries) {
    attempts++;
    try {
      const value = operation();
      return { success: true, value, attempts, errors };
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      errors.push(err);

      const isLastAttempt = attempts > maxRetries;
      const shouldRetry = isRetryableError(error) && !isLastAttempt;

      if (shouldRetry) {
        const delay = calculateBackoffDelay(attempts, initialDelayMs, backoffMultiplier, maxDelayMs);
        log.warn(
          {
            attempt: attempts,
            maxRetries,
            delayMs: delay,
            errorCode: (err as NodeJS.ErrnoException).code,
            errorMessage: err.message,
            context,
          },
          `Retryable error during ${context}, attempt ${attempts}/${maxRetries + 1}, retrying in ${delay}ms`
        );
        // Synchronous sleep using busy-wait (not ideal, but necessary for sync API)
        const end = Date.now() + delay;
        while (Date.now() < end) {
          // Busy wait
        }
      } else {
        if (!isRetryableError(error)) {
          log.debug(
            {
              attempt: attempts,
              errorCode: (err as NodeJS.ErrnoException).code,
              errorMessage: err.message,
              context,
            },
            `Non-retryable error during ${context}`
          );
        } else {
          log.error(
            {
              attempt: attempts,
              totalAttempts: attempts,
              errorCode: (err as NodeJS.ErrnoException).code,
              errorMessage: err.message,
              context,
            },
            `Failed after ${attempts} attempts during ${context}`
          );
        }
        return { success: false, attempts, finalError: err, errors };
      }
    }
  }

  const lastError = errors[errors.length - 1] || new Error('Unknown error');
  return { success: false, attempts, finalError: lastError, errors };
}
