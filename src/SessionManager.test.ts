/**
 * Unit tests for SessionManager.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { SessionManager, type GitService, type CommitResult, type MergeResult, type DiffStat } from './SessionManager.js';
import { DatabaseService } from './services/DatabaseService.js';
import type { WorkContract } from './types.js';

/**
 * Create a test work contract with all required fields.
 */
function createTestContract(overrides: Partial<WorkContract> = {}): WorkContract {
  return {
    task_id: `task-${Math.random().toString(36).slice(2, 8)}`,
    mode: 'automated',
    kind: 'implement',
    repo: '/path/to/repo',
    input: { prompt: 'Test prompt' },
    ...overrides,
  };
}

/**
 * Create a mock GitService for testing.
 * Note: removeWorktree is NOT included - worktree cleanup is solely owned by WorktreeCleanupService
 */
function createMockGitService(): GitService {
  return {
    commitAndPush: vi.fn().mockResolvedValue({
      commitSha: 'abc123',
      branch: 'feature/test',
    } as CommitResult),
    mergeToProjectBranch: vi.fn().mockResolvedValue({
      branch: 'project/main',
      commitSha: 'def456',
    } as MergeResult),
    getDiffStat: vi.fn().mockReturnValue({
      filesChanged: 3,
      insertions: 100,
      deletions: 50,
    } as DiffStat),
    getDiff: vi.fn().mockReturnValue('diff --git a/file.ts b/file.ts\n+new line'),
  };
}

