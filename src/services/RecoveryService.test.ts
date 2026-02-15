/**
 * Unit tests for RecoveryService.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { DatabaseService } from './DatabaseService.js';
import { SessionManager } from '../SessionManager.js';
import { WorkQueueService } from './WorkQueueService.js';
import {
  RecoveryService,
  NoOpReconciliationService,
  type ReconciliationService,
} from './RecoveryService.js';
import type { SessionRecord } from '../types.js';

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
    status: 'queued',
    pid: null,
    exit_code: null,
    error_message: null,
    created_at: new Date().toISOString(),
    started_at: null,
    completed_at: null,
    ...overrides,
  };
}

/**
 * Mock reconciliation service that tracks calls.
 */
class MockReconciliationService implements ReconciliationService {
  public calls: SessionRecord[] = [];
  public shouldThrow = false;
  public throwMessage = 'Mock reconciliation error';

  async reconcile(session: SessionRecord): Promise<void> {
    if (this.shouldThrow) {
      throw new Error(this.throwMessage);
    }
    this.calls.push(session);
  }

  reset(): void {
    this.calls = [];
    this.shouldThrow = false;
    this.throwMessage = 'Mock reconciliation error';
  }
}

describe('RecoveryService', () => {
  let db: DatabaseService;
  let sessionManager: SessionManager;
  let mockQueue: WorkQueueService;
  let mockReconciliation: MockReconciliationService;
  let recoveryService: RecoveryService;
  let tempDir: string;

  beforeEach(() => {
    // Create a temp directory for the test database
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-recovery-test-'));
    const dbPath = path.join(tempDir, 'test.db');
    const migrationsDir = path.resolve(import.meta.dirname, '..', '..', 'migrations');

    db = new DatabaseService(dbPath, migrationsDir);
    db.runMigrations();

    // Create a minimal SessionManager (no git service for tests)
    sessionManager = new SessionManager(db, null);

    // Create mock WorkQueueService (we don't actually need its functionality for recovery)
    mockQueue = {
      processQueue: vi.fn(),
    } as unknown as WorkQueueService;

    // Create mock reconciliation service
    mockReconciliation = new MockReconciliationService();

    // Create recovery service
    recoveryService = new RecoveryService(db, sessionManager, mockReconciliation, mockQueue);
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
    mockReconciliation.reset();
  });

  describe('recover()', () => {
    it('returns empty result when no recovery needed', async () => {
      const result = await recoveryService.recover();

      expect(result.sessionsRecovered).toBe(0);
      expect(result.queueItemsRestored).toBe(0);
      expect(result.reconciledSessionIds).toEqual([]);
    });

    it('detects running sessions and passes to reconciliation', async () => {
      // Create a session that was "running" when we crashed
      const runningSession = createTestSession({
        status: 'running',
        pid: 12345,
        started_at: new Date().toISOString(),
      });
      db.createSession(runningSession);

      const result = await recoveryService.recover();

      expect(result.sessionsRecovered).toBe(1);
      expect(result.reconciledSessionIds).toContain(runningSession.id);
      expect(mockReconciliation.calls).toHaveLength(1);
      expect(mockReconciliation.calls[0].id).toBe(runningSession.id);
    });

    it('detects multiple running sessions', async () => {
      const running1 = createTestSession({
        status: 'running',
        pid: 12345,
      });
      const running2 = createTestSession({
        status: 'running',
        pid: 12346,
      });
      const running3 = createTestSession({
        status: 'running',
        pid: 12347,
      });

      db.createSession(running1);
      db.createSession(running2);
      db.createSession(running3);

      const result = await recoveryService.recover();

      expect(result.sessionsRecovered).toBe(3);
      expect(result.reconciledSessionIds).toHaveLength(3);
      expect(mockReconciliation.calls).toHaveLength(3);
    });

    it('ignores sessions in other states', async () => {
      const queued = createTestSession({ status: 'queued' });
      const completed = createTestSession({ status: 'completed' });
      const failed = createTestSession({ status: 'failed' });
      const cancelled = createTestSession({ status: 'cancelled' });
      const running = createTestSession({ status: 'running' });

      db.createSession(queued);
      db.createSession(completed);
      db.createSession(failed);
      db.createSession(cancelled);
      db.createSession(running);

      const result = await recoveryService.recover();

      // Only the running session should be recovered
      expect(result.sessionsRecovered).toBe(1);
      expect(mockReconciliation.calls).toHaveLength(1);
      expect(mockReconciliation.calls[0].id).toBe(running.id);
    });

    it('counts queued items in work_queue table', async () => {
      // Create sessions and enqueue them
      const queued1 = createTestSession({ status: 'queued' });
      const queued2 = createTestSession({ status: 'queued' });
      const queued3 = createTestSession({ status: 'queued' });

      db.createSession(queued1);
      db.createSession(queued2);
      db.createSession(queued3);

      db.enqueue(queued1.id);
      db.enqueue(queued2.id);
      db.enqueue(queued3.id);

      const result = await recoveryService.recover();

      expect(result.sessionsRecovered).toBe(0); // No running sessions
      expect(result.queueItemsRestored).toBe(3); // But 3 items in queue
    });

    it('handles both running sessions and queued items', async () => {
      // Running session
      const running = createTestSession({ status: 'running', pid: 12345 });
      db.createSession(running);

      // Queued items
      const queued1 = createTestSession({ status: 'queued' });
      const queued2 = createTestSession({ status: 'queued' });
      db.createSession(queued1);
      db.createSession(queued2);
      db.enqueue(queued1.id);
      db.enqueue(queued2.id);

      const result = await recoveryService.recover();

      expect(result.sessionsRecovered).toBe(1);
      expect(result.queueItemsRestored).toBe(2);
      expect(result.reconciledSessionIds).toContain(running.id);
    });

    it('is idempotent - running twice has no additional effect', async () => {
      // After first recovery with NoOp reconciliation, the session will be marked failed
      // Second recovery should find no running sessions

      const running = createTestSession({ status: 'running', pid: 12345 });
      db.createSession(running);

      // Use NoOp reconciliation to mark as failed
      const noOpReconciliation = new NoOpReconciliationService(db);
      const noOpRecovery = new RecoveryService(db, sessionManager, noOpReconciliation, mockQueue);

      // First recovery
      const result1 = await noOpRecovery.recover();
      expect(result1.sessionsRecovered).toBe(1);

      // Second recovery - session is now failed, not running
      const result2 = await noOpRecovery.recover();
      expect(result2.sessionsRecovered).toBe(0);
    });

    it('continues processing other sessions when one reconciliation fails', async () => {
      const running1 = createTestSession({ status: 'running', pid: 12345 });
      const running2 = createTestSession({ status: 'running', pid: 12346 });
      const running3 = createTestSession({ status: 'running', pid: 12347 });

      db.createSession(running1);
      db.createSession(running2);
      db.createSession(running3);

      // Make reconciliation fail for all sessions
      mockReconciliation.shouldThrow = true;

      const result = await recoveryService.recover();

      // All sessions should be counted as recovered (attempted)
      expect(result.sessionsRecovered).toBe(3);
      // All should be in reconciledSessionIds (even though they failed, they were processed)
      expect(result.reconciledSessionIds).toHaveLength(3);
    });

    it('marks session as failed when reconciliation throws', async () => {
      const running = createTestSession({ status: 'running', pid: 12345 });
      db.createSession(running);

      mockReconciliation.shouldThrow = true;
      mockReconciliation.throwMessage = 'Process not found';

      await recoveryService.recover();

      // Session should be marked as failed
      const session = db.getSession(running.id);
      expect(session?.status).toBe('failed');
      expect(session?.error_message).toContain('Reconciliation failed');
      expect(session?.error_message).toContain('Process not found');
    });
  });

  describe('NoOpReconciliationService', () => {
    it('marks session as failed with descriptive message', async () => {
      const noOp = new NoOpReconciliationService(db);
      const running = createTestSession({ status: 'running', pid: 12345 });
      db.createSession(running);

      await noOp.reconcile(running);

      const session = db.getSession(running.id);
      expect(session?.status).toBe('failed');
      expect(session?.error_message).toContain('Session was running when Dispatch crashed');
      expect(session?.error_message).toContain('no reconciliation available');
    });
  });
});

