/**
 * Unit tests for DatabaseService.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { DatabaseService, DatabaseError } from './DatabaseService.js';
import type { SessionRecord } from '../types.js';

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

describe('DatabaseService', () => {
  let db: DatabaseService;
  let tempDir: string;
  let dbPath: string;
  let migrationsDir: string;

  beforeEach(() => {
    // Create a temp directory for the test database
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-test-'));
    dbPath = path.join(tempDir, 'test.db');
    migrationsDir = path.resolve(
      import.meta.dirname,
      '..',
      '..',
      'migrations'
    );

    db = new DatabaseService(dbPath, migrationsDir);
    db.runMigrations();
  });

  afterEach(() => {
    db.close();
    // Clean up temp directory
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  describe('constructor and migrations', () => {
    it('creates database file in specified location', () => {
      expect(fs.existsSync(dbPath)).toBe(true);
    });

    it('creates data directory if it does not exist', () => {
      const nestedPath = path.join(tempDir, 'nested', 'dir', 'test.db');
      const newDb = new DatabaseService(nestedPath, migrationsDir);
      newDb.runMigrations();
      expect(fs.existsSync(nestedPath)).toBe(true);
      newDb.close();
    });

    it('applies migrations only once (idempotent)', () => {
      // Run migrations again - should not throw
      db.runMigrations();
      db.runMigrations();

      // Verify tables exist
      const tables = db
        .getDatabase()
        .prepare("SELECT name FROM sqlite_master WHERE type='table'")
        .all() as { name: string }[];
      const tableNames = tables.map((t) => t.name);

      expect(tableNames).toContain('sessions');
      expect(tableNames).toContain('work_queue');
      expect(tableNames).toContain('migrations');
    });

    it('enables WAL mode', () => {
      const result = db.getDatabase().pragma('journal_mode') as { journal_mode: string }[];
      expect(result[0].journal_mode).toBe('wal');
    });

    it('enables foreign keys', () => {
      const result = db.getDatabase().pragma('foreign_keys') as { foreign_keys: number }[];
      expect(result[0].foreign_keys).toBe(1);
    });

    it('throws DatabaseError when migrations directory does not exist', () => {
      const nonExistentMigrationsDir = path.join(tempDir, 'non-existent-migrations');
      const testDbPath = path.join(tempDir, 'fail-fast-test.db');
      const testDb = new DatabaseService(testDbPath, nonExistentMigrationsDir);

      expect(() => testDb.runMigrations()).toThrow(DatabaseError);
      expect(() => testDb.runMigrations()).toThrow(/Migrations directory not found at/);
      expect(() => testDb.runMigrations()).toThrow(nonExistentMigrationsDir);

      testDb.close();
    });

    it('error message includes actionable guidance', () => {
      const nonExistentMigrationsDir = path.join(tempDir, 'missing-dir');
      const testDbPath = path.join(tempDir, 'guidance-test.db');
      const testDb = new DatabaseService(testDbPath, nonExistentMigrationsDir);

      try {
        testDb.runMigrations();
        expect.fail('Should have thrown');
      } catch (error) {
        const message = (error as Error).message;
        expect(message).toContain('Ensure you\'re running from the project root');
        expect(message).toContain('DISPATCH_MIGRATIONS_PATH');
      } finally {
        testDb.close();
      }
    });
  });

  describe('createSession', () => {
    it('creates session with all fields', () => {
      const session = createTestSession({
        project_id: 'proj-001',
        workspace: 'feature/test',
        worktree_path: '/path/to/worktree',
        constraints_json: JSON.stringify({ timeout_minutes: 30 }),
        acceptance_json: JSON.stringify({ requirements: ['test passes'] }),
        callback_url: 'https://example.com/callback',
      });

      db.createSession(session);
      const retrieved = db.getSession(session.id);

      expect(retrieved).toBeDefined();
      expect(retrieved!.id).toBe(session.id);
      expect(retrieved!.task_id).toBe(session.task_id);
      expect(retrieved!.project_id).toBe(session.project_id);
      expect(retrieved!.agent_type).toBe(session.agent_type);
      expect(retrieved!.mode).toBe(session.mode);
      expect(retrieved!.kind).toBe(session.kind);
      expect(retrieved!.repo).toBe(session.repo);
      expect(retrieved!.workspace).toBe(session.workspace);
      expect(retrieved!.worktree_path).toBe(session.worktree_path);
      expect(retrieved!.input_json).toBe(session.input_json);
      expect(retrieved!.constraints_json).toBe(session.constraints_json);
      expect(retrieved!.acceptance_json).toBe(session.acceptance_json);
      expect(retrieved!.callback_url).toBe(session.callback_url);
      expect(retrieved!.callback_attempts).toBe(0);
      expect(retrieved!.callback_success).toBe(false);
      expect(retrieved!.status).toBe('queued');
      expect(retrieved!.pid).toBeNull();
      expect(retrieved!.exit_code).toBeNull();
      expect(retrieved!.error_message).toBeNull();
      expect(retrieved!.created_at).toBe(session.created_at);
      expect(retrieved!.started_at).toBeNull();
      expect(retrieved!.completed_at).toBeNull();
    });

    it('creates session with minimal fields', () => {
      const session = createTestSession();
      db.createSession(session);
      const retrieved = db.getSession(session.id);

      expect(retrieved).toBeDefined();
      expect(retrieved!.id).toBe(session.id);
      expect(retrieved!.project_id).toBeNull();
      expect(retrieved!.workspace).toBeNull();
    });

    it('throws DatabaseError for duplicate session ID', () => {
      const session = createTestSession();
      db.createSession(session);

      expect(() => db.createSession(session)).toThrow(DatabaseError);
      expect(() => db.createSession(session)).toThrow(`Session already exists: ${session.id}`);
    });
  });

  describe('getSession', () => {
    it('returns session by ID', () => {
      const session = createTestSession();
      db.createSession(session);

      const retrieved = db.getSession(session.id);
      expect(retrieved).toBeDefined();
      expect(retrieved!.id).toBe(session.id);
    });

    it('returns undefined for non-existent session', () => {
      const result = db.getSession('non-existent-id');
      expect(result).toBeUndefined();
    });

    it('converts callback_success integer to boolean', () => {
      const session = createTestSession({ callback_success: true });

      // Manually insert with integer value
      db.getDatabase()
        .prepare(
          `INSERT INTO sessions (
          id, task_id, agent_type, mode, kind, repo, input_json,
          callback_attempts, callback_success, status, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          session.id,
          session.task_id,
          session.agent_type,
          session.mode,
          session.kind,
          session.repo,
          session.input_json,
          0,
          1, // true as integer
          'queued',
          session.created_at
        );

      const retrieved = db.getSession(session.id);
      expect(retrieved!.callback_success).toBe(true);
    });
  });

  describe('updateSessionStatus', () => {
    it('updates session status', () => {
      const session = createTestSession();
      db.createSession(session);

      const updated = db.updateSessionStatus(session.id, 'running');
      expect(updated).toBe(true);

      const retrieved = db.getSession(session.id);
      expect(retrieved!.status).toBe('running');
    });

    it('sets started_at when transitioning to running', () => {
      const session = createTestSession();
      db.createSession(session);

      db.updateSessionStatus(session.id, 'running');

      const retrieved = db.getSession(session.id);
      expect(retrieved!.started_at).not.toBeNull();
      expect(new Date(retrieved!.started_at!).getTime()).toBeGreaterThan(0);
    });

    it('sets completed_at when transitioning to completed', () => {
      const session = createTestSession({ status: 'running' });
      db.createSession(session);

      db.updateSessionStatus(session.id, 'completed');

      const retrieved = db.getSession(session.id);
      expect(retrieved!.completed_at).not.toBeNull();
    });

    it('sets completed_at when transitioning to failed', () => {
      const session = createTestSession({ status: 'running' });
      db.createSession(session);

      db.updateSessionStatus(session.id, 'failed', { error_message: 'Something went wrong' });

      const retrieved = db.getSession(session.id);
      expect(retrieved!.completed_at).not.toBeNull();
      expect(retrieved!.error_message).toBe('Something went wrong');
    });

    it('sets completed_at when transitioning to cancelled', () => {
      const session = createTestSession({ status: 'running' });
      db.createSession(session);

      db.updateSessionStatus(session.id, 'cancelled');

      const retrieved = db.getSession(session.id);
      expect(retrieved!.completed_at).not.toBeNull();
    });

    it('updates optional fields (pid, exit_code, error_message)', () => {
      const session = createTestSession();
      db.createSession(session);

      db.updateSessionStatus(session.id, 'running', { pid: 12345 });

      let retrieved = db.getSession(session.id);
      expect(retrieved!.pid).toBe(12345);

      db.updateSessionStatus(session.id, 'completed', { exit_code: 0 });

      retrieved = db.getSession(session.id);
      expect(retrieved!.exit_code).toBe(0);
    });

    it('updates worktree_path', () => {
      const session = createTestSession();
      db.createSession(session);

      db.updateSessionStatus(session.id, 'running', {
        worktree_path: '/path/to/worktree',
      });

      const retrieved = db.getSession(session.id);
      expect(retrieved!.worktree_path).toBe('/path/to/worktree');
    });

    it('returns false for non-existent session', () => {
      const updated = db.updateSessionStatus('non-existent-id', 'running');
      expect(updated).toBe(false);
    });
  });

  describe('listSessionsByStatus', () => {
    it('returns sessions with matching status', () => {
      const queued1 = createTestSession({ status: 'queued' });
      const queued2 = createTestSession({ status: 'queued' });
      const running = createTestSession({ status: 'running' });

      db.createSession(queued1);
      db.createSession(queued2);
      db.createSession(running);

      const queuedSessions = db.listSessionsByStatus('queued');
      expect(queuedSessions).toHaveLength(2);
      expect(queuedSessions.map((s) => s.id)).toContain(queued1.id);
      expect(queuedSessions.map((s) => s.id)).toContain(queued2.id);

      const runningSessions = db.listSessionsByStatus('running');
      expect(runningSessions).toHaveLength(1);
      expect(runningSessions[0].id).toBe(running.id);
    });

    it('returns empty array when no sessions match', () => {
      const result = db.listSessionsByStatus('completed');
      expect(result).toEqual([]);
    });

    it('orders results by created_at descending', () => {
      const older = createTestSession({
        created_at: '2024-01-01T00:00:00Z',
      });
      const newer = createTestSession({
        created_at: '2024-01-02T00:00:00Z',
      });

      db.createSession(older);
      db.createSession(newer);

      const sessions = db.listSessionsByStatus('queued');
      expect(sessions[0].id).toBe(newer.id);
      expect(sessions[1].id).toBe(older.id);
    });
  });

  describe('enqueue', () => {
    it('adds session to queue with default priority', () => {
      const session = createTestSession();
      db.createSession(session);
      db.enqueue(session.id);

      expect(db.getQueueDepth()).toBe(1);
      expect(db.isQueued(session.id)).toBe(true);
    });

    it('adds session to queue with custom priority', () => {
      const session1 = createTestSession();
      const session2 = createTestSession();
      db.createSession(session1);
      db.createSession(session2);

      db.enqueue(session1.id, 0);
      db.enqueue(session2.id, 10);

      // Higher priority should be dequeued first
      const first = db.dequeue();
      expect(first).toBe(session2.id);
    });

    it('throws DatabaseError for non-existent session', () => {
      expect(() => db.enqueue('non-existent-id')).toThrow(DatabaseError);
      expect(() => db.enqueue('non-existent-id')).toThrow(
        'Session does not exist: non-existent-id'
      );
    });

    it('throws DatabaseError for already queued session', () => {
      const session = createTestSession();
      db.createSession(session);
      db.enqueue(session.id);

      expect(() => db.enqueue(session.id)).toThrow(DatabaseError);
      expect(() => db.enqueue(session.id)).toThrow(`Session already queued: ${session.id}`);
    });
  });

  describe('dequeue', () => {
    it('returns undefined for empty queue', () => {
      const result = db.dequeue();
      expect(result).toBeUndefined();
    });

    it('returns and removes session from queue', () => {
      const session = createTestSession();
      db.createSession(session);
      db.enqueue(session.id);

      const result = db.dequeue();
      expect(result).toBe(session.id);
      expect(db.getQueueDepth()).toBe(0);
      expect(db.isQueued(session.id)).toBe(false);
    });

    it('dequeues in FIFO order within same priority', () => {
      const first = createTestSession();
      const second = createTestSession();
      const third = createTestSession();

      db.createSession(first);
      db.createSession(second);
      db.createSession(third);

      db.enqueue(first.id, 0);
      // Small delay to ensure different timestamps
      db.enqueue(second.id, 0);
      db.enqueue(third.id, 0);

      expect(db.dequeue()).toBe(first.id);
      expect(db.dequeue()).toBe(second.id);
      expect(db.dequeue()).toBe(third.id);
      expect(db.dequeue()).toBeUndefined();
    });

    it('dequeues higher priority first', () => {
      const low = createTestSession();
      const high = createTestSession();
      const medium = createTestSession();

      db.createSession(low);
      db.createSession(high);
      db.createSession(medium);

      db.enqueue(low.id, 0);
      db.enqueue(high.id, 100);
      db.enqueue(medium.id, 50);

      expect(db.dequeue()).toBe(high.id);
      expect(db.dequeue()).toBe(medium.id);
      expect(db.dequeue()).toBe(low.id);
    });
  });

  describe('getQueueDepth', () => {
    it('returns 0 for empty queue', () => {
      expect(db.getQueueDepth()).toBe(0);
    });

    it('returns correct count', () => {
      const s1 = createTestSession();
      const s2 = createTestSession();
      const s3 = createTestSession();

      db.createSession(s1);
      db.createSession(s2);
      db.createSession(s3);

      db.enqueue(s1.id);
      expect(db.getQueueDepth()).toBe(1);

      db.enqueue(s2.id);
      expect(db.getQueueDepth()).toBe(2);

      db.enqueue(s3.id);
      expect(db.getQueueDepth()).toBe(3);

      db.dequeue();
      expect(db.getQueueDepth()).toBe(2);
    });
  });

  describe('isQueued', () => {
    it('returns false for non-queued session', () => {
      const session = createTestSession();
      db.createSession(session);
      expect(db.isQueued(session.id)).toBe(false);
    });

    it('returns true for queued session', () => {
      const session = createTestSession();
      db.createSession(session);
      db.enqueue(session.id);
      expect(db.isQueued(session.id)).toBe(true);
    });
  });

  describe('database persistence', () => {
    it('survives process restart (close and reopen)', () => {
      const session = createTestSession();
      db.createSession(session);
      db.enqueue(session.id);

      // Close and reopen
      db.close();
      db = new DatabaseService(dbPath, migrationsDir);
      db.runMigrations();

      // Verify data persisted
      const retrieved = db.getSession(session.id);
      expect(retrieved).toBeDefined();
      expect(retrieved!.id).toBe(session.id);
      expect(db.getQueueDepth()).toBe(1);
    });
  });

  describe('cascade delete', () => {
    it('removes queue entry when session is deleted', () => {
      const session = createTestSession();
      db.createSession(session);
      db.enqueue(session.id);

      expect(db.getQueueDepth()).toBe(1);

      // Manually delete the session (simulating cleanup)
      db.getDatabase().prepare('DELETE FROM sessions WHERE id = ?').run(session.id);

      // Queue entry should be gone due to CASCADE
      expect(db.getQueueDepth()).toBe(0);
    });
  });
});
