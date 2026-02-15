/**
 * Tests for retry utility with exponential backoff.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  isRetryableError,
  calculateBackoffDelay,
  retryWithBackoff,
  retryWithBackoffSync,
  RETRYABLE_ERROR_CODES,
} from './retry.js';

describe('retry utility', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('RETRYABLE_ERROR_CODES', () => {
    it('includes EBUSY, EPERM, ENOTEMPTY', () => {
      expect(RETRYABLE_ERROR_CODES).toContain('EBUSY');
      expect(RETRYABLE_ERROR_CODES).toContain('EPERM');
      expect(RETRYABLE_ERROR_CODES).toContain('ENOTEMPTY');
    });
  });

  describe('isRetryableError', () => {
    it('returns true for EBUSY error code', () => {
      const error = new Error('EBUSY: resource busy');
      (error as NodeJS.ErrnoException).code = 'EBUSY';
      expect(isRetryableError(error)).toBe(true);
    });

    it('returns true for EPERM error code', () => {
      const error = new Error('EPERM: operation not permitted');
      (error as NodeJS.ErrnoException).code = 'EPERM';
      expect(isRetryableError(error)).toBe(true);
    });

    it('returns true for ENOTEMPTY error code', () => {
      const error = new Error('ENOTEMPTY: directory not empty');
      (error as NodeJS.ErrnoException).code = 'ENOTEMPTY';
      expect(isRetryableError(error)).toBe(true);
    });

    it('returns true when code is in message but not in code property', () => {
      const error = new Error('Error: EBUSY: resource busy or locked');
      expect(isRetryableError(error)).toBe(true);
    });

    it('returns false for ENOENT error', () => {
      const error = new Error('ENOENT: no such file');
      (error as NodeJS.ErrnoException).code = 'ENOENT';
      expect(isRetryableError(error)).toBe(false);
    });

    it('returns false for generic error', () => {
      const error = new Error('Something went wrong');
      expect(isRetryableError(error)).toBe(false);
    });

    it('returns false for non-Error values', () => {
      expect(isRetryableError('string error')).toBe(false);
      expect(isRetryableError(null)).toBe(false);
      expect(isRetryableError(undefined)).toBe(false);
      expect(isRetryableError(42)).toBe(false);
    });
  });

  describe('calculateBackoffDelay', () => {
    it('returns initialDelay for first attempt', () => {
      expect(calculateBackoffDelay(1, 100, 3, 5000)).toBe(100);
    });

    it('applies exponential backoff correctly', () => {
      // attempt 1: 100 * 3^0 = 100
      expect(calculateBackoffDelay(1, 100, 3, 5000)).toBe(100);
      // attempt 2: 100 * 3^1 = 300
      expect(calculateBackoffDelay(2, 100, 3, 5000)).toBe(300);
      // attempt 3: 100 * 3^2 = 900
      expect(calculateBackoffDelay(3, 100, 3, 5000)).toBe(900);
      // attempt 4: 100 * 3^3 = 2700
      expect(calculateBackoffDelay(4, 100, 3, 5000)).toBe(2700);
    });

    it('caps delay at maxDelay', () => {
      // attempt 5: 100 * 3^4 = 8100, capped at 5000
      expect(calculateBackoffDelay(5, 100, 3, 5000)).toBe(5000);
      // attempt 10: would be huge, capped at 5000
      expect(calculateBackoffDelay(10, 100, 3, 5000)).toBe(5000);
    });

    it('works with different multipliers', () => {
      // multiplier 2
      expect(calculateBackoffDelay(1, 100, 2, 5000)).toBe(100);
      expect(calculateBackoffDelay(2, 100, 2, 5000)).toBe(200);
      expect(calculateBackoffDelay(3, 100, 2, 5000)).toBe(400);
    });
  });

  describe('retryWithBackoff (async)', () => {
    it('succeeds immediately when operation succeeds', async () => {
      const operation = vi.fn().mockResolvedValue('success');

      const result = await retryWithBackoff(operation);

      expect(result.success).toBe(true);
      expect(result.value).toBe('success');
      expect(result.attempts).toBe(1);
      expect(result.errors).toHaveLength(0);
      expect(operation).toHaveBeenCalledTimes(1);
    });

    it('retries on EBUSY error and succeeds', async () => {
      const ebusyError = new Error('EBUSY: resource busy');
      (ebusyError as NodeJS.ErrnoException).code = 'EBUSY';

      const operation = vi
        .fn()
        .mockRejectedValueOnce(ebusyError)
        .mockRejectedValueOnce(ebusyError)
        .mockResolvedValue('success');

      const resultPromise = retryWithBackoff(operation, { maxRetries: 4 });

      // First attempt fails, waits 100ms
      await vi.advanceTimersByTimeAsync(100);
      // Second attempt fails, waits 300ms
      await vi.advanceTimersByTimeAsync(300);
      // Third attempt succeeds

      const result = await resultPromise;

      expect(result.success).toBe(true);
      expect(result.value).toBe('success');
      expect(result.attempts).toBe(3);
      expect(result.errors).toHaveLength(2);
      expect(operation).toHaveBeenCalledTimes(3);
    });

    it('gives up after max retries on persistent EBUSY', async () => {
      const ebusyError = new Error('EBUSY: resource busy');
      (ebusyError as NodeJS.ErrnoException).code = 'EBUSY';

      const operation = vi.fn().mockRejectedValue(ebusyError);

      const resultPromise = retryWithBackoff(operation, { maxRetries: 3 });

      // Advance through all retry delays
      // Attempt 1 fails, wait 100ms
      await vi.advanceTimersByTimeAsync(100);
      // Attempt 2 fails, wait 300ms
      await vi.advanceTimersByTimeAsync(300);
      // Attempt 3 fails, wait 900ms
      await vi.advanceTimersByTimeAsync(900);
      // Attempt 4 fails, no more retries

      const result = await resultPromise;

      expect(result.success).toBe(false);
      expect(result.attempts).toBe(4); // initial + 3 retries
      expect(result.finalError).toBe(ebusyError);
      expect(result.errors).toHaveLength(4);
      expect(operation).toHaveBeenCalledTimes(4);
    });

    it('does not retry on non-retryable error', async () => {
      const notFoundError = new Error('ENOENT: no such file');
      (notFoundError as NodeJS.ErrnoException).code = 'ENOENT';

      const operation = vi.fn().mockRejectedValue(notFoundError);

      const result = await retryWithBackoff(operation, { maxRetries: 4 });

      expect(result.success).toBe(false);
      expect(result.attempts).toBe(1);
      expect(result.finalError).toBe(notFoundError);
      expect(operation).toHaveBeenCalledTimes(1);
    });

    it('respects maxDelayMs cap', async () => {
      const ebusyError = new Error('EBUSY: resource busy');
      (ebusyError as NodeJS.ErrnoException).code = 'EBUSY';

      const operation = vi.fn().mockRejectedValue(ebusyError);

      // With initialDelayMs=1000, backoffMultiplier=3, maxDelayMs=2000
      // attempt 1: delay = 1000 (under cap)
      // attempt 2: delay = 3000 -> capped to 2000
      const resultPromise = retryWithBackoff(operation, {
        maxRetries: 2,
        initialDelayMs: 1000,
        backoffMultiplier: 3,
        maxDelayMs: 2000,
      });

      // First delay: 1000ms
      await vi.advanceTimersByTimeAsync(1000);
      // Second delay: should be capped at 2000ms (not 3000ms)
      await vi.advanceTimersByTimeAsync(2000);

      const result = await resultPromise;

      expect(result.success).toBe(false);
      expect(result.attempts).toBe(3);
    });

    it('handles errors in message string (fallback detection)', async () => {
      // Error without code property but with EBUSY in message
      const messageError = new Error('Failed with EBUSY, resource is busy');

      const operation = vi
        .fn()
        .mockRejectedValueOnce(messageError)
        .mockResolvedValue('success');

      const resultPromise = retryWithBackoff(operation, { maxRetries: 2 });

      await vi.advanceTimersByTimeAsync(100);

      const result = await resultPromise;

      expect(result.success).toBe(true);
      expect(result.attempts).toBe(2);
    });
  });

  describe('retryWithBackoffSync', () => {
    beforeEach(() => {
      vi.useRealTimers(); // Sync version uses busy-wait, needs real timers
    });

    it('succeeds immediately when operation succeeds', () => {
      const operation = vi.fn().mockReturnValue('success');

      const result = retryWithBackoffSync(operation);

      expect(result.success).toBe(true);
      expect(result.value).toBe('success');
      expect(result.attempts).toBe(1);
      expect(operation).toHaveBeenCalledTimes(1);
    });

    it('retries on EBUSY and succeeds on third attempt', () => {
      const ebusyError = new Error('EBUSY');
      (ebusyError as NodeJS.ErrnoException).code = 'EBUSY';

      const operation = vi
        .fn()
        .mockImplementationOnce(() => { throw ebusyError; })
        .mockImplementationOnce(() => { throw ebusyError; })
        .mockReturnValue('success');

      // Use very short delays for test speed
      const result = retryWithBackoffSync(operation, {
        maxRetries: 4,
        initialDelayMs: 1,
        backoffMultiplier: 1,
        maxDelayMs: 5,
      });

      expect(result.success).toBe(true);
      expect(result.value).toBe('success');
      expect(result.attempts).toBe(3);
      expect(result.errors).toHaveLength(2);
      expect(operation).toHaveBeenCalledTimes(3);
    });

    it('gives up after max retries', () => {
      const ebusyError = new Error('EBUSY');
      (ebusyError as NodeJS.ErrnoException).code = 'EBUSY';

      const operation = vi.fn().mockImplementation(() => { throw ebusyError; });

      const result = retryWithBackoffSync(operation, {
        maxRetries: 2,
        initialDelayMs: 1,
        backoffMultiplier: 1,
        maxDelayMs: 5,
      });

      expect(result.success).toBe(false);
      expect(result.attempts).toBe(3); // initial + 2 retries
      expect(result.finalError).toBe(ebusyError);
      expect(operation).toHaveBeenCalledTimes(3);
    });

    it('does not retry on non-retryable error', () => {
      const accessError = new Error('EACCES: permission denied');
      (accessError as NodeJS.ErrnoException).code = 'EACCES';

      const operation = vi.fn().mockImplementation(() => { throw accessError; });

      const result = retryWithBackoffSync(operation, { maxRetries: 4 });

      expect(result.success).toBe(false);
      expect(result.attempts).toBe(1);
      expect(operation).toHaveBeenCalledTimes(1);
    });

    it('includes context in logging', () => {
      const ebusyError = new Error('EBUSY');
      (ebusyError as NodeJS.ErrnoException).code = 'EBUSY';

      const operation = vi.fn().mockImplementation(() => { throw ebusyError; });

      // Just verify it doesn't throw with context
      const result = retryWithBackoffSync(operation, {
        maxRetries: 1,
        initialDelayMs: 1,
        context: 'removing /tmp/test-dir',
      });

      expect(result.success).toBe(false);
    });
  });
});