describe('RecoveryService queued session restoration', () => {
  let db: DatabaseService;
  let sessionManager: SessionManager;
  let mockQueue: WorkQueueService;
  let mockReconciliation: MockReconciliationService;
  let recoveryService: RecoveryService;
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-recovery-queue-'));
    const dbPath = path.join(tempDir, 'test.db');
    const migrationsDir = path.resolve(import.meta.dirname, '..', '..', 'migrations');

    db = new DatabaseService(dbPath, migrationsDir);
    db.runMigrations();
    sessionManager = new SessionManager(db, null);
    mockQueue = { processQueue: vi.fn() } as unknown as WorkQueueService;
    mockReconciliation = new MockReconciliationService();
    recoveryService = new RecoveryService(db, sessionManager, mockReconciliation, mockQueue);
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
    mockReconciliation.reset();
  });

  it('restores queued sessions to in-memory state after recovery', async () => {
    // Create queued sessions directly in DB (simulating state after crash)
    const queued1 = createTestSession({ status: 'queued', task_id: 'task-001' });
    const queued2 = createTestSession({ status: 'queued', task_id: 'task-002' });

    db.createSession(queued1);
    db.createSession(queued2);
    db.enqueue(queued1.id);
    db.enqueue(queued2.id);

    // Before recovery, sessions are NOT in memory
    expect(sessionManager.getSession(queued1.id)).toBeUndefined();
    expect(sessionManager.getSession(queued2.id)).toBeUndefined();

    // Run recovery
    const result = await recoveryService.recover();

    // After recovery, sessions ARE in memory
    expect(result.queueItemsRestored).toBe(2);
    expect(sessionManager.getSession(queued1.id)).toBeDefined();
    expect(sessionManager.getSession(queued2.id)).toBeDefined();
    expect(sessionManager.getSession(queued1.id)?.status).toBe('queued');
    expect(sessionManager.getSession(queued2.id)?.status).toBe('queued');
  });

  it('restores workContract fields correctly from database', async () => {
    // Create a session with all fields populated
    const queued = createTestSession({
      status: 'queued',
      task_id: 'restore-test-task',
      project_id: 'restore-test-project',
      agent_type: 'codex',
      mode: 'interactive',
      kind: 'debug',
      repo: '/custom/repo/path',
      workspace: '/custom/workspace',
      input_json: JSON.stringify({ prompt: 'Test restoration prompt', context: ['file1.ts'] }),
      constraints_json: JSON.stringify({ timeout_minutes: 120 }),
      acceptance_json: JSON.stringify({ requirements: ['Must pass tests'] }),
      callback_url: 'http://localhost:9999/callback',
    });

    db.createSession(queued);
    db.enqueue(queued.id);

    await recoveryService.recover();

    const restored = sessionManager.getSession(queued.id);
    expect(restored).toBeDefined();
    expect(restored?.workContract.task_id).toBe('restore-test-task');
    expect(restored?.workContract.project_id).toBe('restore-test-project');
    expect(restored?.workContract.agent_type).toBe('codex');
    expect(restored?.workContract.mode).toBe('interactive');
    expect(restored?.workContract.kind).toBe('debug');
    expect(restored?.workContract.repo).toBe('/custom/repo/path');
    expect(restored?.workContract.input.prompt).toBe('Test restoration prompt');
    expect(restored?.workContract.input.context).toEqual(['file1.ts']);
    expect(restored?.workContract.constraints?.timeout_minutes).toBe(120);
    expect(restored?.workContract.acceptance?.requirements).toEqual(['Must pass tests']);
    expect(restored?.workContract.callback_url).toBe('http://localhost:9999/callback');
  });

  it('only restores sessions that are actually in work_queue', async () => {
    // Create two queued sessions, but only enqueue one
    const queued1 = createTestSession({ status: 'queued', task_id: 'enqueued' });
    const queued2 = createTestSession({ status: 'queued', task_id: 'not-enqueued' });

    db.createSession(queued1);
    db.createSession(queued2);
    db.enqueue(queued1.id); // Only enqueue the first one

    await recoveryService.recover();

    // Only the enqueued session should be restored
    expect(sessionManager.getSession(queued1.id)).toBeDefined();
    expect(sessionManager.getSession(queued2.id)).toBeUndefined();
  });

  it('sessionManager.failSession() works for recovered queued sessions', async () => {
    // This tests the specific issue H3 describes - failSession throwing "session not found"
    const queued = createTestSession({ status: 'queued', task_id: 'will-fail' });

    db.createSession(queued);
    db.enqueue(queued.id);

    await recoveryService.recover();

    // failSession should NOT throw "session not found"
    expect(() => sessionManager.failSession(queued.id, 'Test failure')).not.toThrow();

    // Session should be marked as failed
    const session = db.getSession(queued.id);
    expect(session?.status).toBe('failed');
    expect(session?.error_message).toBe('Test failure');
  });

  it('restored sessions appear in getActiveSessions()', async () => {
    const queued1 = createTestSession({ status: 'queued' });
    const queued2 = createTestSession({ status: 'queued' });

    db.createSession(queued1);
    db.createSession(queued2);
    db.enqueue(queued1.id);
    db.enqueue(queued2.id);

    await recoveryService.recover();

    const activeSessions = sessionManager.getActiveSessions();
    expect(activeSessions).toHaveLength(2);
    expect(activeSessions.map(s => s.id)).toContain(queued1.id);
    expect(activeSessions.map(s => s.id)).toContain(queued2.id);
  });

  it('handles recovery when session is already in memory (skip duplicate)', async () => {
    const queued = createTestSession({ status: 'queued' });

    db.createSession(queued);
    db.enqueue(queued.id);

    // First recovery - should succeed
    const result1 = await recoveryService.recover();
    expect(result1.queueItemsRestored).toBe(1);

    // Second recovery - should skip (session already in memory)
    const result2 = await recoveryService.recover();
    expect(result2.queueItemsRestored).toBe(0);
  });
});

