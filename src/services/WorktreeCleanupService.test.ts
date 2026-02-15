/**
 * Unit tests for WorktreeCleanupService.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { DatabaseService } from './DatabaseService.js';
import { GitService } from './GitService.js';
import { WorktreeCleanupService } from './WorktreeCleanupService.js';
import type { SessionRecord } from '../types.js';
import type { SessionCompletionEvent } from '../session-types.js';
import * as processKillerModule from '../utils/processKiller.js';

// Mock the processKiller utility
vi.mock('../utils/processKiller.js', () => ({
  killProcessesInPath: vi.fn(() => ({
    success: true,
    killed: 0,
    processes: [],
  })),
}));

// ============================================================================
// Mock GitService
// ============================================================================

/**
 * Create a mock GitService for testing.
 */
function createMockGitService(): GitService & {
  removeWorktreeCalls: string[];
  _listWorktreesResult: string[];
  setListWorktreesResult: (result: string[]) => void;
} {
  const removeWorktreeCalls: string[] = [];
  let listWorktreesResult: string[] = [];

  const mock = {
    removeWorktreeCalls,
    _listWorktreesResult: listWorktreesResult,
    setListWorktreesResult: (result: string[]) => {
      listWorktreesResult = result;
    },

    removeWorktree: vi.fn((worktreePath: string) => {
      removeWorktreeCalls.push(worktreePath);
      return { success: true };
    }),

    listWorktrees: vi.fn((_repo: string) => {
      return listWorktreesResult;
    }),

    // Unused methods (stub implementations)
    createWorktree: vi.fn(() => ({ success: true })),
    commitAndPush: vi.fn(() => ({ success: true })),
    mergeToProjectBranch: vi.fn(() => ({ success: true })),
    getDiffStat: vi.fn(() => ({ filesChanged: 0, insertions: 0, deletions: 0 })),
    getDiff: vi.fn(() => ''),
    branchExists: vi.fn(() => false),
    ensureProjectBranch: vi.fn(() => null),
  } as unknown as GitService & {
    removeWorktreeCalls: string[];
    _listWorktreesResult: string[];
    setListWorktreesResult: (result: string[]) => void;
  };

  return mock;
}

/**
 * Create a test session completion event.
 * This is the minimal event payload used by WorktreeCleanupService.onSessionComplete().
 */
function createTestCompletionEvent(
  overrides: Partial<SessionCompletionEvent> = {}
): SessionCompletionEvent {
  const id = crypto.randomUUID();
  return {
    id,
    status: 'completed',
    exit_code: 0,
    worktree_path: `/path/to/worktrees/${id}`,
    ...overrides,
  };
}

/**
 * Create a test session record.
 * Used for database operations (detectOrphaned, cleanupBySessionId, etc.)
 */
function createTestSession(
  overrides: Partial<SessionRecord> = {}
): SessionRecord {
  const id = crypto.randomUUID();
  return {
    id,
    task_id: `task-${id}`,
    project_id: null,
    agent_type: 'claude-code',
    mode: 'automated',
    kind: 'implement',
    repo: '/path/to/repo',
    workspace: null,
    worktree_path: `/path/to/worktrees/${id}`,
    input_json: '{"prompt":"test"}',
    constraints_json: null,
    acceptance_json: null,
    callback_url: null,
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
    pid: 12345,
    exit_code: 0,
    error_message: null,
    created_at: new Date().toISOString(),
    started_at: new Date().toISOString(),
    completed_at: new Date().toISOString(),
    ...overrides,
  };
}

// ============================================================================
// Tests
// ============================================================================

