/**
 * Unit tests for CallbackService.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { DatabaseService } from './DatabaseService.js';
import { CallbackService } from './CallbackService.js';
import type { SessionInfo, WorkContract } from '../types.js';
import type { CompletedSessionInfo } from '../SessionManager.js';

// ============================================================================
// Test Utilities
// ============================================================================

/**
 * Create a minimal work contract for testing.
 */
function createTestContract(overrides: Partial<WorkContract> = {}): WorkContract {
  return {
    task_id: `task-${crypto.randomUUID()}`,
    mode: 'automated',
    kind: 'implement',
    repo: '/path/to/repo',
    input: { prompt: 'Test prompt' },
    ...overrides,
  };
}

/**
 * Create a test session with optional callback URL.
 */
function createTestSession(callbackUrl?: string, status: 'completed' | 'failed' = 'completed'): SessionInfo {
  return {
    id: crypto.randomUUID(),
    workContract: createTestContract({ callback_url: callbackUrl }),
    status,
    createdAt: new Date(),
    completedAt: new Date(),
    exitCode: status === 'completed' ? 0 : 1,
    error: status === 'failed' ? 'Test error' : undefined,
  };
}

/**
 * Create a completed session with git info.
 */
function createCompletedSession(callbackUrl?: string): CompletedSessionInfo {
  return {
    id: crypto.randomUUID(),
    workContract: createTestContract({ callback_url: callbackUrl, project_id: 'my-project' }),
    status: 'completed',
    createdAt: new Date(),
    completedAt: new Date(),
    exitCode: 0,
    commitSha: 'abc123def456',
    branch: 'dispatch/test-session',
    projectBranch: 'project/my-project',
    filesChanged: 5,
    insertions: 100,
    deletions: 25,
    diff: 'diff --git a/test.ts b/test.ts\n+added line',
  };
}

/**
 * Mock fetch implementation that can be configured for different behaviors.
 */
function createMockFetch(options: {
  successOnAttempt?: number;
  failWithStatus?: number;
  timeout?: boolean;
  networkError?: boolean;
} = {}) {
  let callCount = 0;
  const calls: Array<{ url: string; payload: unknown }> = [];

  const mockFetch = vi.fn(async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    callCount++;
    const urlStr = typeof url === 'string' ? url : url instanceof URL ? url.toString() : url.url;
    calls.push({ url: urlStr, payload: JSON.parse(init?.body as string) });

    // Handle abort signal for timeout tests
    if (init?.signal) {
      const signal = init.signal as AbortSignal;
      if (signal.aborted) {
        const error = new Error('aborted');
        error.name = 'AbortError';
        throw error;
      }
    }

    // Simulate timeout - wait until abort
    if (options.timeout) {
      return new Promise((_, reject) => {
        const timer = setTimeout(() => {
          const error = new Error('Timeout');
          error.name = 'AbortError';
          reject(error);
        }, 10000);

        if (init?.signal) {
          (init.signal as AbortSignal).addEventListener('abort', () => {
            clearTimeout(timer);
            const error = new Error('aborted');
            error.name = 'AbortError';
            reject(error);
          });
        }
      });
    }

    // Simulate network error
    if (options.networkError) {
      throw new Error('Network error');
    }

    // Succeed on specific attempt (fail before that)
    if (options.successOnAttempt !== undefined) {
      if (callCount >= options.successOnAttempt) {
        return { ok: true, status: 200, statusText: 'OK' } as Response;
      }
      // Fail on earlier attempts
      return { ok: false, status: 500, statusText: 'Transient Error' } as Response;
    }

    // Always fail with specific status
    if (options.failWithStatus !== undefined) {
      return { ok: false, status: options.failWithStatus, statusText: 'Error' } as Response;
    }

    // Default: succeed
    return { ok: true, status: 200, statusText: 'OK' } as Response;
  });

  return { mockFetch, calls, getCallCount: () => callCount };
}

// ============================================================================
// Tests
// ============================================================================

