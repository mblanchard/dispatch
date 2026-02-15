/**
 * Phase 1 End-to-End Integration Tests
 *
 * These tests verify the complete flow of Dispatch:
 * - Submit work via REST API
 * - Agent executes in worktree
 * - Poll for completion
 * - Verify SQLite persistence
 *
 * Note: These tests use a mock adapter to avoid spawning real Claude processes.
 * For full E2E testing with real Claude, use the manual-test.sh script.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import path from 'path';
import fs from 'fs';
import os from 'os';
import { execSync } from 'child_process';
import type { Express } from 'express';

import { DatabaseService } from '../services/DatabaseService.js';
import { SessionManager } from '../SessionManager.js';
import { GitService, resetGitService } from '../services/GitService.js';
import { WorkQueueService } from '../services/WorkQueueService.js';
import { ConfigService, resetConfigService } from '../services/ConfigService.js';
import { createWorkRoutes, createHealthRoutes, createQueueRoutes } from '../routes/index.js';
import { AdapterRegistry } from '../adapters/AdapterRegistry.js';
import type { WorkContract } from '../types.js';
import type { AgentAdapter, SessionHandle, HealthResult, AdapterCapability } from '../adapters/types.js';

// ============================================================================
// Test Helpers
// ============================================================================

/**
 * Create a temporary git repository for testing.
 */
function createTestRepo(baseDir: string): string {
  const repoPath = path.join(baseDir, 'test-repo');
  fs.mkdirSync(repoPath, { recursive: true });

  execSync('git init', { cwd: repoPath, stdio: 'pipe' });
  execSync('git config user.email "test@test.com"', { cwd: repoPath, stdio: 'pipe' });
  execSync('git config user.name "Test User"', { cwd: repoPath, stdio: 'pipe' });

  // Create initial commit
  fs.writeFileSync(path.join(repoPath, 'README.md'), '# Test Repo\n');
  execSync('git add -A', { cwd: repoPath, stdio: 'pipe' });
  execSync('git commit -m "Initial commit"', { cwd: repoPath, stdio: 'pipe' });

  return repoPath;
}

/**
 * Create a minimal config for testing.
 */
function createTestConfig(dataDir: string): void {
  const configPath = path.join(dataDir, 'config.json');
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      port: 3099,
      max_concurrent_sessions: 5,
      max_queue_depth: 100,
      data_dir: dataDir,
      default_timeout_minutes: 60,
      log_level: 'error',
    })
  );
}

/**
 * Mock adapter that completes immediately with configurable exit codes.
 * Note: type is 'claude-code' so it can be found by the registry's default lookup.
 */
class MockAdapter implements AgentAdapter {
  readonly type = 'claude-code';
  readonly capabilities = new Set<AdapterCapability>(['automated', 'interactive']);
  readonly dependencies = [];

  private exitCodeMap = new Map<string, number>();
  private delayMap = new Map<string, number>();
  private exitCallbacks = new Map<string, (exitCode: number, signal?: string) => void>();

  /**
   * Set the exit code for a specific session (by task_id).
   */
  setExitCode(taskId: string, exitCode: number): void {
    this.exitCodeMap.set(taskId, exitCode);
  }

  /**
   * Set delay before exit for a specific session.
   */
  setDelay(taskId: string, delayMs: number): void {
    this.delayMap.set(taskId, delayMs);
  }

  /**
   * Manually trigger exit for a session.
   */
  triggerExit(taskId: string): void {
    const callback = this.exitCallbacks.get(taskId);
    const exitCode = this.exitCodeMap.get(taskId) ?? 0;
    if (callback) {
      callback(exitCode);
      this.exitCallbacks.delete(taskId);
    }
  }

  async start(sessionId: string, contract: WorkContract): Promise<SessionHandle> {
    // sessionId is the Dispatch-generated UUID (C1 fix)
    const worktreePath = contract.workspace ?? contract.repo;

    const handle: SessionHandle = {
      sessionId,
      pid: 12345 + Math.floor(Math.random() * 1000),
      worktreePath,
      onExit: (callback) => {
        this.exitCallbacks.set(sessionId, callback);

        // Auto-exit after delay if configured
        // Look up by sessionId first, then by task_id as fallback (for backward compat with tests)
        const delay = this.delayMap.get(sessionId) ?? this.delayMap.get(contract.task_id) ?? 10;
        const exitCode = this.exitCodeMap.get(sessionId) ?? this.exitCodeMap.get(contract.task_id) ?? 0;
        setTimeout(() => {
          if (this.exitCallbacks.has(sessionId)) {
            callback(exitCode);
            this.exitCallbacks.delete(sessionId);
          }
        }, delay);
      },
      onData: () => {},
      onStderr: () => {},
    };

    return handle;
  }