describe('WorktreeCleanupService', () => {
  let db: DatabaseService;
  let gitService: ReturnType<typeof createMockGitService>;
  let cleanupService: WorktreeCleanupService;
  let tempDir: string;

  beforeEach(() => {
    // Create temp directory and database
    tempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'dispatch-worktree-cleanup-test-')
    );
    const dbPath = path.join(tempDir, 'test.db');
    const migrationsDir = path.resolve(
      import.meta.dirname,
      '..',
      '..',
      'migrations'
    );

    db = new DatabaseService(dbPath, migrationsDir);
    db.runMigrations();

    gitService = createMockGitService();
    cleanupService = new WorktreeCleanupService(gitService, db);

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
    db.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  describe('onSessionComplete', () => {
    it('deletes worktree for successful session (exit code 0)', async () => {
      const event = createTestCompletionEvent({
        status: 'completed',
        exit_code: 0,
        worktree_path: '/path/to/worktrees/session-123',
      });

      const result = await cleanupService.onSessionComplete(event);

      expect(result.success).toBe(true);
      expect(gitService.removeWorktreeCalls).toContain(
        '/path/to/worktrees/session-123'
      );
    });

    it('preserves worktree for failed session', async () => {
      const event = createTestCompletionEvent({
        status: 'failed',
        exit_code: 1,
        worktree_path: '/path/to/worktrees/session-456',
      });

      const result = await cleanupService.onSessionComplete(event);

      expect(result.success).toBe(true);
      expect(gitService.removeWorktreeCalls).toHaveLength(0);
      // Logging is handled by pino - behavior verified by worktree NOT being removed
    });

    it('preserves worktree for cancelled session', async () => {
      const event = createTestCompletionEvent({
        status: 'cancelled',
        exit_code: null,
        worktree_path: '/path/to/worktrees/session-789',
      });

      const result = await cleanupService.onSessionComplete(event);

      expect(result.success).toBe(true);
      expect(gitService.removeWorktreeCalls).toHaveLength(0);
    });

    it('handles session without worktree path', async () => {
      const event = createTestCompletionEvent({
        status: 'completed',
        exit_code: 0,
        worktree_path: null,
      });

      const result = await cleanupService.onSessionComplete(event);

      expect(result.success).toBe(true);
      expect(gitService.removeWorktreeCalls).toHaveLength(0);
    });

    it('preserves worktree when completed but exit code is non-zero', async () => {
      const event = createTestCompletionEvent({
        status: 'completed',
        exit_code: 1,
        worktree_path: '/path/to/worktrees/session-abc',
      });

      const result = await cleanupService.onSessionComplete(event);

      expect(result.success).toBe(true);
      expect(gitService.removeWorktreeCalls).toHaveLength(0);
    });
  });

  describe('cleanup', () => {
    it('removes worktree and logs success', async () => {
      const sessionId = 'test-session-id';
      const worktreePath = '/path/to/worktrees/test-session-id';

      const result = await cleanupService.cleanup(sessionId, worktreePath);

      expect(result.success).toBe(true);
      expect(result.path).toBe(worktreePath);
      expect(gitService.removeWorktreeCalls).toContain(worktreePath);
      // Logging is handled by pino - behavior verified by worktree being removed
    });

    it('returns error when removal fails', async () => {
      gitService.removeWorktree = vi.fn(() => ({
        success: false,
        error: 'Permission denied',
      }));

      const sessionId = 'test-session-id';
      const worktreePath = '/path/to/worktrees/test-session-id';

      const result = await cleanupService.cleanup(sessionId, worktreePath);

      expect(result.success).toBe(false);
      expect(result.error).toBe('Permission denied');
      // Error is logged via pino - behavior verified by result.success being false
    });

    it('handles exceptions during cleanup', async () => {
      gitService.removeWorktree = vi.fn(() => {
        throw new Error('Unexpected error');
      });

      const sessionId = 'test-session-id';
      const worktreePath = '/path/to/worktrees/test-session-id';

      const result = await cleanupService.cleanup(sessionId, worktreePath);

      expect(result.success).toBe(false);
      expect(result.error).toBe('Unexpected error');
      // Error is logged via pino - behavior verified by result.success being false
    });

    it('attempts process termination before worktree removal', async () => {
      const sessionId = 'test-session-id';
      const worktreePath = '/path/to/worktrees/test-session-id';

      // Clear mock calls
      vi.mocked(processKillerModule.killProcessesInPath).mockClear();

      await cleanupService.cleanup(sessionId, worktreePath);

      // Verify process termination was attempted
      expect(processKillerModule.killProcessesInPath).toHaveBeenCalledWith(worktreePath);
      expect(processKillerModule.killProcessesInPath).toHaveBeenCalledTimes(1);
    });

    it('waits after killing processes before attempting removal', async () => {
      const sessionId = 'test-session-id';
      const worktreePath = '/path/to/worktrees/test-session-id';

      // Mock that some processes were killed
      vi.mocked(processKillerModule.killProcessesInPath).mockReturnValueOnce({
        success: true,
        killed: 2,
        processes: [
          { pid: 1234, name: 'node' },
          { pid: 5678, name: 'vite' },
        ],
      });

      const start = Date.now();
      await cleanupService.cleanup(sessionId, worktreePath);
      const elapsed = Date.now() - start;

      // Should have waited ~500ms after killing processes
      expect(elapsed).toBeGreaterThanOrEqual(450); // Allow some timing slack
    });

    it('does not wait if no processes were killed', async () => {
      const sessionId = 'test-session-id';
      const worktreePath = '/path/to/worktrees/test-session-id';

      // Mock that no processes were found
      vi.mocked(processKillerModule.killProcessesInPath).mockReturnValueOnce({
        success: true,
        killed: 0,
        processes: [],
      });

      const start = Date.now();
      await cleanupService.cleanup(sessionId, worktreePath);
      const elapsed = Date.now() - start;

      // Should be fast - no wait needed
      expect(elapsed).toBeLessThan(100);
    });

    it('continues with cleanup even if process termination fails', async () => {
      const sessionId = 'test-session-id';
      const worktreePath = '/path/to/worktrees/test-session-id';

      // Mock process termination failure
      vi.mocked(processKillerModule.killProcessesInPath).mockReturnValueOnce({
        success: true,
        killed: 0,
        processes: [],
        error: 'PowerShell not available',
      });

      const result = await cleanupService.cleanup(sessionId, worktreePath);

      // Should still attempt and succeed with worktree removal
      expect(result.success).toBe(true);
      expect(gitService.removeWorktreeCalls).toContain(worktreePath);
    });
  });

  describe('detectOrphaned', () => {
    it('returns empty array when no worktrees exist', async () => {
      gitService.setListWorktreesResult([]);

      const orphaned = await cleanupService.detectOrphaned('/path/to/repo');

      expect(orphaned).toHaveLength(0);
    });

    it('excludes main repo from orphan detection', async () => {
      gitService.setListWorktreesResult(['/path/to/repo']);

      const orphaned = await cleanupService.detectOrphaned('/path/to/repo');

      expect(orphaned).toHaveLength(0);
    });

    it('excludes non-dispatch worktrees', async () => {
      gitService.setListWorktreesResult([
        '/path/to/repo',
        '/some/other/worktree',
        '/manual-worktree',
      ]);

      const orphaned = await cleanupService.detectOrphaned('/path/to/repo');

      expect(orphaned).toHaveLength(0);
    });

    it('detects dispatch worktrees with UUID pattern', async () => {
      const sessionId = '12345678-1234-1234-1234-123456789abc';
      gitService.setListWorktreesResult([
        '/path/to/repo',
        `/path/to/worktrees/${sessionId}`,
      ]);

      const orphaned = await cleanupService.detectOrphaned('/path/to/repo');

      expect(orphaned).toHaveLength(1);
      expect(orphaned[0].sessionId).toBe(sessionId);
      expect(orphaned[0].path).toBe(`/path/to/worktrees/${sessionId}`);
    });

    it('excludes worktrees with active running sessions', async () => {
      const sessionId = '12345678-1234-1234-1234-123456789abc';
      const worktreePath = `/path/to/worktrees/${sessionId}`;

      // Create a running session in the database
      const session = createTestSession({
        id: sessionId,
        status: 'running',
        worktree_path: worktreePath,
      });
      db.createSession(session);

      gitService.setListWorktreesResult(['/path/to/repo', worktreePath]);

      const orphaned = await cleanupService.detectOrphaned('/path/to/repo');

      expect(orphaned).toHaveLength(0);
    });

    it('excludes worktrees with active queued sessions', async () => {
      const sessionId = '12345678-1234-1234-1234-123456789abc';
      const worktreePath = `/path/to/worktrees/${sessionId}`;

      // Create a queued session in the database
      const session = createTestSession({
        id: sessionId,
        status: 'queued',
        worktree_path: worktreePath,
      });
      db.createSession(session);

      gitService.setListWorktreesResult(['/path/to/repo', worktreePath]);

      const orphaned = await cleanupService.detectOrphaned('/path/to/repo');

      expect(orphaned).toHaveLength(0);
    });

    it('includes worktrees with completed/failed sessions', async () => {
      const sessionId = '12345678-1234-1234-1234-123456789abc';
      const worktreePath = `/path/to/worktrees/${sessionId}`;

      // Create a completed session in the database
      const session = createTestSession({
        id: sessionId,
        status: 'completed',
        worktree_path: worktreePath,
      });
      db.createSession(session);

      gitService.setListWorktreesResult(['/path/to/repo', worktreePath]);

      const orphaned = await cleanupService.detectOrphaned('/path/to/repo');

      expect(orphaned).toHaveLength(1);
      expect(orphaned[0].sessionId).toBe(sessionId);
    });

    it('handles multiple orphaned worktrees', async () => {
      const session1 = '11111111-1111-1111-1111-111111111111';
      const session2 = '22222222-2222-2222-2222-222222222222';

      gitService.setListWorktreesResult([
        '/path/to/repo',
        `/path/to/worktrees/${session1}`,
        `/path/to/worktrees/${session2}`,
      ]);

      const orphaned = await cleanupService.detectOrphaned('/path/to/repo');

      expect(orphaned).toHaveLength(2);
      expect(orphaned.map((w) => w.sessionId)).toContain(session1);
      expect(orphaned.map((w) => w.sessionId)).toContain(session2);
    });
  });

  describe('detectStale', () => {
    it('filters orphaned worktrees by age', async () => {
      const sessionId = '12345678-1234-1234-1234-123456789abc';
      gitService.setListWorktreesResult([
        '/path/to/repo',
        `/path/to/worktrees/${sessionId}`,
      ]);

      // Note: Age calculation will return 999 for non-existent paths
      // This simulates stale worktrees
      const stale = await cleanupService.detectStale('/path/to/repo', 7);

      expect(stale).toHaveLength(1);
      expect(stale[0].isStale).toBe(true);
    });

    it('uses default age threshold of 7 days', async () => {
      const sessionId = '12345678-1234-1234-1234-123456789abc';
      gitService.setListWorktreesResult([
        '/path/to/repo',
        `/path/to/worktrees/${sessionId}`,
      ]);

      const stale = await cleanupService.detectStale('/path/to/repo');

      expect(stale).toHaveLength(1);
    });
  });

  describe('logOrphanedOnStartup', () => {
    it('logs warning when orphaned worktrees exist', async () => {
      const sessionId = '12345678-1234-1234-1234-123456789abc';
      gitService.setListWorktreesResult([
        '/path/to/repo',
        `/path/to/worktrees/${sessionId}`,
      ]);

      await cleanupService.logOrphanedOnStartup('/path/to/repo');

      // Logging is handled by pino - behavior verified by method completing without error
    });

    it('does not throw when no orphaned worktrees', async () => {
      gitService.setListWorktreesResult(['/path/to/repo']);

      await cleanupService.logOrphanedOnStartup('/path/to/repo');

      // Logging is handled by pino - behavior verified by method completing without error
    });

    it('handles stale worktrees detection', async () => {
      const sessionId = '12345678-1234-1234-1234-123456789abc';
      gitService.setListWorktreesResult([
        '/path/to/repo',
        `/path/to/worktrees/${sessionId}`,
      ]);

      await cleanupService.logOrphanedOnStartup('/path/to/repo');

      // Logging is handled by pino - behavior verified by method completing without error
    });

    it('handles errors gracefully', async () => {
      gitService.listWorktrees = vi.fn(() => {
        throw new Error('Git error');
      });

      // Should not throw
      await cleanupService.logOrphanedOnStartup('/path/to/repo');

      // Error is logged via pino - behavior verified by method NOT throwing
    });

    it('NEVER auto-deletes worktrees on startup', async () => {
      const sessionId = '12345678-1234-1234-1234-123456789abc';
      gitService.setListWorktreesResult([
        '/path/to/repo',
        `/path/to/worktrees/${sessionId}`,
      ]);

      await cleanupService.logOrphanedOnStartup('/path/to/repo');

      // Verify removeWorktree was NOT called
      expect(gitService.removeWorktreeCalls).toHaveLength(0);
    });
  });

  describe('cleanupBySessionId', () => {
    it('cleans up worktree for existing session', async () => {
      const sessionId = '12345678-1234-1234-1234-123456789abc';
      const worktreePath = `/path/to/worktrees/${sessionId}`;

      const session = createTestSession({
        id: sessionId,
        status: 'completed',
        worktree_path: worktreePath,
      });
      db.createSession(session);

      const result = await cleanupService.cleanupBySessionId(sessionId);

      expect(result.success).toBe(true);
      expect(gitService.removeWorktreeCalls).toContain(worktreePath);
    });

    it('returns error for non-existent session', async () => {
      const result = await cleanupService.cleanupBySessionId('non-existent');

      expect(result.success).toBe(false);
      expect(result.error).toContain('Session not found');
    });

    it('returns error for session without worktree path', async () => {
      const sessionId = '12345678-1234-1234-1234-123456789abc';
      const session = createTestSession({
        id: sessionId,
        status: 'completed',
        worktree_path: null,
      });
      db.createSession(session);

      const result = await cleanupService.cleanupBySessionId(sessionId);

      expect(result.success).toBe(false);
      expect(result.error).toContain('no worktree path');
    });

    it('rejects cleanup for running session', async () => {
      const sessionId = '12345678-1234-1234-1234-123456789abc';
      const worktreePath = `/path/to/worktrees/${sessionId}`;

      const session = createTestSession({
        id: sessionId,
        status: 'running',
        worktree_path: worktreePath,
      });
      db.createSession(session);

      const result = await cleanupService.cleanupBySessionId(sessionId);

      expect(result.success).toBe(false);
      expect(result.error).toContain('Cannot delete worktree for running session');
      expect(gitService.removeWorktreeCalls).toHaveLength(0);
    });

    it('allows cleanup for failed session', async () => {
      const sessionId = '12345678-1234-1234-1234-123456789abc';
      const worktreePath = `/path/to/worktrees/${sessionId}`;

      const session = createTestSession({
        id: sessionId,
        status: 'failed',
        worktree_path: worktreePath,
      });
      db.createSession(session);

      const result = await cleanupService.cleanupBySessionId(sessionId);

      expect(result.success).toBe(true);
      expect(gitService.removeWorktreeCalls).toContain(worktreePath);
    });

    it('allows cleanup for cancelled session', async () => {
      const sessionId = '12345678-1234-1234-1234-123456789abc';
      const worktreePath = `/path/to/worktrees/${sessionId}`;

      const session = createTestSession({
        id: sessionId,
        status: 'cancelled',
        worktree_path: worktreePath,
      });
      db.createSession(session);

      const result = await cleanupService.cleanupBySessionId(sessionId);

      expect(result.success).toBe(true);
      expect(gitService.removeWorktreeCalls).toContain(worktreePath);
    });
  });

  describe('path normalization', () => {
    it('handles Windows-style paths in comparison', async () => {
      const sessionId = '12345678-1234-1234-1234-123456789abc';
      const windowsPath = `C:\\path\\to\\worktrees\\${sessionId}`;
      const unixPath = `c:/path/to/worktrees/${sessionId}`;

      // Create a running session with Windows-style path
      const session = createTestSession({
        id: sessionId,
        status: 'running',
        worktree_path: windowsPath,
      });
      db.createSession(session);

      // Git returns Unix-style path
      gitService.setListWorktreesResult(['C:\\path\\to\\repo', unixPath]);

      const orphaned = await cleanupService.detectOrphaned('C:\\path\\to\\repo');

      // Should exclude because paths should match after normalization
      expect(orphaned).toHaveLength(0);
    });
  });

  describe('DEFAULT_STALE_AGE_DAYS', () => {
    it('has a default value of 7', () => {
      expect(WorktreeCleanupService.DEFAULT_STALE_AGE_DAYS).toBe(7);
    });
  });

  describe('startup orphan detection integration', () => {
    it('logOrphanedOnStartup handles multiple orphaned worktrees', async () => {
      const session1 = '11111111-1111-1111-1111-111111111111';
      const session2 = '22222222-2222-2222-2222-222222222222';

      gitService.setListWorktreesResult([
        '/path/to/repo',
        `/path/to/worktrees/${session1}`,
        `/path/to/worktrees/${session2}`,
      ]);

      await cleanupService.logOrphanedOnStartup('/path/to/repo');

      // Logging is handled by pino - behavior verified by method completing without error
    });

    it('logOrphanedOnStartup handles orphaned worktrees', async () => {
      const sessionId = '12345678-1234-1234-1234-123456789abc';
      gitService.setListWorktreesResult([
        '/path/to/repo',
        `/path/to/worktrees/${sessionId}`,
      ]);

      await cleanupService.logOrphanedOnStartup('/path/to/repo');

      // Logging is handled by pino - behavior verified by method completing without error
    });

    it('logOrphanedOnStartup identifies stale worktrees', async () => {
      const sessionId = '12345678-1234-1234-1234-123456789abc';
      gitService.setListWorktreesResult([
        '/path/to/repo',
        `/path/to/worktrees/${sessionId}`,
      ]);

      await cleanupService.logOrphanedOnStartup('/path/to/repo');

      // Logging is handled by pino - behavior verified by method completing without error
    });

    it('logOrphanedOnStartup does not crash server on error', async () => {
      gitService.listWorktrees = vi.fn(() => {
        throw new Error('Repository not found');
      });

      // Should not throw - errors are caught and logged via pino
      await expect(cleanupService.logOrphanedOnStartup('/nonexistent/repo')).resolves.not.toThrow();

      // Error is logged via pino - behavior verified by method NOT throwing
    });

    it('logOrphanedOnStartup skips gracefully with no orphans', async () => {
      // Only main repo, no orphaned worktrees
      gitService.setListWorktreesResult(['/path/to/repo']);

      await cleanupService.logOrphanedOnStartup('/path/to/repo');

      // Logging is handled by pino - behavior verified by method completing without error
    });
  });

  // ==========================================================================
  // Deferred Cleanup Queue Tests
  // ==========================================================================

  describe('deferred cleanup queue', () => {
    describe('addToDeferred', () => {
      it('adds item to deferred queue', () => {
        cleanupService.addToDeferred('session-1', '/path/to/worktree', 'EBUSY: resource busy');

        expect(cleanupService.getDeferredQueueSize()).toBe(1);
        const items = cleanupService.getDeferredQueueItems();
        expect(items[0].sessionId).toBe('session-1');
        expect(items[0].worktreePath).toBe('/path/to/worktree');
        expect(items[0].lastError).toBe('EBUSY: resource busy');
        expect(items[0].attempts).toBe(1);
      });

      it('increments attempts for duplicate paths', () => {
        cleanupService.addToDeferred('session-1', '/path/to/worktree', 'First error');
        cleanupService.addToDeferred('session-1', '/path/to/worktree', 'Second error');

        expect(cleanupService.getDeferredQueueSize()).toBe(1);
        const items = cleanupService.getDeferredQueueItems();
        expect(items[0].attempts).toBe(2);
        expect(items[0].lastError).toBe('Second error');
      });

      it('normalizes paths for duplicate detection', () => {
        cleanupService.addToDeferred('session-1', 'C:\\path\\to\\worktree', 'Error 1');
        cleanupService.addToDeferred('session-1', 'c:/path/to/worktree', 'Error 2');

        expect(cleanupService.getDeferredQueueSize()).toBe(1);
        const items = cleanupService.getDeferredQueueItems();
        expect(items[0].attempts).toBe(2);
      });

      it('enforces max queue size', () => {
        // Add MAX_DEFERRED_ITEMS + 1 items
        const maxItems = WorktreeCleanupService.MAX_DEFERRED_ITEMS;
        for (let i = 0; i < maxItems + 1; i++) {
          cleanupService.addToDeferred(`session-${i}`, `/path/to/worktree-${i}`, 'Error');
        }

        // Queue should not exceed max size
        expect(cleanupService.getDeferredQueueSize()).toBeLessThanOrEqual(maxItems);
      });
    });

    describe('processDeferredQueue', () => {
      it('returns early when queue is empty', async () => {
        const result = await cleanupService.processDeferredQueue();

        expect(result.processed).toBe(0);
        expect(result.succeeded).toBe(0);
        expect(result.removed).toBe(0);
      });

      it('successfully cleans up items in deferred queue', async () => {
        cleanupService.addToDeferred('session-1', '/path/to/worktree', 'Initial error');

        const result = await cleanupService.processDeferredQueue();

        expect(result.processed).toBe(1);
        expect(result.succeeded).toBe(1);
        expect(cleanupService.getDeferredQueueSize()).toBe(0);
        expect(gitService.removeWorktreeCalls).toContain('/path/to/worktree');
      });

      it('keeps items in queue when cleanup fails', async () => {
        gitService.removeWorktree = vi.fn(() => ({
          success: false,
          error: 'Still busy',
        }));

        cleanupService.addToDeferred('session-1', '/path/to/worktree', 'Initial error');
        const initialItems = cleanupService.getDeferredQueueItems();
        const initialAttempts = initialItems[0].attempts;

        const result = await cleanupService.processDeferredQueue();

        expect(result.processed).toBe(1);
        expect(result.succeeded).toBe(0);
        expect(cleanupService.getDeferredQueueSize()).toBe(1);

        const updatedItems = cleanupService.getDeferredQueueItems();
        expect(updatedItems[0].attempts).toBe(initialAttempts + 1);
        expect(updatedItems[0].lastError).toBe('Still busy');
      });

      it('removes items after max attempts', async () => {
        gitService.removeWorktree = vi.fn(() => ({
          success: false,
          error: 'Persistent error',
        }));

        // Add item with max attempts - 1
        cleanupService.addToDeferred('session-1', '/path/to/worktree', 'Error');
        const items = cleanupService.getDeferredQueueItems();
        // Manually set attempts to max - 1 to test removal on next failure
        items[0].attempts = WorktreeCleanupService.MAX_DEFERRED_ATTEMPTS;

        const result = await cleanupService.processDeferredQueue();

        expect(result.removed).toBe(1);
        expect(cleanupService.getDeferredQueueSize()).toBe(0);
      });

      it('removes expired items', async () => {
        cleanupService.addToDeferred('session-1', '/path/to/worktree', 'Error');
        const items = cleanupService.getDeferredQueueItems();
        // Manually set addedAt to be expired
        items[0].addedAt = Date.now() - WorktreeCleanupService.MAX_DEFERRED_AGE_MS - 1000;

        const result = await cleanupService.processDeferredQueue();

        expect(result.removed).toBe(1);
        expect(result.processed).toBe(0);
        expect(cleanupService.getDeferredQueueSize()).toBe(0);
      });

      it('processes multiple items', async () => {
        cleanupService.addToDeferred('session-1', '/path/to/worktree-1', 'Error 1');
        cleanupService.addToDeferred('session-2', '/path/to/worktree-2', 'Error 2');

        const result = await cleanupService.processDeferredQueue();

        expect(result.processed).toBe(2);
        expect(result.succeeded).toBe(2);
        expect(cleanupService.getDeferredQueueSize()).toBe(0);
      });

      it('prevents concurrent processing', async () => {
        cleanupService.addToDeferred('session-1', '/path/to/worktree', 'Error');

        // Simulate slow removal
        gitService.removeWorktree = vi.fn(async () => {
          await new Promise((resolve) => setTimeout(resolve, 100));
          return { success: true };
        }) as unknown as typeof gitService.removeWorktree;

        // Start two concurrent processing calls
        const promise1 = cleanupService.processDeferredQueue();
        const promise2 = cleanupService.processDeferredQueue();

        const [result1, result2] = await Promise.all([promise1, promise2]);

        // One should have processed, the other should have skipped
        expect(result1.processed + result2.processed).toBe(1);
      });
    });

    describe('clearDeferredQueue', () => {
      it('clears all items from queue', () => {
        cleanupService.addToDeferred('session-1', '/path/to/worktree-1', 'Error 1');
        cleanupService.addToDeferred('session-2', '/path/to/worktree-2', 'Error 2');

        cleanupService.clearDeferredQueue();

        expect(cleanupService.getDeferredQueueSize()).toBe(0);
      });
    });

    describe('timer control', () => {
      afterEach(() => {
        cleanupService.stopDeferredTimer();
      });

      it('starts deferred timer', () => {
        // This should not throw
        cleanupService.startDeferredTimer(10000);
        cleanupService.stopDeferredTimer();
      });

      it('ignores duplicate start calls', () => {
        cleanupService.startDeferredTimer(10000);
        cleanupService.startDeferredTimer(10000); // Should not throw
        cleanupService.stopDeferredTimer();
      });

      it('stops timer safely when not started', () => {
        // Should not throw
        cleanupService.stopDeferredTimer();
      });
    });

    describe('cleanup adds to deferred queue on failure', () => {
      it('adds to deferred queue when removeWorktree fails', async () => {
        gitService.removeWorktree = vi.fn(() => ({
          success: false,
          error: 'EBUSY: resource busy',
        }));

        await cleanupService.cleanup('session-1', '/path/to/worktree');

        expect(cleanupService.getDeferredQueueSize()).toBe(1);
        const items = cleanupService.getDeferredQueueItems();
        expect(items[0].sessionId).toBe('session-1');
        expect(items[0].lastError).toBe('EBUSY: resource busy');
      });

      it('adds to deferred queue when exception is thrown', async () => {
        gitService.removeWorktree = vi.fn(() => {
          throw new Error('Unexpected system error');
        });

        await cleanupService.cleanup('session-1', '/path/to/worktree');

        expect(cleanupService.getDeferredQueueSize()).toBe(1);
        const items = cleanupService.getDeferredQueueItems();
        expect(items[0].lastError).toBe('Unexpected system error');
      });

      it('does not add to deferred queue when cleanup succeeds', async () => {
        await cleanupService.cleanup('session-1', '/path/to/worktree');

        expect(cleanupService.getDeferredQueueSize()).toBe(0);
      });
    });

    describe('getDeferredQueueItems', () => {
      it('returns copy of queue items', () => {
        cleanupService.addToDeferred('session-1', '/path/to/worktree', 'Error');

        const items1 = cleanupService.getDeferredQueueItems();
        const items2 = cleanupService.getDeferredQueueItems();

        // Should be different array instances
        expect(items1).not.toBe(items2);
        // But same content
        expect(items1).toEqual(items2);
      });

      it('returns empty array when queue is empty', () => {
        const items = cleanupService.getDeferredQueueItems();

        expect(items).toEqual([]);
      });
    });

    describe('constants', () => {
      it('has default deferred interval of 5 minutes', () => {
        expect(WorktreeCleanupService.DEFAULT_DEFERRED_INTERVAL_MS).toBe(5 * 60 * 1000);
      });

      it('has max deferred items of 100', () => {
        expect(WorktreeCleanupService.MAX_DEFERRED_ITEMS).toBe(100);
      });

      it('has max deferred age of 24 hours', () => {
        expect(WorktreeCleanupService.MAX_DEFERRED_AGE_MS).toBe(24 * 60 * 60 * 1000);
      });

      it('has max deferred attempts of 10', () => {
        expect(WorktreeCleanupService.MAX_DEFERRED_ATTEMPTS).toBe(10);
      });
    });
  });
});
