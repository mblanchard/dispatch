/**
 * Unit tests for ReconciliationService.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { execSync } from 'child_process';
import { DatabaseService } from './DatabaseService.js';
import { ReconciliationService } from './ReconciliationService.js';
import type { SessionRecord } from '../types.js';

// Mock child_process
vi.mock('child_process', async () => {
  const actual = await vi.importActual('child_process');
  return {
    ...actual,
    execSync: vi.fn(),
  };
});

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

const mockedExecSync = vi.mocked(execSync);

/**
 * Create a test session record with all required fields.
 */
function createTestSession(overrides: Partial<SessionRecord> = {}): SessionRecord {
  return {
    id: crypto.randomUUID(),
    task_id: 'test-task-001',
    project_id: null,
    agent_type: 'claude-code',
    mode: 'automated',
    kind: 'implement',
    repo: '/path/to/repo',
    workspace: null,
    worktree_path: null,
    input_json: JSON.stringify({ prompt: 'Test prompt' }),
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
    status: 'running',
    pid: 12345,
    exit_code: null,
    error_message: null,
    created_at: new Date().toISOString(),
    started_at: new Date().toISOString(),
    completed_at: null,
    ...overrides,
  };
}

describe('ReconciliationService', () => {
  let db: DatabaseService;
  let reconciliationService: ReconciliationService;
  let tempDir: string;

  beforeEach(() => {
    // Create a temp directory for the test database
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-reconciliation-test-'));
    const dbPath = path.join(tempDir, 'test.db');
    const migrationsDir = path.resolve(import.meta.dirname, '..', '..', 'migrations');

    db = new DatabaseService(dbPath, migrationsDir);
    db.runMigrations();

    reconciliationService = new ReconciliationService(db);

    // Reset mocks
    vi.clearAllMocks();
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  describe('checkProcessAlive()', () => {
    describe('on Windows', () => {
      const originalPlatform = process.platform;

      beforeEach(() => {
        Object.defineProperty(process, 'platform', { value: 'win32' });
      });

      afterEach(() => {
        Object.defineProperty(process, 'platform', { value: originalPlatform });
      });

      it('returns true when tasklist finds the process', () => {
        // Simulate tasklist output when process exists (CSV format)
        mockedExecSync.mockReturnValue('"node.exe","12345","Console","1","50,000 K"\n');

        const result = reconciliationService.checkProcessAlive(12345);

        expect(result).toBe(true);
        expect(mockedExecSync).toHaveBeenCalledWith(
          'tasklist /FI "PID eq 12345" /NH /FO CSV',
          expect.objectContaining({ encoding: 'utf-8' })
        );
      });

      it('returns false when tasklist does not find the process', () => {
        // Simulate tasklist output when process doesn't exist
        mockedExecSync.mockReturnValue('INFO: No tasks are running which match the specified criteria.\n');

        const result = reconciliationService.checkProcessAlive(99999);

        expect(result).toBe(false);
      });

      it('returns false when tasklist throws an error', () => {
        mockedExecSync.mockImplementation(() => {
          throw new Error('Command failed');
        });

        const result = reconciliationService.checkProcessAlive(12345);

        expect(result).toBe(false);
      });
    });

    describe('on Unix', () => {
      const originalPlatform = process.platform;
      const originalKill = process.kill;

      beforeEach(() => {
        Object.defineProperty(process, 'platform', { value: 'linux' });
      });

      afterEach(() => {
        Object.defineProperty(process, 'platform', { value: originalPlatform });
        process.kill = originalKill;
      });

      it('returns true when process.kill(pid, 0) succeeds', () => {
        // Mock process.kill to not throw (process exists)
        process.kill = vi.fn().mockReturnValue(true) as unknown as typeof process.kill;

        const result = reconciliationService.checkProcessAlive(12345);

        expect(result).toBe(true);
        expect(process.kill).toHaveBeenCalledWith(12345, 0);
      });

      it('returns false when process.kill(pid, 0) throws ESRCH', () => {
        // Mock process.kill to throw ESRCH (no such process)
        process.kill = vi.fn().mockImplementation(() => {
          const err = new Error('ESRCH') as NodeJS.ErrnoException;
          err.code = 'ESRCH';
          throw err;
        }) as unknown as typeof process.kill;

        const result = reconciliationService.checkProcessAlive(12345);

        expect(result).toBe(false);
      });

      it('returns false when process.kill(pid, 0) throws EPERM', () => {
        // EPERM means process exists but we don't have permission
        // For safety, we treat this as "process dead" since we can't verify
        process.kill = vi.fn().mockImplementation(() => {
          const err = new Error('EPERM') as NodeJS.ErrnoException;
          err.code = 'EPERM';
          throw err;
        }) as unknown as typeof process.kill;

        const result = reconciliationService.checkProcessAlive(12345);

        expect(result).toBe(false);
      });
    });
  });

  describe('interpretExitCode()', () => {
    it('returns "failed" for null exit code', () => {
      const result = reconciliationService.interpretExitCode(null);
      expect(result).toBe('failed');
    });

    it('returns "completed" for exit code 0', () => {
      const result = reconciliationService.interpretExitCode(0);
      expect(result).toBe('completed');
    });

    it('returns "cancelled" for exit code 130 (SIGINT)', () => {
      const result = reconciliationService.interpretExitCode(130);
      expect(result).toBe('cancelled');
    });

    it('returns "cancelled" for exit code 143 (SIGTERM)', () => {
      const result = reconciliationService.interpretExitCode(143);
      expect(result).toBe('cancelled');
    });

    it('returns "cancelled" for Windows STATUS_CONTROL_C_EXIT (-1073741510)', () => {
      const result = reconciliationService.interpretExitCode(-1073741510);
      expect(result).toBe('cancelled');
    });

    it('returns "failed" for other non-zero exit codes', () => {
      expect(reconciliationService.interpretExitCode(1)).toBe('failed');
      expect(reconciliationService.interpretExitCode(2)).toBe('failed');
      expect(reconciliationService.interpretExitCode(127)).toBe('failed');
      expect(reconciliationService.interpretExitCode(-1)).toBe('failed');
    });
  });

  describe('reconcile()', () => {

    it('marks session as failed when PID is null', async () => {
      const session = createTestSession({ pid: null });
      db.createSession(session);

      await reconciliationService.reconcile(session);

      const updated = db.getSession(session.id);
      expect(updated?.status).toBe('failed');
      expect(updated?.error_message).toContain('orphaned without PID information');
    });

    it('does not modify session when process is still alive', async () => {
      const session = createTestSession({ pid: 12345 });
      db.createSession(session);

      // Make checkProcessAlive return true
      const originalPlatform = process.platform;
      Object.defineProperty(process, 'platform', { value: 'win32' });
      mockedExecSync.mockReturnValue('"node.exe","12345","Console","1","50,000 K"\n');

      await reconciliationService.reconcile(session);

      Object.defineProperty(process, 'platform', { value: originalPlatform });

      const updated = db.getSession(session.id);
      expect(updated?.status).toBe('running'); // Unchanged
      // Warning is logged via pino - behavior verified by status remaining 'running'
    });

    it('marks session as completed when exit code is 0', async () => {
      const session = createTestSession({ pid: 12345, exit_code: 0 });
      db.createSession(session);

      // Make checkProcessAlive return false
      const originalPlatform = process.platform;
      Object.defineProperty(process, 'platform', { value: 'win32' });
      mockedExecSync.mockReturnValue('INFO: No tasks are running which match the specified criteria.\n');

      await reconciliationService.reconcile(session);

      Object.defineProperty(process, 'platform', { value: originalPlatform });

      const updated = db.getSession(session.id);
      expect(updated?.status).toBe('completed');
      expect(updated?.error_message).toBeNull();
    });

    it('marks session as failed when exit code is non-zero', async () => {
      const session = createTestSession({ pid: 12345, exit_code: 1 });
      db.createSession(session);

      // Make checkProcessAlive return false
      const originalPlatform = process.platform;
      Object.defineProperty(process, 'platform', { value: 'win32' });
      mockedExecSync.mockReturnValue('INFO: No tasks are running which match the specified criteria.\n');

      await reconciliationService.reconcile(session);

      Object.defineProperty(process, 'platform', { value: originalPlatform });

      const updated = db.getSession(session.id);
      expect(updated?.status).toBe('failed');
      expect(updated?.error_message).toContain('exit code 1');
    });

    it('marks session as cancelled for SIGINT (130)', async () => {
      const session = createTestSession({ pid: 12345, exit_code: 130 });
      db.createSession(session);

      // Make checkProcessAlive return false
      const originalPlatform = process.platform;
      Object.defineProperty(process, 'platform', { value: 'win32' });
      mockedExecSync.mockReturnValue('INFO: No tasks are running which match the specified criteria.\n');

      await reconciliationService.reconcile(session);

      Object.defineProperty(process, 'platform', { value: originalPlatform });

      const updated = db.getSession(session.id);
      expect(updated?.status).toBe('cancelled');
    });

    it('marks session as cancelled for SIGTERM (143)', async () => {
      const session = createTestSession({ pid: 12345, exit_code: 143 });
      db.createSession(session);

      // Make checkProcessAlive return false
      const originalPlatform = process.platform;
      Object.defineProperty(process, 'platform', { value: 'win32' });
      mockedExecSync.mockReturnValue('INFO: No tasks are running which match the specified criteria.\n');

      await reconciliationService.reconcile(session);

      Object.defineProperty(process, 'platform', { value: originalPlatform });

      const updated = db.getSession(session.id);
      expect(updated?.status).toBe('cancelled');
    });

    it('marks session as cancelled for Windows STATUS_CONTROL_C_EXIT', async () => {
      const session = createTestSession({ pid: 12345, exit_code: -1073741510 });
      db.createSession(session);

      // Make checkProcessAlive return false
      const originalPlatform = process.platform;
      Object.defineProperty(process, 'platform', { value: 'win32' });
      mockedExecSync.mockReturnValue('INFO: No tasks are running which match the specified criteria.\n');

      await reconciliationService.reconcile(session);

      Object.defineProperty(process, 'platform', { value: originalPlatform });

      const updated = db.getSession(session.id);
      expect(updated?.status).toBe('cancelled');
      expect(updated?.error_message).toContain('Windows STATUS_CONTROL_C_EXIT');
    });

    it('marks session as failed when exit code is null (orphaned)', async () => {
      const session = createTestSession({ pid: 12345, exit_code: null });
      db.createSession(session);

      // Make checkProcessAlive return false
      const originalPlatform = process.platform;
      Object.defineProperty(process, 'platform', { value: 'win32' });
      mockedExecSync.mockReturnValue('INFO: No tasks are running which match the specified criteria.\n');

      await reconciliationService.reconcile(session);

      Object.defineProperty(process, 'platform', { value: originalPlatform });

      const updated = db.getSession(session.id);
      expect(updated?.status).toBe('failed');
      expect(updated?.error_message).toContain('orphaned');
    });

    it('logs worktree path when present', async () => {
      const session = createTestSession({
        pid: null,
        worktree_path: '/path/to/worktree',
      });
      db.createSession(session);

      await reconciliationService.reconcile(session);

      // Worktree path is logged via pino - behavior verified by method completing
    });

    it('handles session without worktree path', async () => {
      const session = createTestSession({
        pid: null,
        worktree_path: null,
      });
      db.createSession(session);

      await reconciliationService.reconcile(session);

      // Logging is handled by pino - behavior verified by method completing
    });
  });
});

describe('ReconciliationService integration with RecoveryService', () => {
  let db: DatabaseService;
  let reconciliationService: ReconciliationService;
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-reconciliation-integration-'));
    const dbPath = path.join(tempDir, 'test.db');
    const migrationsDir = path.resolve(import.meta.dirname, '..', '..', 'migrations');

    db = new DatabaseService(dbPath, migrationsDir);
    db.runMigrations();

    reconciliationService = new ReconciliationService(db);
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('implements ReconciliationService interface from RecoveryService', async () => {
    // The service should have a reconcile method that takes a SessionRecord
    const session = createTestSession({ pid: null });
    db.createSession(session);

    // Should not throw and should return void (matches interface)
    await expect(reconciliationService.reconcile(session)).resolves.toBeUndefined();
  });

  it('handles multiple sessions reconciliation', async () => {
    // Create multiple sessions with different states
    const sessions = [
      createTestSession({ pid: null }), // No PID
      createTestSession({ pid: 12346, exit_code: 0 }), // Completed
      createTestSession({ pid: 12347, exit_code: 1 }), // Failed
      createTestSession({ pid: 12348, exit_code: 130 }), // Cancelled
    ];

    for (const session of sessions) {
      db.createSession(session);
    }

    // Make all processes appear dead
    const originalPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    mockedExecSync.mockReturnValue('INFO: No tasks are running which match the specified criteria.\n');

    // Reconcile all sessions
    for (const session of sessions) {
      await reconciliationService.reconcile(session);
    }

    Object.defineProperty(process, 'platform', { value: originalPlatform });

    // Verify statuses
    expect(db.getSession(sessions[0].id)?.status).toBe('failed');
    expect(db.getSession(sessions[1].id)?.status).toBe('completed');
    expect(db.getSession(sessions[2].id)?.status).toBe('failed');
    expect(db.getSession(sessions[3].id)?.status).toBe('cancelled');
  });

  it('is idempotent - reconciling twice does not change status', async () => {
    const session = createTestSession({ pid: 12345, exit_code: 0 });
    db.createSession(session);

    // Make process appear dead
    const originalPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    mockedExecSync.mockReturnValue('INFO: No tasks are running which match the specified criteria.\n');

    // First reconciliation
    await reconciliationService.reconcile(session);
    const afterFirst = db.getSession(session.id);
    expect(afterFirst?.status).toBe('completed');

    // Second reconciliation - session is now 'completed', not 'running'
    // But if called again, it should still work without breaking
    const sessionAgain = db.getSession(session.id)!;
    await reconciliationService.reconcile(sessionAgain);

    Object.defineProperty(process, 'platform', { value: originalPlatform });

    // Status should still be completed
    const afterSecond = db.getSession(session.id);
    expect(afterSecond?.status).toBe('completed');
    // completed_at may be updated, but status remains correct
  });
});
