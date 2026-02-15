/**
 * Unit tests for worktree routes.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { DatabaseService } from '../services/DatabaseService.js';
import { ConfigService } from '../services/ConfigService.js';
import { WorktreeCleanupService, type OrphanedWorktree } from '../services/WorktreeCleanupService.js';
import { createWorktreeRoutes } from './worktrees.js';
import type { SessionRecord } from '../types.js';

// ============================================================================
// Mock WorktreeCleanupService
// ============================================================================

/**
 * Create a mock WorktreeCleanupService for testing.
 */
function createMockCleanupService(): WorktreeCleanupService & {
  setDetectOrphanedResult: (result: OrphanedWorktree[]) => void;
  setCleanupResult: (result: { success: boolean; error?: string; path?: string }) => void;
  cleanupCalls: Array<{ sessionId: string; worktreePath: string }>;
} {
  let detectOrphanedResult: OrphanedWorktree[] = [];
  let cleanupResult: { success: boolean; error?: string; path?: string } = { success: true, path: '/test/path' };
  const cleanupCalls: Array<{ sessionId: string; worktreePath: string }> = [];

  return {
    setDetectOrphanedResult: (result: OrphanedWorktree[]) => {
      detectOrphanedResult = result;
    },
    setCleanupResult: (result: { success: boolean; error?: string; path?: string }) => {
      cleanupResult = result;
    },
    cleanupCalls,

    detectOrphaned: vi.fn(async (_repoPath: string) => {
      return detectOrphanedResult;
    }),

    detectStale: vi.fn(async (_repoPath: string, _maxAgeDays?: number) => {
      return detectOrphanedResult.filter((w) => w.isStale);
    }),

    cleanup: vi.fn(async (sessionId: string, worktreePath: string) => {
      cleanupCalls.push({ sessionId, worktreePath });
      return cleanupResult;
    }),

    onSessionComplete: vi.fn(async () => cleanupResult),
    cleanupBySessionId: vi.fn(async () => cleanupResult),
    logOrphanedOnStartup: vi.fn(async () => {}),
  } as unknown as WorktreeCleanupService & {
    setDetectOrphanedResult: (result: OrphanedWorktree[]) => void;
    setCleanupResult: (result: { success: boolean; error?: string; path?: string }) => void;
    cleanupCalls: Array<{ sessionId: string; worktreePath: string }>;
  };
}