describe('CallbackService', () => {
  let db: DatabaseService;
  let callbackService: CallbackService;
  let tempDir: string;
  let originalFetch: typeof global.fetch;

  beforeEach(() => {
    // Create temp directory and database
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-callback-test-'));
    const dbPath = path.join(tempDir, 'test.db');
    const migrationsDir = path.resolve(import.meta.dirname, '..', '..', 'migrations');

    db = new DatabaseService(dbPath, migrationsDir);
    db.runMigrations();

    // Store original fetch
    originalFetch = global.fetch;

    // Mock the logging module to suppress output during tests
    vi.mock('../logging/index.js', () => ({
      createLogger: () => ({
        trace: vi.fn(),
        debug: vi.fn(),
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
        fatal: vi.fn(),
        child: vi.fn(() => ({
          trace: vi.fn(),
          debug: vi.fn(),
          info: vi.fn(),
          warn: vi.fn(),
          error: vi.fn(),
          fatal: vi.fn(),
        })),
      }),
    }));
  });

  afterEach(() => {
    // Restore fetch
    global.fetch = originalFetch;

    // Clean up
    db.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  // ==========================================================================
  // No Callback URL Tests
  // ==========================================================================

  describe('when no callback_url is configured', () => {
    it('should silently no-op when session has no callback_url', async () => {
      const { mockFetch } = createMockFetch();
      global.fetch = mockFetch;

      callbackService = new CallbackService(db);
      const session = createTestSession(undefined);

      await callbackService.notify(session);

      expect(mockFetch).not.toHaveBeenCalled();
    });
  });

  // ==========================================================================
  // Successful Callback Tests
  // ==========================================================================

  describe('successful callback on first attempt', () => {
    it('should POST to callback URL with correct payload', async () => {
      const { mockFetch, calls } = createMockFetch();
      global.fetch = mockFetch;

      callbackService = new CallbackService(db);
      const session = createTestSession('https://example.com/callback');

      await callbackService.notify(session);

      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(calls[0].url).toBe('https://example.com/callback');
      expect(calls[0].payload).toMatchObject({
        session_id: session.id,
        task_id: session.workContract.task_id,
        status: 'completed',
        exit_code: 0,
      });
    });

    it('should include git info for completed sessions', async () => {
      const { mockFetch, calls } = createMockFetch();
      global.fetch = mockFetch;

      callbackService = new CallbackService(db);
      const session = createCompletedSession('https://example.com/callback');

      await callbackService.notify(session);

      expect(calls[0].payload).toMatchObject({
        commit_sha: 'abc123def456',
        branch: 'dispatch/test-session',
        project_branch: 'project/my-project',
        diff_stat: {
          files_changed: 5,
          insertions: 100,
          deletions: 25,
        },
        diff: 'diff --git a/test.ts b/test.ts\n+added line',
      });
    });

    it('should include error message for failed sessions', async () => {
      const { mockFetch, calls } = createMockFetch();
      global.fetch = mockFetch;

      callbackService = new CallbackService(db);
      const session = createTestSession('https://example.com/callback', 'failed');

      await callbackService.notify(session);

      expect(calls[0].payload).toMatchObject({
        status: 'failed',
        exit_code: 1,
        error: 'Test error',
      });
    });

    it('should update database with success status', async () => {
      const { mockFetch } = createMockFetch();
      global.fetch = mockFetch;

      // Create session in database first
      const session = createTestSession('https://example.com/callback');
      db.createSession({
        id: session.id,
        task_id: session.workContract.task_id,
        project_id: null,
        agent_type: 'claude-code',
        mode: 'automated',
        kind: 'implement',
        repo: '/path/to/repo',
        workspace: null,
        worktree_path: null,
        input_json: JSON.stringify(session.workContract.input),
        constraints_json: null,
        acceptance_json: null,
        callback_url: 'https://example.com/callback',
        callback_attempts: 0,
        callback_success: false,
        callback_last_attempt: null,
        commit_sha: null,
        branch: null,
        project_branch: null,
        files_changed: null,
        insertions: null,
        deletions: null,
        diff: null,
        status: 'completed',
        pid: null,
        exit_code: 0,
        error_message: null,
        created_at: new Date().toISOString(),
        started_at: null,
        completed_at: new Date().toISOString(),
      });

      callbackService = new CallbackService(db);
      await callbackService.notify(session);

      const record = db.getSession(session.id);
      expect(record?.callback_success).toBe(true);
      expect(record?.callback_attempts).toBe(1);
      expect(record?.callback_last_attempt).toBeDefined();
    });
  });

  // ==========================================================================
  // Retry Tests
  // ==========================================================================

  describe('retry logic', () => {
    it('should retry on transient failure and succeed', async () => {
      const { mockFetch, getCallCount } = createMockFetch({ successOnAttempt: 2 });
      global.fetch = mockFetch;

      callbackService = new CallbackService(db, {
        backoffBaseMs: 10, // Short backoff for tests
      });
      const session = createTestSession('https://example.com/callback');

      await callbackService.notify(session);

      expect(getCallCount()).toBe(2);
    });

    it('should fail after all retries exhausted', async () => {
      const { mockFetch, getCallCount } = createMockFetch({ failWithStatus: 500 });
      global.fetch = mockFetch;

      callbackService = new CallbackService(db, {
        maxAttempts: 3,
        backoffBaseMs: 10,
      });
      const session = createTestSession('https://example.com/callback');

      await callbackService.notify(session);

      expect(getCallCount()).toBe(3);
      // Logging is now handled by pino - behavior verified by call count
    });

    it('should use exponential backoff between retries', async () => {
      const { mockFetch } = createMockFetch({ failWithStatus: 500 });
      global.fetch = mockFetch;

      const startTime = Date.now();
      callbackService = new CallbackService(db, {
        maxAttempts: 3,
        backoffBaseMs: 50, // 50ms base = 50ms + 100ms = 150ms total
      });
      const session = createTestSession('https://example.com/callback');

      await callbackService.notify(session);

      const elapsed = Date.now() - startTime;
      // Should have waited at least 50ms + 100ms = 150ms (with some tolerance)
      expect(elapsed).toBeGreaterThanOrEqual(140);
    });

    it('should use 100ms base delay by default producing 100ms, 200ms backoff', async () => {
      vi.useFakeTimers();

      const { mockFetch, getCallCount } = createMockFetch({ failWithStatus: 500 });
      global.fetch = mockFetch;

      // Use default options (100ms base)
      callbackService = new CallbackService(db, { maxAttempts: 3 });
      const session = createTestSession('https://example.com/callback');

      // Start the notify call (will be blocked on first sleep)
      const notifyPromise = callbackService.notify(session);

      // First attempt happens immediately
      await vi.advanceTimersByTimeAsync(0);
      expect(getCallCount()).toBe(1);

      // After first failure, should wait 100ms (base * 2^0)
      await vi.advanceTimersByTimeAsync(99);
      expect(getCallCount()).toBe(1); // Still waiting
      await vi.advanceTimersByTimeAsync(1);
      expect(getCallCount()).toBe(2); // Second attempt

      // After second failure, should wait 200ms (base * 2^1)
      await vi.advanceTimersByTimeAsync(199);
      expect(getCallCount()).toBe(2); // Still waiting
      await vi.advanceTimersByTimeAsync(1);
      expect(getCallCount()).toBe(3); // Third attempt

      // Complete the promise
      await notifyPromise;

      vi.useRealTimers();
    });
  });

  // ==========================================================================
  // Timeout Tests
  // ==========================================================================

  describe('request timeout', () => {
    it('should timeout after configured duration', async () => {
      const { mockFetch } = createMockFetch({ timeout: true });
      global.fetch = mockFetch;

      callbackService = new CallbackService(db, {
        maxAttempts: 1,
        requestTimeoutMs: 50, // Short timeout for tests
      });
      const session = createTestSession('https://example.com/callback');

      await callbackService.notify(session);

      // Timeout behavior verified - logging is handled by pino
      expect(mockFetch).toHaveBeenCalled();
    });
  });

  // ==========================================================================
  // Diff Truncation Tests
  // ==========================================================================

  describe('diff truncation', () => {
    it('should truncate diff when exceeds max size', async () => {
      const { mockFetch, calls } = createMockFetch();
      global.fetch = mockFetch;

      const maxDiffSize = 100;
      callbackService = new CallbackService(db, { maxDiffSize });

      const session = createCompletedSession('https://example.com/callback');
      // Create a large diff
      session.diff = 'x'.repeat(200);

      await callbackService.notify(session);

      const payload = calls[0].payload as { diff: string };
      expect(payload.diff.length).toBeLessThanOrEqual(maxDiffSize + 20); // Allow for truncation message
      expect(payload.diff).toContain('... (truncated)');
    });

    it('should not truncate diff when under max size', async () => {
      const { mockFetch, calls } = createMockFetch();
      global.fetch = mockFetch;

      callbackService = new CallbackService(db, { maxDiffSize: 1000 });

      const session = createCompletedSession('https://example.com/callback');
      session.diff = 'small diff content';

      await callbackService.notify(session);

      const payload = calls[0].payload as { diff: string };
      expect(payload.diff).toBe('small diff content');
    });
  });

  // ==========================================================================
  // Git Info Omission Tests
  // ==========================================================================

  describe('git info handling', () => {
    it('should omit git info for failed sessions', async () => {
      const { mockFetch, calls } = createMockFetch();
      global.fetch = mockFetch;

      callbackService = new CallbackService(db);
      const session = createTestSession('https://example.com/callback', 'failed');

      await callbackService.notify(session);

      const payload = calls[0].payload as Record<string, unknown>;
      expect(payload.commit_sha).toBeUndefined();
      expect(payload.branch).toBeUndefined();
      expect(payload.diff_stat).toBeUndefined();
      expect(payload.diff).toBeUndefined();
    });

    it('should include partial git info when available', async () => {
      const { mockFetch, calls } = createMockFetch();
      global.fetch = mockFetch;

      callbackService = new CallbackService(db);
      const session = createCompletedSession('https://example.com/callback');
      // Remove some git info
      delete session.projectBranch;
      delete session.diff;

      await callbackService.notify(session);

      const payload = calls[0].payload as Record<string, unknown>;
      expect(payload.commit_sha).toBe('abc123def456');
      expect(payload.branch).toBe('dispatch/test-session');
      expect(payload.project_branch).toBeUndefined();
      expect(payload.diff).toBeUndefined();
    });
  });

  // ==========================================================================
  // Network Error Tests
  // ==========================================================================

  describe('network errors', () => {
    it('should handle network errors gracefully', async () => {
      const { mockFetch } = createMockFetch({ networkError: true });
      global.fetch = mockFetch;

      callbackService = new CallbackService(db, {
        maxAttempts: 2,
        backoffBaseMs: 10,
      });
      const session = createTestSession('https://example.com/callback');

      // Should not throw
      await callbackService.notify(session);

      // Verified by fetch being called and not throwing
      expect(mockFetch).toHaveBeenCalled();
    });
  });

  // ==========================================================================
  // Database Update Error Tests
  // ==========================================================================

  describe('database update errors', () => {
    it('should continue even if database update fails', async () => {
      const { mockFetch } = createMockFetch();
      global.fetch = mockFetch;

      // Spy on db method and make it throw
      const originalMethod = db.updateCallbackStatus.bind(db);
      db.updateCallbackStatus = vi.fn(() => {
        throw new Error('DB error');
      });

      callbackService = new CallbackService(db);
      const session = createTestSession('https://example.com/callback');

      // Should not throw despite database error
      await callbackService.notify(session);

      // Verified by not throwing despite db.updateCallbackStatus throwing

      // Restore original method
      db.updateCallbackStatus = originalMethod;
    });
  });

  // ==========================================================================
  // HTTP Status Code Tests
  // ==========================================================================

  describe('HTTP status codes', () => {
    it('should treat non-2xx status codes as errors', async () => {
      const { mockFetch, getCallCount } = createMockFetch({ failWithStatus: 404 });
      global.fetch = mockFetch;

      callbackService = new CallbackService(db, {
        maxAttempts: 3,
        backoffBaseMs: 10,
      });
      const session = createTestSession('https://example.com/callback');

      await callbackService.notify(session);

      expect(getCallCount()).toBe(3);
      // All attempts made - verified by call count
    });
  });

  // ==========================================================================
  // Configurable Options Tests
  // ==========================================================================

  describe('configurable options', () => {
    it('should use default options when not specified', async () => {
      const { mockFetch, getCallCount } = createMockFetch({ failWithStatus: 500 });
      global.fetch = mockFetch;

      // Use short backoff for test speed
      callbackService = new CallbackService(db, { backoffBaseMs: 10 });
      const session = createTestSession('https://example.com/callback');

      await callbackService.notify(session);

      expect(getCallCount()).toBe(3); // Default max attempts is 3
    });

    it('should respect custom maxAttempts', async () => {
      const { mockFetch, getCallCount } = createMockFetch({ failWithStatus: 500 });
      global.fetch = mockFetch;

      callbackService = new CallbackService(db, {
        maxAttempts: 5,
        backoffBaseMs: 10,
      });
      const session = createTestSession('https://example.com/callback');

      await callbackService.notify(session);

      expect(getCallCount()).toBe(5);
    });
  });

  // ==========================================================================
  // Payload Format Tests
  // ==========================================================================

  describe('payload format', () => {
    it('should include completed_at timestamp', async () => {
      const { mockFetch, calls } = createMockFetch();
      global.fetch = mockFetch;

      callbackService = new CallbackService(db);
      const session = createTestSession('https://example.com/callback');
      session.completedAt = new Date('2026-02-12T15:30:00.000Z');

      await callbackService.notify(session);

      const payload = calls[0].payload as { completed_at: string };
      expect(payload.completed_at).toBe('2026-02-12T15:30:00.000Z');
    });

    it('should use current time if completedAt is undefined', async () => {
      const { mockFetch, calls } = createMockFetch();
      global.fetch = mockFetch;

      callbackService = new CallbackService(db);
      const session = createTestSession('https://example.com/callback');
      session.completedAt = undefined;

      const beforeTime = new Date();
      await callbackService.notify(session);
      const afterTime = new Date();

      const payload = calls[0].payload as { completed_at: string };
      const completedAt = new Date(payload.completed_at);
      expect(completedAt.getTime()).toBeGreaterThanOrEqual(beforeTime.getTime());
      expect(completedAt.getTime()).toBeLessThanOrEqual(afterTime.getTime());
    });

    it('should send correct Content-Type header', async () => {
      const mockFetch = vi.fn().mockResolvedValue({ ok: true, status: 200 });
      global.fetch = mockFetch;

      callbackService = new CallbackService(db);
      const session = createTestSession('https://example.com/callback');

      await callbackService.notify(session);

      expect(mockFetch).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
        })
      );
    });
  });
});