describe('RecoveryService edge cases', () => {
  let db: DatabaseService;
  let sessionManager: SessionManager;
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-recovery-edge-'));
    const dbPath = path.join(tempDir, 'test.db');
    const migrationsDir = path.resolve(import.meta.dirname, '..', '..', 'migrations');

    db = new DatabaseService(dbPath, migrationsDir);
    db.runMigrations();
    sessionManager = new SessionManager(db, null);
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('handles empty database gracefully', async () => {
    const mockReconciliation: ReconciliationService = {
      reconcile: vi.fn(),
    };
    const mockQueue = {} as WorkQueueService;
    const recovery = new RecoveryService(db, sessionManager, mockReconciliation, mockQueue);

    const result = await recovery.recover();

    expect(result.sessionsRecovered).toBe(0);
    expect(result.queueItemsRestored).toBe(0);
    expect(result.reconciledSessionIds).toEqual([]);
  });

  it('handles session with null pid (edge case)', async () => {
    // A running session should normally have a pid, but test robustness
    const running = createTestSession({ status: 'running', pid: null });
    db.createSession(running);

    const mockReconciliation = new MockReconciliationService();
    const mockQueue = {} as WorkQueueService;
    const recovery = new RecoveryService(db, sessionManager, mockReconciliation, mockQueue);

    const result = await recovery.recover();

    expect(result.sessionsRecovered).toBe(1);
    expect(mockReconciliation.calls).toHaveLength(1);
  });

  it('does not process completed work twice', async () => {
    // Create a completed session - should NOT be recovered
    const completed = createTestSession({
      status: 'completed',
      exit_code: 0,
      completed_at: new Date().toISOString(),
    });
    db.createSession(completed);

    const mockReconciliation = new MockReconciliationService();
    const mockQueue = {} as WorkQueueService;
    const recovery = new RecoveryService(db, sessionManager, mockReconciliation, mockQueue);

    const result = await recovery.recover();

    expect(result.sessionsRecovered).toBe(0);
    expect(mockReconciliation.calls).toHaveLength(0);
  });
});