/**
 * Create a test session record.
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

describe('worktree routes', () => {
  let app: express.Express;
  let db: DatabaseService;
  let configService: ConfigService;
  let cleanupService: ReturnType<typeof createMockCleanupService>;
  let tempDir: string;

  beforeEach(() => {
    // Create temp directory and database
    tempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'dispatch-worktrees-routes-test-')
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

    // Create config file
    const configPath = path.join(tempDir, 'config.json');
    fs.writeFileSync(configPath, JSON.stringify({ data_dir: tempDir }));
    configService = new ConfigService(tempDir);

    // Create mock cleanup service
    cleanupService = createMockCleanupService();

    // Create Express app with routes
    app = express();
    app.use(express.json());
    app.use(
      '/worktrees',
      createWorktreeRoutes({
        cleanupService,
        db,
        configService,
      })
    );

    // Suppress console output
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  describe('GET /worktrees/orphaned', () => {
    it('returns 400 when repo parameter is missing and no default configured', async () => {
      const res = await request(app).get('/worktrees/orphaned');

      expect(res.status).toBe(400);
      expect(res.body.error).toBe('missing_parameter');
      expect(res.body.message).toContain('repo');
      expect(res.body.message).toContain('no default_repo configured');
    });

    it('uses default_repo from config when repo param is omitted', async () => {
      // Create a new config with default_repo set
      const configWithDefault = path.join(tempDir, 'config.json');
      fs.writeFileSync(
        configWithDefault,
        JSON.stringify({ data_dir: tempDir, default_repo: '/configured/default/repo' })
      );
      const configServiceWithDefault = new ConfigService(tempDir);

      // Recreate app with the new config
      const appWithDefault = express();
      appWithDefault.use(express.json());
      appWithDefault.use(
        '/worktrees',
        createWorktreeRoutes({
          cleanupService,
          db,
          configService: configServiceWithDefault,
        })
      );

      cleanupService.setDetectOrphanedResult([]);

      const res = await request(appWithDefault).get('/worktrees/orphaned');

      expect(res.status).toBe(200);
      expect(res.body.orphaned).toEqual([]);
      expect(cleanupService.detectOrphaned).toHaveBeenCalledWith('/configured/default/repo');
    });

    it('prefers explicit repo param over default_repo', async () => {
      // Create a config with default_repo set
      const configWithDefault = path.join(tempDir, 'config.json');
      fs.writeFileSync(
        configWithDefault,
        JSON.stringify({ data_dir: tempDir, default_repo: '/configured/default/repo' })
      );
      const configServiceWithDefault = new ConfigService(tempDir);

      // Recreate app with the new config
      const appWithDefault = express();
      appWithDefault.use(express.json());
      appWithDefault.use(
        '/worktrees',
        createWorktreeRoutes({
          cleanupService,
          db,
          configService: configServiceWithDefault,
        })
      );

      cleanupService.setDetectOrphanedResult([]);

      const res = await request(appWithDefault)
        .get('/worktrees/orphaned')
        .query({ repo: '/explicit/repo/path' });

      expect(res.status).toBe(200);
      expect(cleanupService.detectOrphaned).toHaveBeenCalledWith('/explicit/repo/path');
    });

    it('returns empty array when no orphaned worktrees', async () => {
      cleanupService.setDetectOrphanedResult([]);

      const res = await request(app)
        .get('/worktrees/orphaned')
        .query({ repo: '/path/to/repo' });

      expect(res.status).toBe(200);
      expect(res.body.orphaned).toEqual([]);
      expect(res.body.total).toBe(0);
      expect(res.body.stale).toBe(0);
    });

    it('returns orphaned worktrees', async () => {
      cleanupService.setDetectOrphanedResult([
        {
          path: '/path/to/worktrees/session-1',
          sessionId: 'session-1',
          ageInDays: 3,
          isStale: false,
        },
        {
          path: '/path/to/worktrees/session-2',
          sessionId: 'session-2',
          ageInDays: 10,
          isStale: true,
        },
      ]);

      const res = await request(app)
        .get('/worktrees/orphaned')
        .query({ repo: '/path/to/repo' });

      expect(res.status).toBe(200);
      expect(res.body.orphaned).toHaveLength(2);
      expect(res.body.total).toBe(2);
      expect(res.body.stale).toBe(1);
    });

    it('passes repo path to cleanup service', async () => {
      await request(app)
        .get('/worktrees/orphaned')
        .query({ repo: '/custom/repo/path' });

      expect(cleanupService.detectOrphaned).toHaveBeenCalledWith(
        '/custom/repo/path'
      );
    });

    it('returns 500 on internal error', async () => {
      cleanupService.detectOrphaned = vi.fn(async () => {
        throw new Error('Git error');
      });

      const res = await request(app)
        .get('/worktrees/orphaned')
        .query({ repo: '/path/to/repo' });

      expect(res.status).toBe(500);
      expect(res.body.error).toBe('internal_error');
      expect(res.body.message).toBe('Git error');
    });
  });

  describe('DELETE /worktrees/:sessionId', () => {
    it('returns 404 when session not found', async () => {
      const res = await request(app).delete('/worktrees/non-existent-session');

      expect(res.status).toBe(404);
      expect(res.body.error).toBe('not_found');
      expect(res.body.message).toContain('Session not found');
    });

    it('returns 404 when session has no worktree', async () => {
      const session = createTestSession({
        status: 'completed',
        worktree_path: null,
      });
      db.createSession(session);

      const res = await request(app).delete(`/worktrees/${session.id}`);

      expect(res.status).toBe(404);
      expect(res.body.error).toBe('not_found');
      expect(res.body.message).toContain('no worktree');
    });

    it('returns 400 when session is still running', async () => {
      const session = createTestSession({
        status: 'running',
        worktree_path: '/path/to/worktrees/running-session',
      });
      db.createSession(session);

      const res = await request(app).delete(`/worktrees/${session.id}`);

      expect(res.status).toBe(400);
      expect(res.body.error).toBe('invalid_state');
      expect(res.body.message).toContain('Cannot delete worktree for running session');
    });

    it('cleans up worktree for completed session', async () => {
      const session = createTestSession({
        status: 'completed',
        worktree_path: '/path/to/worktrees/completed-session',
      });
      db.createSession(session);

      const res = await request(app).delete(`/worktrees/${session.id}`);

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.path).toBe('/path/to/worktrees/completed-session');
      expect(cleanupService.cleanupCalls).toContainEqual({
        sessionId: session.id,
        worktreePath: '/path/to/worktrees/completed-session',
      });
    });

    it('cleans up worktree for failed session', async () => {
      const session = createTestSession({
        status: 'failed',
        exit_code: 1,
        worktree_path: '/path/to/worktrees/failed-session',
      });
      db.createSession(session);

      const res = await request(app).delete(`/worktrees/${session.id}`);

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
    });

    it('cleans up worktree for cancelled session', async () => {
      const session = createTestSession({
        status: 'cancelled',
        worktree_path: '/path/to/worktrees/cancelled-session',
      });
      db.createSession(session);

      const res = await request(app).delete(`/worktrees/${session.id}`);

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
    });

    it('returns 500 when cleanup fails', async () => {
      const session = createTestSession({
        status: 'completed',
        worktree_path: '/path/to/worktrees/error-session',
      });
      db.createSession(session);

      cleanupService.setCleanupResult({
        success: false,
        error: 'Permission denied',
      });

      const res = await request(app).delete(`/worktrees/${session.id}`);

      expect(res.status).toBe(500);
      expect(res.body.error).toBe('cleanup_failed');
      expect(res.body.message).toBe('Permission denied');
    });
  });

  describe('integration scenarios', () => {
    it('workflow: detect orphaned, then clean up', async () => {
      // Step 1: Create a completed session
      const session = createTestSession({
        status: 'completed',
        worktree_path: '/path/to/worktrees/workflow-session',
      });
      db.createSession(session);

      // Step 2: Orphan detection would find this worktree
      cleanupService.setDetectOrphanedResult([
        {
          path: '/path/to/worktrees/workflow-session',
          sessionId: session.id,
          ageInDays: 5,
          isStale: false,
        },
      ]);

      const detectRes = await request(app)
        .get('/worktrees/orphaned')
        .query({ repo: '/path/to/repo' });

      expect(detectRes.status).toBe(200);
      expect(detectRes.body.total).toBe(1);

      // Step 3: Operator reviews and decides to clean up
      const cleanupRes = await request(app).delete(`/worktrees/${session.id}`);

      expect(cleanupRes.status).toBe(200);
      expect(cleanupRes.body.success).toBe(true);
    });

    it('handles queued session (cannot cleanup)', async () => {
      const session = createTestSession({
        status: 'queued',
        worktree_path: '/path/to/worktrees/queued-session',
      });
      db.createSession(session);

      const res = await request(app).delete(`/worktrees/${session.id}`);

      // Queued sessions don't have worktrees yet in practice,
      // but if they did, we should allow cleanup since they're not running
      expect(res.status).toBe(200);
    });
  });
});