describe('SessionManager', () => {
  let db: DatabaseService;
  let manager: SessionManager;
  let tempDir: string;
  let dbPath: string;
  let migrationsDir: string;

  beforeEach(() => {
    // Create a temp directory for the test database
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-session-test-'));
    dbPath = path.join(tempDir, 'test.db');
    migrationsDir = path.resolve(import.meta.dirname, 'migrations');

    // Use actual migrations directory
    const actualMigrationsDir = path.resolve(import.meta.dirname, '..', 'migrations');
    if (fs.existsSync(actualMigrationsDir)) {
      migrationsDir = actualMigrationsDir;
    }

    db = new DatabaseService(dbPath, migrationsDir);
    db.runMigrations();
    manager = new SessionManager(db);
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  describe('createSession', () => {
    it('creates session with UUID and stores in memory', () => {
      const contract = createTestContract();
      const session = manager.createSession(contract);

      expect(session.id).toBeDefined();
      expect(session.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
      expect(session.workContract).toBe(contract);
      expect(session.status).toBe('queued');
      expect(session.createdAt).toBeInstanceOf(Date);
    });

    it('persists session to database', () => {
      const contract = createTestContract();
      const session = manager.createSession(contract);

      const record = db.getSession(session.id);
      expect(record).toBeDefined();
      expect(record!.task_id).toBe(contract.task_id);
      expect(record!.status).toBe('queued');
    });

    it('emits sessionCreated event', () => {
      const contract = createTestContract();
      const listener = vi.fn();
      manager.on('sessionCreated', listener);

      const session = manager.createSession(contract);

      expect(listener).toHaveBeenCalledTimes(1);
      expect(listener).toHaveBeenCalledWith(session);
    });

    it('tracks session in memory for retrieval', () => {
      const contract = createTestContract();
      const session = manager.createSession(contract);

      const retrieved = manager.getSession(session.id);
      expect(retrieved).toBe(session);
    });

    it('handles optional fields in contract', () => {
      const contract = createTestContract({
        project_id: 'proj-001',
        agent_type: 'codex',
        workspace: 'feature/test',
        constraints: { timeout_minutes: 30 },
        acceptance: { requirements: ['tests pass'] },
        callback_url: 'https://example.com/callback',
      });

      const session = manager.createSession(contract);
      const record = db.getSession(session.id);

      expect(record!.project_id).toBe('proj-001');
      expect(record!.agent_type).toBe('codex');
      expect(record!.workspace).toBe('feature/test');
      expect(record!.constraints_json).toBe(JSON.stringify({ timeout_minutes: 30 }));
      expect(record!.acceptance_json).toBe(JSON.stringify({ requirements: ['tests pass'] }));
      expect(record!.callback_url).toBe('https://example.com/callback');
    });
  });

  describe('startSession', () => {
    it('updates session status to running', () => {
      const contract = createTestContract();
      const session = manager.createSession(contract);

      manager.startSession(session.id, 12345, '/path/to/worktree');

      expect(session.status).toBe('running');
      expect(session.pid).toBe(12345);
      expect(session.worktreePath).toBe('/path/to/worktree');
      expect(session.startedAt).toBeInstanceOf(Date);
    });

    it('persists changes to database', () => {
      const contract = createTestContract();
      const session = manager.createSession(contract);

      manager.startSession(session.id, 12345, '/path/to/worktree');

      const record = db.getSession(session.id);
      expect(record!.status).toBe('running');
      expect(record!.pid).toBe(12345);
      expect(record!.worktree_path).toBe('/path/to/worktree');
      expect(record!.started_at).not.toBeNull();
    });

    it('emits sessionStarted event', () => {
      const contract = createTestContract();
      const session = manager.createSession(contract);
      const listener = vi.fn();
      manager.on('sessionStarted', listener);

      manager.startSession(session.id, 12345, '/path/to/worktree');

      expect(listener).toHaveBeenCalledTimes(1);
      expect(listener).toHaveBeenCalledWith(session);
    });

    it('throws error for non-existent session', () => {
      expect(() => manager.startSession('non-existent-id', 12345, '/path'))
        .toThrow('Session not found: non-existent-id');
    });
  });

  describe('completeSession with exit code 0', () => {
    it('marks session as completed', async () => {
      const contract = createTestContract();
      const session = manager.createSession(contract);
      manager.startSession(session.id, 12345, '/path/to/worktree');

      await manager.completeSession(session.id, 0);

      const record = db.getSession(session.id);
      expect(record!.status).toBe('completed');
      expect(record!.exit_code).toBe(0);
    });

    it('emits sessionCompleted event', async () => {
      const contract = createTestContract();
      const session = manager.createSession(contract);
      manager.startSession(session.id, 12345, '/path/to/worktree');
      const listener = vi.fn();
      manager.on('sessionCompleted', listener);

      await manager.completeSession(session.id, 0);

      expect(listener).toHaveBeenCalledTimes(1);
      expect(listener.mock.calls[0][0].status).toBe('completed');
    });

    it('removes session from memory tracking', async () => {
      const contract = createTestContract();
      const session = manager.createSession(contract);
      manager.startSession(session.id, 12345, '/path/to/worktree');

      await manager.completeSession(session.id, 0);

      expect(manager.getSession(session.id)).toBeUndefined();
    });

    it('calls git operations when gitService is provided', async () => {
      const gitService = createMockGitService();
      const managerWithGit = new SessionManager(db, gitService);

      const contract = createTestContract();
      const session = managerWithGit.createSession(contract);
      managerWithGit.startSession(session.id, 12345, '/path/to/worktree');

      await managerWithGit.completeSession(session.id, 0);

      expect(gitService.commitAndPush).toHaveBeenCalledWith(
        '/path/to/worktree',
        `[dispatch] Session ${session.id} complete`
      );
      expect(gitService.getDiffStat).toHaveBeenCalledWith('/path/to/worktree');
      expect(gitService.getDiff).toHaveBeenCalledWith('/path/to/worktree');
      // Note: removeWorktree is NOT called here - cleanup is handled by WorktreeCleanupService via events
    });

    it('merges to project branch when project_id exists', async () => {
      const gitService = createMockGitService();
      const managerWithGit = new SessionManager(db, gitService);

      const contract = createTestContract({ project_id: 'proj-001' });
      const session = managerWithGit.createSession(contract);
      managerWithGit.startSession(session.id, 12345, '/path/to/worktree');

      await managerWithGit.completeSession(session.id, 0);

      expect(gitService.mergeToProjectBranch).toHaveBeenCalledWith(
        '/path/to/repo',
        'feature/test',
        'proj-001'
      );
    });

    it('does not merge when no project_id', async () => {
      const gitService = createMockGitService();
      const managerWithGit = new SessionManager(db, gitService);

      const contract = createTestContract(); // No project_id
      const session = managerWithGit.createSession(contract);
      managerWithGit.startSession(session.id, 12345, '/path/to/worktree');

      await managerWithGit.completeSession(session.id, 0);

      expect(gitService.mergeToProjectBranch).not.toHaveBeenCalled();
    });

    it('handles git operation failures gracefully', async () => {
      const gitService = createMockGitService();
      gitService.commitAndPush = vi.fn().mockRejectedValue(new Error('Git push failed'));
      const managerWithGit = new SessionManager(db, gitService);

      const contract = createTestContract();
      const session = managerWithGit.createSession(contract);
      managerWithGit.startSession(session.id, 12345, '/path/to/worktree');

      // Should not throw - completes with error info
      await managerWithGit.completeSession(session.id, 0);

      const record = db.getSession(session.id);
      expect(record!.status).toBe('completed');
    });
  });

  describe('completeSession with non-zero exit code', () => {
    it('marks session as failed', async () => {
      const contract = createTestContract();
      const session = manager.createSession(contract);
      manager.startSession(session.id, 12345, '/path/to/worktree');

      await manager.completeSession(session.id, 1);

      const record = db.getSession(session.id);
      expect(record!.status).toBe('failed');
      expect(record!.exit_code).toBe(1);
      expect(record!.error_message).toBe('Agent exited with code 1');
    });

    it('emits sessionFailed event', async () => {
      const contract = createTestContract();
      const session = manager.createSession(contract);
      manager.startSession(session.id, 12345, '/path/to/worktree');
      const listener = vi.fn();
      manager.on('sessionFailed', listener);

      await manager.completeSession(session.id, 1);

      expect(listener).toHaveBeenCalledTimes(1);
      expect(listener.mock.calls[0][0].status).toBe('failed');
    });

    it('does not call git operations on failure', async () => {
      const gitService = createMockGitService();
      const managerWithGit = new SessionManager(db, gitService);

      const contract = createTestContract();
      const session = managerWithGit.createSession(contract);
      managerWithGit.startSession(session.id, 12345, '/path/to/worktree');

      await managerWithGit.completeSession(session.id, 1);

      // Git operations (commit, merge, diff) are NOT called for failed sessions
      expect(gitService.commitAndPush).not.toHaveBeenCalled();
      expect(gitService.getDiffStat).not.toHaveBeenCalled();
      expect(gitService.getDiff).not.toHaveBeenCalled();
      // Note: worktree cleanup (both preserve and delete) is handled by WorktreeCleanupService via events
    });

    it('removes session from memory tracking', async () => {
      const contract = createTestContract();
      const session = manager.createSession(contract);
      manager.startSession(session.id, 12345, '/path/to/worktree');

      await manager.completeSession(session.id, 1);

      expect(manager.getSession(session.id)).toBeUndefined();
    });

    it('includes adapter failure detail when provided', async () => {
      const contract = createTestContract();
      const session = manager.createSession(contract);
      manager.startSession(session.id, 12345, '/path/to/worktree');

      await manager.completeSession(session.id, 2, 'Authentication required');

      const record = db.getSession(session.id);
      expect(record!.status).toBe('failed');
      expect(record!.exit_code).toBe(2);
      expect(record!.error_message).toBe('Agent exited with code 2: Authentication required');
    });
  });

  describe('failSession', () => {
    it('marks session as failed with error message', () => {
      const contract = createTestContract();
      const session = manager.createSession(contract);

      manager.failSession(session.id, 'Spawn failed');

      const record = db.getSession(session.id);
      expect(record!.status).toBe('failed');
      expect(record!.error_message).toBe('Spawn failed');
    });

    it('emits sessionFailed event', () => {
      const contract = createTestContract();
      const session = manager.createSession(contract);
      const listener = vi.fn();
      manager.on('sessionFailed', listener);

      manager.failSession(session.id, 'Timeout');

      expect(listener).toHaveBeenCalledTimes(1);
      expect(listener.mock.calls[0][0].error).toBe('Timeout');
    });

    it('removes session from memory tracking', () => {
      const contract = createTestContract();
      const session = manager.createSession(contract);

      manager.failSession(session.id, 'Error');

      expect(manager.getSession(session.id)).toBeUndefined();
    });

    it('throws error for non-existent session', () => {
      expect(() => manager.failSession('non-existent-id', 'Error'))
        .toThrow('Session not found: non-existent-id');
    });
  });

  describe('stopSession', () => {
    it('marks session as cancelled', async () => {
      const contract = createTestContract();
      const session = manager.createSession(contract);
      manager.startSession(session.id, 12345, '/path/to/worktree');

      await manager.stopSession(session.id);

      const record = db.getSession(session.id);
      expect(record!.status).toBe('cancelled');
    });

    it('sets completedAt timestamp', async () => {
      const contract = createTestContract();
      const session = manager.createSession(contract);
      manager.startSession(session.id, 12345, '/path/to/worktree');

      await manager.stopSession(session.id);

      expect(session.completedAt).toBeInstanceOf(Date);
    });

    it('removes session from memory tracking', async () => {
      const contract = createTestContract();
      const session = manager.createSession(contract);
      manager.startSession(session.id, 12345, '/path/to/worktree');

      await manager.stopSession(session.id);

      expect(manager.getSession(session.id)).toBeUndefined();
    });

    it('throws error for non-existent session', async () => {
      await expect(manager.stopSession('non-existent-id'))
        .rejects.toThrow('Session not found: non-existent-id');
    });
  });

  describe('killAll', () => {
    it('stops all active sessions', async () => {
      const contract1 = createTestContract();
      const contract2 = createTestContract();
      const session1 = manager.createSession(contract1);
      const session2 = manager.createSession(contract2);
      manager.startSession(session1.id, 12345, '/path/to/worktree1');
      manager.startSession(session2.id, 12346, '/path/to/worktree2');

      await manager.killAll();

      expect(manager.listSessions()).toHaveLength(0);
    });

    it('handles empty session list', async () => {
      await manager.killAll(); // Should not throw
      expect(manager.listSessions()).toHaveLength(0);
    });
  });

  describe('getSession', () => {
    it('returns session by ID', () => {
      const contract = createTestContract();
      const session = manager.createSession(contract);

      const retrieved = manager.getSession(session.id);
      expect(retrieved).toBe(session);
    });

    it('returns undefined for non-existent session', () => {
      const result = manager.getSession('non-existent-id');
      expect(result).toBeUndefined();
    });
  });

  describe('listSessions', () => {
    it('returns all tracked sessions', () => {
      const contract1 = createTestContract();
      const contract2 = createTestContract();
      manager.createSession(contract1);
      manager.createSession(contract2);

      const sessions = manager.listSessions();
      expect(sessions).toHaveLength(2);
    });

    it('returns empty array when no sessions', () => {
      const sessions = manager.listSessions();
      expect(sessions).toEqual([]);
    });
  });

  describe('getActiveSessions', () => {
    it('returns queued and running sessions', async () => {
      const contract1 = createTestContract();
      const contract2 = createTestContract();
      const contract3 = createTestContract();

      const queued = manager.createSession(contract1);
      const running = manager.createSession(contract2);
      const completed = manager.createSession(contract3);

      manager.startSession(running.id, 12345, '/path/to/worktree');
      manager.startSession(completed.id, 12346, '/path/to/worktree2');
      await manager.completeSession(completed.id, 0);

      const active = manager.getActiveSessions();
      expect(active).toHaveLength(2);
      expect(active.map((s) => s.id)).toContain(queued.id);
      expect(active.map((s) => s.id)).toContain(running.id);
    });

    it('excludes failed and cancelled sessions', async () => {
      const contract1 = createTestContract();
      const contract2 = createTestContract();

      const failed = manager.createSession(contract1);
      const cancelled = manager.createSession(contract2);

      manager.failSession(failed.id, 'Error');
      await manager.stopSession(cancelled.id);

      const active = manager.getActiveSessions();
      expect(active).toHaveLength(0);
    });
  });

  describe('getActiveProjectIds', () => {
    it('returns unique project IDs from active sessions', () => {
      const contract1 = createTestContract({ project_id: 'proj-001' });
      const contract2 = createTestContract({ project_id: 'proj-002' });
      const contract3 = createTestContract({ project_id: 'proj-001' }); // Duplicate

      manager.createSession(contract1);
      manager.createSession(contract2);
      manager.createSession(contract3);

      const projectIds = manager.getActiveProjectIds();
      expect(projectIds).toHaveLength(2);
      expect(projectIds).toContain('proj-001');
      expect(projectIds).toContain('proj-002');
    });

    it('excludes sessions without project_id', () => {
      const contract1 = createTestContract({ project_id: 'proj-001' });
      const contract2 = createTestContract(); // No project_id

      manager.createSession(contract1);
      manager.createSession(contract2);

      const projectIds = manager.getActiveProjectIds();
      expect(projectIds).toHaveLength(1);
      expect(projectIds).toContain('proj-001');
    });

    it('excludes completed/failed sessions', async () => {
      const contract1 = createTestContract({ project_id: 'proj-001' });
      const contract2 = createTestContract({ project_id: 'proj-002' });

      const session1 = manager.createSession(contract1);
      manager.createSession(contract2);

      manager.startSession(session1.id, 12345, '/path');
      await manager.completeSession(session1.id, 0);

      const projectIds = manager.getActiveProjectIds();
      expect(projectIds).toHaveLength(1);
      expect(projectIds).toContain('proj-002');
    });

    it('returns empty array when no active sessions with project_id', () => {
      const contract = createTestContract(); // No project_id
      manager.createSession(contract);

      const projectIds = manager.getActiveProjectIds();
      expect(projectIds).toEqual([]);
    });
  });

  describe('getRunningCount', () => {
    it('returns count of running sessions', () => {
      const contract1 = createTestContract();
      const contract2 = createTestContract();
      const contract3 = createTestContract();

      manager.createSession(contract1); // queued
      const running1 = manager.createSession(contract2);
      const running2 = manager.createSession(contract3);

      manager.startSession(running1.id, 12345, '/path1');
      manager.startSession(running2.id, 12346, '/path2');

      expect(manager.getRunningCount()).toBe(2);
    });

    it('returns 0 when no running sessions', () => {
      const contract = createTestContract();
      manager.createSession(contract); // queued only

      expect(manager.getRunningCount()).toBe(0);
    });
  });

  describe('event handling', () => {
    it('supports multiple listeners per event', () => {
      const contract = createTestContract();
      const listener1 = vi.fn();
      const listener2 = vi.fn();

      manager.on('sessionCreated', listener1);
      manager.on('sessionCreated', listener2);

      manager.createSession(contract);

      expect(listener1).toHaveBeenCalledTimes(1);
      expect(listener2).toHaveBeenCalledTimes(1);
    });

    it('allows removing listeners', () => {
      const contract = createTestContract();
      const listener = vi.fn();

      manager.on('sessionCreated', listener);
      manager.off('sessionCreated', listener);

      manager.createSession(contract);

      expect(listener).not.toHaveBeenCalled();
    });
  });

  describe('database persistence', () => {
    it('session record has all work contract fields', () => {
      const contract = createTestContract({
        task_id: 'test-task',
        project_id: 'proj-001',
        agent_type: 'codex',
        mode: 'interactive',
        kind: 'review',
        repo: '/my/repo',
        workspace: 'feature/branch',
        input: { prompt: 'Review this PR', jira: 'PROJ-123', context: ['ctx1'] },
        constraints: { timeout_minutes: 60, additional_tools: ['mcp-git'] },
        acceptance: { requirements: ['approve'], tests: ['npm test'] },
        callback_url: 'https://example.com/done',
      });

      const session = manager.createSession(contract);
      const record = db.getSession(session.id);

      expect(record!.task_id).toBe('test-task');
      expect(record!.project_id).toBe('proj-001');
      expect(record!.agent_type).toBe('codex');
      expect(record!.mode).toBe('interactive');
      expect(record!.kind).toBe('review');
      expect(record!.repo).toBe('/my/repo');
      expect(record!.workspace).toBe('feature/branch');
      expect(JSON.parse(record!.input_json)).toEqual(contract.input);
      expect(JSON.parse(record!.constraints_json!)).toEqual(contract.constraints);
      expect(JSON.parse(record!.acceptance_json!)).toEqual(contract.acceptance);
      expect(record!.callback_url).toBe('https://example.com/done');
    });
  });
});