  async stop(sessionId: string): Promise<void> {
    const callback = this.exitCallbacks.get(sessionId);
    if (callback) {
      callback(143); // SIGTERM exit code
      this.exitCallbacks.delete(sessionId);
    }
  }

  getStatus(sessionId: string) {
    if (this.exitCallbacks.has(sessionId)) {
      return { status: 'running' as const, pid: 12345 };
    }
    return undefined;
  }

  async checkHealth(): Promise<HealthResult> {
    return {
      healthy: true,
      message: 'Mock adapter is ready',
      dependencies: [{ name: 'mock', available: true }],
    };
  }
}

// ============================================================================
// Test Suite
// ============================================================================

describe('Phase 1 E2E', () => {
  let tempDir: string;
  let testRepoPath: string;
  let db: DatabaseService;
  let sessionManager: SessionManager;
  let gitService: GitService;
  let adapter: MockAdapter;
  let registry: AdapterRegistry;
  let workQueueService: WorkQueueService;
  let configService: ConfigService;
  let app: Express;

  beforeEach(() => {
    // Reset singletons
    resetConfigService();
    resetGitService();

    // Create temp directory
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-test-'));
    testRepoPath = createTestRepo(tempDir);

    // Create config
    createTestConfig(tempDir);

    // Initialize services
    configService = new ConfigService(tempDir);
    const config = configService.load();

    const dbPath = path.join(config.data_dir!, 'dispatch.db');
    const migrationsDir = path.join(process.cwd(), 'migrations');
    db = new DatabaseService(dbPath, migrationsDir);
    db.runMigrations();

    gitService = new GitService(config.data_dir);
    sessionManager = new SessionManager(db, {
      commitAndPush: async () => ({ commitSha: 'abc123', branch: 'test' }),
      mergeToProjectBranch: async () => ({ branch: 'project/test', commitSha: 'def456' }),
      getDiffStat: () => ({ filesChanged: 1, insertions: 10, deletions: 2 }),
      getDiff: () => '--- a/file.txt\n+++ b/file.txt\n@@ -1 +1 @@\n-old\n+new',
      // Note: removeWorktree removed - cleanup is solely owned by WorktreeCleanupService
    });

    adapter = new MockAdapter();

    // Wrap adapter in a registry for WorkQueueService
    registry = new AdapterRegistry({
      requiredAdapters: ['claude-code'],
      defaultAdapterType: 'claude-code',
    });
    registry.register(adapter);

    workQueueService = new WorkQueueService(sessionManager, registry, gitService, db, configService);

    // Create Express app
    app = express();
    app.use(express.json());
    app.use('/work', createWorkRoutes({ workQueueService, sessionManager, db }));
    app.use('/health', createHealthRoutes({ registry, sessionManager, workQueueService }));
    app.use('/queue', createQueueRoutes({ workQueueService }));
  });

  afterEach(() => {
    // Close database
    db.close();

    // Clean up temp directory
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors
    }
  });

  // ==========================================================================
  // Happy Path Tests
  // ==========================================================================

  describe('Happy Path: Submit → Execute → Complete', () => {
    it('submits work and receives session ID', async () => {
      const contract: WorkContract = {
        task_id: 'test-task-1',
        mode: 'automated',
        kind: 'implement',
        repo: testRepoPath,
        input: { prompt: 'Create a README file' },
      };

      const response = await request(app).post('/work').send(contract).expect(202);

      expect(response.body).toHaveProperty('session_id');
      expect(typeof response.body.session_id).toBe('string');
      expect(response.body.session_id).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
      );
    });

    it('transitions status from queued → running → completed', async () => {
      // Set up a delay so we can catch intermediate states
      adapter.setDelay('test-task-2', 500);

      const contract: WorkContract = {
        task_id: 'test-task-2',
        mode: 'automated',
        kind: 'implement',
        repo: testRepoPath,
        input: { prompt: 'Create a README file' },
      };

      // Submit
      const submitResponse = await request(app).post('/work').send(contract).expect(202);
      const sessionId = submitResponse.body.session_id;

      // Small delay to let queue processing start
      await new Promise((resolve) => setTimeout(resolve, 50));

      // Check running status
      const runningResponse = await request(app).get(`/work/${sessionId}`).expect(200);
      expect(runningResponse.body.status).toBe('running');

      // Wait for completion
      await new Promise((resolve) => setTimeout(resolve, 600));

      // Check completed status
      const completedResponse = await request(app).get(`/work/${sessionId}`).expect(200);
      expect(completedResponse.body.status).toBe('completed');
    });

    it('returns exit code 0 with completed status', async () => {
      adapter.setExitCode('test-task-3', 0);

      const contract: WorkContract = {
        task_id: 'test-task-3',
        mode: 'automated',
        kind: 'implement',
        repo: testRepoPath,
        input: { prompt: 'Create a README file' },
      };

      const submitResponse = await request(app).post('/work').send(contract).expect(202);
      const sessionId = submitResponse.body.session_id;

      // Wait for completion
      await new Promise((resolve) => setTimeout(resolve, 100));

      const statusResponse = await request(app).get(`/work/${sessionId}`).expect(200);
      expect(statusResponse.body.status).toBe('completed');
      expect(statusResponse.body.exit_code).toBe(0);
    });

    it('persists session to SQLite after completion', async () => {
      const contract: WorkContract = {
        task_id: 'test-task-4',
        mode: 'automated',
        kind: 'implement',
        repo: testRepoPath,
        input: { prompt: 'Create a README file' },
      };

      const submitResponse = await request(app).post('/work').send(contract).expect(202);
      const sessionId = submitResponse.body.session_id;

      // Wait for completion
      await new Promise((resolve) => setTimeout(resolve, 100));

      // Verify in database
      const record = db.getSession(sessionId);
      expect(record).toBeDefined();
      expect(record!.id).toBe(sessionId);
      expect(record!.task_id).toBe('test-task-4');
      expect(record!.status).toBe('completed');
      expect(record!.completed_at).toBeTruthy();
    });
  });

  // ==========================================================================
  // Failure Tests
  // ==========================================================================

  describe('Failure Handling', () => {
    it('returns failed status with non-zero exit code', async () => {
      adapter.setExitCode('test-task-fail', 1);

      const contract: WorkContract = {
        task_id: 'test-task-fail',
        mode: 'automated',
        kind: 'implement',
        repo: testRepoPath,
        input: { prompt: 'Create a README file' },
      };

      const submitResponse = await request(app).post('/work').send(contract).expect(202);
      const sessionId = submitResponse.body.session_id;

      // Wait for completion
      await new Promise((resolve) => setTimeout(resolve, 100));

      const statusResponse = await request(app).get(`/work/${sessionId}`).expect(200);
      expect(statusResponse.body.status).toBe('failed');
      expect(statusResponse.body.exit_code).toBe(1);
      expect(statusResponse.body.error).toBeTruthy();
    });

    it('persists failed session with error message', async () => {
      adapter.setExitCode('test-task-fail-2', 127);

      const contract: WorkContract = {
        task_id: 'test-task-fail-2',
        mode: 'automated',
        kind: 'debug',
        repo: testRepoPath,
        input: { prompt: 'Fix the bug' },
      };

      const submitResponse = await request(app).post('/work').send(contract).expect(202);
      const sessionId = submitResponse.body.session_id;

      // Wait for completion
      await new Promise((resolve) => setTimeout(resolve, 100));

      // Verify in database
      const record = db.getSession(sessionId);
      expect(record).toBeDefined();
      expect(record!.status).toBe('failed');
      expect(record!.exit_code).toBe(127);
      expect(record!.error_message).toBeTruthy();
    });
  });

  // ==========================================================================
  // Validation Tests
  // ==========================================================================

  describe('Validation Errors', () => {
    it('returns 400 for missing task_id', async () => {
      const contract = {
        mode: 'automated',
        kind: 'implement',
        repo: testRepoPath,
        input: { prompt: 'Create a README file' },
      };

      const response = await request(app).post('/work').send(contract).expect(400);

      expect(response.body.error).toBe('validation_error');
      expect(response.body.details).toBeDefined();
    });

    it('returns 400 for missing input.prompt', async () => {
      const contract = {
        task_id: 'test-task-bad',
        mode: 'automated',
        kind: 'implement',
        repo: testRepoPath,
        input: {},
      };

      const response = await request(app).post('/work').send(contract).expect(400);

      expect(response.body.error).toBe('validation_error');
    });

    it('returns 400 for invalid mode', async () => {
      const contract = {
        task_id: 'test-task-bad-mode',
        mode: 'invalid-mode',
        kind: 'implement',
        repo: testRepoPath,
        input: { prompt: 'Test' },
      };

      const response = await request(app).post('/work').send(contract).expect(400);

      expect(response.body.error).toBe('validation_error');
    });

    it('returns 400 for invalid kind', async () => {
      const contract = {
        task_id: 'test-task-bad-kind',
        mode: 'automated',
        kind: 'invalid-kind',
        repo: testRepoPath,
        input: { prompt: 'Test' },
      };

      const response = await request(app).post('/work').send(contract).expect(400);

      expect(response.body.error).toBe('validation_error');
    });

    it('returns 400 for empty prompt', async () => {
      const contract = {
        task_id: 'test-task-empty-prompt',
        mode: 'automated',
        kind: 'implement',
        repo: testRepoPath,
        input: { prompt: '' },
      };

      const response = await request(app).post('/work').send(contract).expect(400);

      expect(response.body.error).toBe('validation_error');
    });
  });

  // ==========================================================================
  // Cancellation Tests
  // ==========================================================================

  describe('Session Cancellation', () => {
    it('cancels a running session', async () => {
      adapter.setDelay('test-task-cancel', 5000); // Long delay

      const contract: WorkContract = {
        task_id: 'test-task-cancel',
        mode: 'automated',
        kind: 'implement',
        repo: testRepoPath,
        input: { prompt: 'Long running task' },
      };

      const submitResponse = await request(app).post('/work').send(contract).expect(202);
      const sessionId = submitResponse.body.session_id;

      // Wait for it to start
      await new Promise((resolve) => setTimeout(resolve, 50));

      // Verify running
      const runningResponse = await request(app).get(`/work/${sessionId}`).expect(200);
      expect(runningResponse.body.status).toBe('running');

      // Cancel
      await request(app).delete(`/work/${sessionId}`).expect(200);

      // Small delay for state update
      await new Promise((resolve) => setTimeout(resolve, 50));

      // Verify cancelled in database (session removed from memory)
      const record = db.getSession(sessionId);
      expect(record).toBeDefined();
      expect(record!.status).toBe('cancelled');
    });

    it('returns 404 for non-existent session', async () => {
      const response = await request(app)
        .delete('/work/00000000-0000-0000-0000-000000000000')
        .expect(404);

      expect(response.body.error).toBe('not_found');
    });

    it('returns 400 when cancelling already completed session', async () => {
      const contract: WorkContract = {
        task_id: 'test-task-complete-cancel',
        mode: 'automated',
        kind: 'implement',
        repo: testRepoPath,
        input: { prompt: 'Quick task' },
      };

      const submitResponse = await request(app).post('/work').send(contract).expect(202);
      const sessionId = submitResponse.body.session_id;

      // Wait for completion
      await new Promise((resolve) => setTimeout(resolve, 100));

      // Try to cancel completed session
      const response = await request(app).delete(`/work/${sessionId}`).expect(400);

      expect(response.body.error).toBe('invalid_state');
    });
  });

  // ==========================================================================
  // Concurrency Tests
  // ==========================================================================

  describe('Concurrency Control', () => {
    it('enforces max_concurrent_sessions limit (5)', async () => {
      // Submit 7 tasks
      const tasks: WorkContract[] = [];
      for (let i = 0; i < 7; i++) {
        tasks.push({
          task_id: `concurrent-task-${i}`,
          mode: 'automated',
          kind: 'implement',
          repo: testRepoPath,
          input: { prompt: `Task ${i}` },
        });
        // Set long delay so they don't complete immediately
        adapter.setDelay(`concurrent-task-${i}`, 10000);
      }

      // Submit all tasks
      const sessionIds: string[] = [];
      for (const task of tasks) {
        const response = await request(app).post('/work').send(task).expect(202);
        sessionIds.push(response.body.session_id);
      }

      // Wait for queue processing
      await new Promise((resolve) => setTimeout(resolve, 200));

      // Count running vs queued
      let runningCount = 0;
      let queuedCount = 0;

      for (const sessionId of sessionIds) {
        const response = await request(app).get(`/work/${sessionId}`).expect(200);
        if (response.body.status === 'running') {
          runningCount++;
        } else if (response.body.status === 'queued') {
          queuedCount++;
        }
      }

      // Should have exactly 5 running, 2 queued
      expect(runningCount).toBe(5);
      expect(queuedCount).toBe(2);
    });

    it('starts queued tasks when running sessions complete', async () => {
      // Submit 6 tasks - first 5 should run immediately, 6th should wait
      // Use moderate delays to ensure tasks are still running when we check

      // All tasks complete after 200ms
      for (let i = 0; i < 6; i++) {
        adapter.setDelay(`slot-task-${i}`, 200);
      }

      const tasks: WorkContract[] = [];
      for (let i = 0; i < 6; i++) {
        tasks.push({
          task_id: `slot-task-${i}`,
          mode: 'automated',
          kind: 'implement',
          repo: testRepoPath,
          input: { prompt: `Task ${i}` },
        });
      }

      // Submit all
      const sessionIds: string[] = [];
      for (const task of tasks) {
        const response = await request(app).post('/work').send(task).expect(202);
        sessionIds.push(response.body.session_id);
      }

      // Wait for all tasks to complete (first 5 + queue processing + 6th)
      // 200ms delay + queue processing overhead
      await new Promise((resolve) => setTimeout(resolve, 500));

      // All 6 sessions should eventually complete (proving queue processed the 6th)
      let completedCount = 0;
      for (const sessionId of sessionIds) {
        const response = await request(app).get(`/work/${sessionId}`).expect(200);
        if (response.body.status === 'completed') {
          completedCount++;
        }
      }

      // All 6 should have completed, proving the queue picked up the 6th task
      expect(completedCount).toBe(6);
    });
  });

  // ==========================================================================
  // Health Endpoint Tests
  // ==========================================================================

  describe('Health Endpoint', () => {
    it('returns healthy status with adapter info', async () => {
      const response = await request(app).get('/health').expect(200);

      expect(response.body.status).toBe('healthy');
      expect(response.body.adapters).toBeDefined();
      expect(response.body.adapters['claude-code']).toBeDefined();
      expect(response.body.adapters['claude-code'].healthy).toBe(true);
    });

    it('includes queue depth in health response', async () => {
      // Submit a task that won't complete immediately
      adapter.setDelay('health-test', 10000);
      await request(app)
        .post('/work')
        .send({
          task_id: 'health-test',
          mode: 'automated',
          kind: 'implement',
          repo: testRepoPath,
          input: { prompt: 'Test' },
        })
        .expect(202);

      await new Promise((resolve) => setTimeout(resolve, 50));

      const response = await request(app).get('/health').expect(200);

      expect(response.body.sessions).toBeDefined();
      expect(typeof response.body.sessions.active).toBe('number');
    });
  });

  // ==========================================================================
  // Queue Endpoint Tests
  // ==========================================================================

  describe('Queue Endpoint', () => {
    it('returns queue status', async () => {
      const response = await request(app).get('/queue').expect(200);

      expect(response.body).toHaveProperty('depth');
      expect(response.body).toHaveProperty('paused');
      expect(typeof response.body.depth).toBe('number');
      expect(typeof response.body.paused).toBe('boolean');
    });

    it('shows pending items in queue', async () => {
      // Fill up concurrent slots first
      for (let i = 0; i < 5; i++) {
        adapter.setDelay(`filler-${i}`, 10000);
        await request(app)
          .post('/work')
          .send({
            task_id: `filler-${i}`,
            mode: 'automated',
            kind: 'implement',
            repo: testRepoPath,
            input: { prompt: 'Filler' },
          })
          .expect(202);
      }

      // Add one more that will be queued
      adapter.setDelay('queued-item', 10000);
      await request(app)
        .post('/work')
        .send({
          task_id: 'queued-item',
          mode: 'automated',
          kind: 'implement',
          repo: testRepoPath,
          input: { prompt: 'Queued' },
        })
        .expect(202);

      await new Promise((resolve) => setTimeout(resolve, 100));

      const response = await request(app).get('/queue').expect(200);

      expect(response.body.depth).toBeGreaterThan(0);
    });
  });

  // ==========================================================================
  // SQLite Verification
  // ==========================================================================

  describe('SQLite Persistence', () => {
    it('persists all session fields correctly', async () => {
      const contract: WorkContract = {
        task_id: 'db-verify-task',
        project_id: 'test-project',
        mode: 'automated',
        kind: 'implement',
        repo: testRepoPath,
        input: {
          prompt: 'Create a file',
          jira: 'https://jira.example.com/browse/PROJ-123',
          context: ['Context item 1'],
        },
        constraints: {
          timeout_minutes: 30,
        },
        acceptance: {
          requirements: ['File should exist'],
          tests: ['test -f file.txt'],
        },
      };

      const submitResponse = await request(app).post('/work').send(contract).expect(202);
      const sessionId = submitResponse.body.session_id;

      // Wait for completion
      await new Promise((resolve) => setTimeout(resolve, 100));

      // Verify all fields in database
      const record = db.getSession(sessionId);
      expect(record).toBeDefined();
      expect(record!.task_id).toBe('db-verify-task');
      expect(record!.project_id).toBe('test-project');
      expect(record!.mode).toBe('automated');
      expect(record!.kind).toBe('implement');
      expect(record!.repo).toBe(testRepoPath);

      // Verify JSON fields
      const input = JSON.parse(record!.input_json);
      expect(input.prompt).toBe('Create a file');
      expect(input.jira).toBe('https://jira.example.com/browse/PROJ-123');
      expect(input.context).toEqual(['Context item 1']);

      const constraints = JSON.parse(record!.constraints_json!);
      expect(constraints.timeout_minutes).toBe(30);

      const acceptance = JSON.parse(record!.acceptance_json!);
      expect(acceptance.requirements).toEqual(['File should exist']);
      expect(acceptance.tests).toEqual(['test -f file.txt']);
    });

    it('allows querying completed sessions from database', async () => {
      // Create and complete a session
      const contract: WorkContract = {
        task_id: 'query-test-task',
        mode: 'automated',
        kind: 'doc',
        repo: testRepoPath,
        input: { prompt: 'Write docs' },
      };

      const submitResponse = await request(app).post('/work').send(contract).expect(202);
      const sessionId = submitResponse.body.session_id;

      // Wait for completion
      await new Promise((resolve) => setTimeout(resolve, 100));

      // Query via API (should work even after session is removed from memory)
      const statusResponse = await request(app).get(`/work/${sessionId}`).expect(200);
      expect(statusResponse.body.id).toBe(sessionId);
      expect(statusResponse.body.status).toBe('completed');

      // Query via database directly
      const sessions = db.listSessionsByStatus('completed');
      const session = sessions.find((s) => s.id === sessionId);
      expect(session).toBeDefined();
    });
  });

  // ==========================================================================
  // Project Serialization Tests
  // ==========================================================================

  describe('Project Serialization', () => {
    it('runs only one session per project at a time', async () => {
      // Submit two tasks with same project_id
      adapter.setDelay('proj-task-1', 5000);
      adapter.setDelay('proj-task-2', 5000);

      const submitResponse1 = await request(app)
        .post('/work')
        .send({
          task_id: 'proj-task-1',
          project_id: 'same-project',
          mode: 'automated',
          kind: 'implement',
          repo: testRepoPath,
          input: { prompt: 'Task 1' },
        })
        .expect(202);

      const submitResponse2 = await request(app)
        .post('/work')
        .send({
          task_id: 'proj-task-2',
          project_id: 'same-project',
          mode: 'automated',
          kind: 'implement',
          repo: testRepoPath,
          input: { prompt: 'Task 2' },
        })
        .expect(202);

      // Wait for processing
      await new Promise((resolve) => setTimeout(resolve, 100));

      // First should be running, second should be queued
      const status1 = await request(app).get(`/work/${submitResponse1.body.session_id}`).expect(200);
      const status2 = await request(app).get(`/work/${submitResponse2.body.session_id}`).expect(200);

      expect(status1.body.status).toBe('running');
      expect(status2.body.status).toBe('queued');
    });

    it('runs sessions from different projects in parallel', async () => {
      adapter.setDelay('diff-proj-task-1', 5000);
      adapter.setDelay('diff-proj-task-2', 5000);

      const submitResponse1 = await request(app)
        .post('/work')
        .send({
          task_id: 'diff-proj-task-1',
          project_id: 'project-a',
          mode: 'automated',
          kind: 'implement',
          repo: testRepoPath,
          input: { prompt: 'Task 1' },
        })
        .expect(202);

      const submitResponse2 = await request(app)
        .post('/work')
        .send({
          task_id: 'diff-proj-task-2',
          project_id: 'project-b',
          mode: 'automated',
          kind: 'implement',
          repo: testRepoPath,
          input: { prompt: 'Task 2' },
        })
        .expect(202);

      // Wait for processing
      await new Promise((resolve) => setTimeout(resolve, 100));

      // Both should be running
      const status1 = await request(app).get(`/work/${submitResponse1.body.session_id}`).expect(200);
      const status2 = await request(app).get(`/work/${submitResponse2.body.session_id}`).expect(200);

      expect(status1.body.status).toBe('running');
      expect(status2.body.status).toBe('running');
    });
  });
});
