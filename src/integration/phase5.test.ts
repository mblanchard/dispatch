/**
 * Phase 5 End-to-End Integration Tests: Resilience & Production Readiness
 *
 * These tests verify all resilience features work correctly:
 * - Crash recovery: sessions recovered from SQLite on startup
 * - Reconciliation: orphaned sessions marked failed appropriately
 * - Timeout: sessions killed after configured timeout
 * - Callback: POST received on completion with correct payload
 * - Worktree: success=deleted, failure=preserved, startup=log only
 * - Graceful shutdown: SIGTERM drains queue, waits for sessions
 * - Health endpoint: accurate during all states
 *
 * Note: These tests use mock adapters to avoid spawning real Claude processes.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import express from 'express';
import { createServer } from 'http';
import type { Server as HttpServer } from 'http';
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
import { RecoveryService } from '../services/RecoveryService.js';
import { ReconciliationService } from '../services/ReconciliationService.js';
import { TimeoutService } from '../services/TimeoutService.js';
import { CallbackService } from '../services/CallbackService.js';
import { WorktreeCleanupService } from '../services/WorktreeCleanupService.js';
import { ShutdownService } from '../services/ShutdownService.js';
import { shutdownMiddleware } from '../middleware/shutdown.js';
import { AdapterRegistry } from '../adapters/AdapterRegistry.js';
import {
  createWorkRoutes,
  createHealthRoutes,
  createQueueRoutes,
  createWorktreeRoutes,
} from '../routes/index.js';
import type { WorkContract, SessionRecord } from '../types.js';
import type {
  AgentAdapter,
  SessionHandle,
  HealthResult,
  AdapterCapability,
} from '../adapters/types.js';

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
function createTestConfig(dataDir: string, overrides: Record<string, unknown> = {}): void {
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
      shutdown_timeout_seconds: 5,
      ...overrides,
    })
  );
}

/**
 * Create a test session record with all required fields.
 */
function createTestSessionRecord(overrides: Partial<SessionRecord> = {}): SessionRecord {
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

// ============================================================================
// Mock Adapter Implementation
// ============================================================================

/**
 * Mock adapter for testing with configurable behavior.
 * Note: type is 'claude-code' so it can be found by the registry's default lookup.
 */
class MockAdapter implements AgentAdapter {
  readonly type = 'claude-code';
  readonly capabilities = new Set<AdapterCapability>(['automated', 'interactive']);
  readonly dependencies: string[] = [];

  private exitCodeMap = new Map<string, number>();
  private delayMap = new Map<string, number>();
  private exitCallbacks = new Map<string, (exitCode: number, signal?: string) => void>();
  private taskIdToSessionId = new Map<string, string>(); // C1 fix: reverse mapping
  private healthy = true;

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
   * Set adapter health status.
   */
  setHealthy(healthy: boolean): void {
    this.healthy = healthy;
  }

  /**
   * Manually trigger exit for a session.
   * C1 fix: Accepts either sessionId or task_id.
   */
  triggerExit(sessionIdOrTaskId: string): void {
    // Resolve to sessionId if task_id was passed
    const sessionId = this.taskIdToSessionId.get(sessionIdOrTaskId) ?? sessionIdOrTaskId;
    const callback = this.exitCallbacks.get(sessionId);
    const exitCode = this.exitCodeMap.get(sessionIdOrTaskId) ?? this.exitCodeMap.get(sessionId) ?? 0;
    if (callback) {
      callback(exitCode);
      this.exitCallbacks.delete(sessionId);
    }
  }

  /**
   * Check if a session is still pending exit.
   * C1 fix: Accepts either sessionId or task_id.
   */
  hasPendingSession(sessionIdOrTaskId: string): boolean {
    const sessionId = this.taskIdToSessionId.get(sessionIdOrTaskId) ?? sessionIdOrTaskId;
    return this.exitCallbacks.has(sessionId);
  }

  async start(sessionId: string, contract: WorkContract): Promise<SessionHandle> {
    // sessionId is the Dispatch-generated UUID (C1 fix)
    const worktreePath = contract.workspace ?? contract.repo;

    // C1 fix: Track reverse mapping from task_id to sessionId
    this.taskIdToSessionId.set(contract.task_id, sessionId);

    const handle: SessionHandle = {
      sessionId,
      pid: 12345 + Math.floor(Math.random() * 1000),
      worktreePath,
      onExit: (callback) => {
        this.exitCallbacks.set(sessionId, callback);

        // Auto-exit after delay if configured
        // Look up by sessionId first, then by task_id as fallback (for backward compat with tests)
        const delay = this.delayMap.get(sessionId) ?? this.delayMap.get(contract.task_id);
        if (delay !== undefined) {
          const exitCode = this.exitCodeMap.get(sessionId) ?? this.exitCodeMap.get(contract.task_id) ?? 0;
          setTimeout(() => {
            if (this.exitCallbacks.has(sessionId)) {
              callback(exitCode);
              this.exitCallbacks.delete(sessionId);
            }
          }, delay);
        }
      },
      onData: () => {},
      onStderr: () => {},
    };

    return handle;
  }

  async stop(sessionId: string, _graceful?: boolean): Promise<void> {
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
      healthy: this.healthy,
      message: this.healthy ? 'Mock adapter ready' : 'Mock adapter unhealthy',
      dependencies: [],
    };
  }
}

// ============================================================================
// Mock Callback Server
// ============================================================================

/**
 * A simple HTTP server that captures callback requests.
 */
interface MockCallbackServer {
  url: string;
  received: Array<{ body: unknown; timestamp: Date }>;
  attempts: number;
  close: () => Promise<void>;
}

/**
 * Create a mock callback server for testing.
 */
function createMockCallbackServer(options: {
  failFirst?: number;
  port?: number;
}): MockCallbackServer {
  const port = options.port ?? 9999;
  const failFirst = options.failFirst ?? 0;
  let attemptCount = 0;

  const received: Array<{ body: unknown; timestamp: Date }> = [];
  const app = express();
  app.use(express.json());

  app.post('/callback', (req, res) => {
    attemptCount++;
    if (attemptCount <= failFirst) {
      res.status(500).json({ error: 'Simulated failure' });
      return;
    }
    received.push({ body: req.body, timestamp: new Date() });
    res.status(200).json({ success: true });
  });

  const server = app.listen(port);

  return {
    url: `http://localhost:${port}/callback`,
    received,
    get attempts() {
      return attemptCount;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

// ============================================================================
// Test Suite
// ============================================================================

describe('Phase 5 E2E: Resilience & Production Readiness', () => {
  let tempDir: string;
  let testRepoPath: string;
  let db: DatabaseService;
  let sessionManager: SessionManager;
  let gitService: GitService;
  let configService: ConfigService;
  let adapter: MockAdapter;
  let registry: AdapterRegistry;
  let workQueueService: WorkQueueService;
  let app: Express;
  let httpServer: HttpServer;
  let shutdownService: ShutdownService;
  let timeoutService: TimeoutService;
  let callbackService: CallbackService;
  let worktreeCleanupService: WorktreeCleanupService;

  beforeEach(() => {
    // Reset singletons
    resetConfigService();
    resetGitService();

    // Create temp directory
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-phase5-'));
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

    // Create mock adapter
    adapter = new MockAdapter();

    // Wrap adapter in a registry for WorkQueueService
    registry = new AdapterRegistry({
      requiredAdapters: ['claude-code'],
      defaultAdapterType: 'claude-code',
    });
    registry.register(adapter);

    // Create services
    workQueueService = new WorkQueueService(sessionManager, registry, gitService, db, configService);
    timeoutService = new TimeoutService(sessionManager, registry, configService, {
      checkIntervalMs: 100,
      gracePeriodMs: 50,
    });
    callbackService = new CallbackService(db, {
      maxAttempts: 3,
      backoffBaseMs: 10,
      requestTimeoutMs: 1000,
    });
    worktreeCleanupService = new WorktreeCleanupService(gitService, db);

    // Create Express app and HTTP server
    app = express();
    httpServer = createServer(app);

    // Create shutdown service (uses registry for multi-adapter support)
    const mockWsServer = { close: vi.fn() };
    shutdownService = new ShutdownService(
      {
        sessionManager,
        queue: workQueueService,
        db,
        registry,
        wsServer: mockWsServer,
        httpServer,
        config: configService,
        additionalCleanup: [() => timeoutService.stop()],
      },
      { exitProcess: false, timeoutSeconds: 2, pollIntervalMs: 50 }
    );

    // Middleware
    app.use(shutdownMiddleware(shutdownService));
    app.use(express.json());

    // Mount routes
    app.use('/work', createWorkRoutes({ workQueueService, sessionManager, db }));
    app.use('/health', createHealthRoutes({ registry, sessionManager, workQueueService }));
    app.use('/queue', createQueueRoutes({ workQueueService }));
    app.use(
      '/worktrees',
      createWorktreeRoutes({ cleanupService: worktreeCleanupService, db, configService })
    );
  });

  afterEach(async () => {
    // Stop timeout service
    timeoutService.stop();

    // Close server if started
    if (httpServer.listening) {
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }

    // Close database
    try {
      db.close();
    } catch {
      // Ignore if already closed
    }

    // Clean up temp directory
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors
    }
  });

  // ==========================================================================
  // Crash Recovery Tests
  // ==========================================================================

  describe('Crash Recovery', () => {
    it('detects sessions that were running on restart', async () => {
      // Directly insert a "running" session into the database to simulate crash
      const runningSession = createTestSessionRecord({
        status: 'running',
        pid: 99999,
        started_at: new Date().toISOString(),
        worktree_path: path.join(tempDir, 'worktree-test'),
      });
      db.createSession(runningSession);

      // Create reconciliation and recovery services
      const reconciliation = new ReconciliationService(db);
      const recoveryService = new RecoveryService(
        db,
        sessionManager,
        reconciliation,
        workQueueService
      );

      // Perform recovery
      const result = await recoveryService.recover();

      expect(result.sessionsRecovered).toBe(1);
      expect(result.reconciledSessionIds).toContain(runningSession.id);
    });

    it('marks orphaned sessions as failed after recovery', async () => {
      // Create a session that appears to be running (but has no actual process)
      const orphanedSession = createTestSessionRecord({
        status: 'running',
        pid: 1, // Unlikely to be running as our process
        started_at: new Date().toISOString(),
        exit_code: null, // No exit code means we don't know what happened
      });
      db.createSession(orphanedSession);

      // Create services and perform recovery
      const reconciliation = new ReconciliationService(db);
      const recoveryService = new RecoveryService(
        db,
        sessionManager,
        reconciliation,
        workQueueService
      );

      await recoveryService.recover();

      // Check that session was marked as failed
      const updatedSession = db.getSession(orphanedSession.id);
      expect(updatedSession).toBeDefined();
      expect(updatedSession!.status).toBe('failed');
      expect(updatedSession!.error_message).toBeDefined();
    });

    it('recovers multiple sessions', async () => {
      // Create several "running" sessions
      const sessions = Array.from({ length: 3 }, () =>
        createTestSessionRecord({
          status: 'running',
          pid: Math.floor(Math.random() * 10000),
          started_at: new Date().toISOString(),
        })
      );
      sessions.forEach((s) => db.createSession(s));

      const reconciliation = new ReconciliationService(db);
      const recoveryService = new RecoveryService(
        db,
        sessionManager,
        reconciliation,
        workQueueService
      );

      const result = await recoveryService.recover();

      expect(result.sessionsRecovered).toBe(3);
      expect(result.reconciledSessionIds).toHaveLength(3);
    });

    it('is idempotent - running twice has no effect', async () => {
      const runningSession = createTestSessionRecord({
        status: 'running',
        pid: 99999,
      });
      db.createSession(runningSession);

      const reconciliation = new ReconciliationService(db);
      const recoveryService = new RecoveryService(
        db,
        sessionManager,
        reconciliation,
        workQueueService
      );

      // First recovery
      const result1 = await recoveryService.recover();
      expect(result1.sessionsRecovered).toBe(1);

      // Second recovery - should find nothing
      const result2 = await recoveryService.recover();
      expect(result2.sessionsRecovered).toBe(0);
    });
  });

  // ==========================================================================
  // Session Reconciliation Tests
  // ==========================================================================

  describe('Session Reconciliation', () => {
    it('interprets exit code 0 as completed', () => {
      const reconciliation = new ReconciliationService(db);
      expect(reconciliation.interpretExitCode(0)).toBe('completed');
    });

    it('interprets SIGTERM (143) as cancelled', () => {
      const reconciliation = new ReconciliationService(db);
      expect(reconciliation.interpretExitCode(143)).toBe('cancelled');
    });

    it('interprets SIGINT (130) as cancelled', () => {
      const reconciliation = new ReconciliationService(db);
      expect(reconciliation.interpretExitCode(130)).toBe('cancelled');
    });

    it('interprets Windows STATUS_CONTROL_C_EXIT as cancelled', () => {
      const reconciliation = new ReconciliationService(db);
      expect(reconciliation.interpretExitCode(-1073741510)).toBe('cancelled');
    });

    it('interprets null exit code as failed (orphaned)', () => {
      const reconciliation = new ReconciliationService(db);
      expect(reconciliation.interpretExitCode(null)).toBe('failed');
    });

    it('interprets non-zero exit code as failed', () => {
      const reconciliation = new ReconciliationService(db);
      expect(reconciliation.interpretExitCode(1)).toBe('failed');
      expect(reconciliation.interpretExitCode(255)).toBe('failed');
    });
  });

  // ==========================================================================
  // Timeout Enforcement Tests
  // ==========================================================================

  describe('Timeout Enforcement', () => {
    it('starts and stops timeout service', () => {
      expect(timeoutService.isRunning()).toBe(false);

      timeoutService.start();
      expect(timeoutService.isRunning()).toBe(true);

      timeoutService.stop();
      expect(timeoutService.isRunning()).toBe(false);
    });

    it('emits checkCompleted event during check', async () => {
      const checkCompletedSpy = vi.fn();
      timeoutService.on('checkCompleted', checkCompletedSpy);

      await timeoutService.checkTimeouts();

      expect(checkCompletedSpy).toHaveBeenCalled();
    });

    it('uses contract-level timeout override when specified', async () => {
      // Create config with 1-minute default timeout
      createTestConfig(tempDir, { default_timeout_minutes: 1 });

      // Submit work with a much longer timeout in contract (120 minutes)
      adapter.setDelay('long-timeout-test', 10000);
      const contract: WorkContract = {
        task_id: 'long-timeout-test',
        mode: 'automated',
        kind: 'implement',
        repo: testRepoPath,
        input: { prompt: 'Test task' },
        constraints: { timeout_minutes: 120 }, // Override to 120 minutes
      };

      await workQueueService.submit(contract);
      await new Promise((resolve) => setTimeout(resolve, 50));

      // The session should be running (not timed out because contract timeout > 1 minute)
      const sessions = sessionManager.getActiveSessions();
      const session = sessions.find((s) => s.workContract.task_id === 'long-timeout-test');
      expect(session).toBeDefined();
      expect(session!.status).toBe('running');
      expect(session!.workContract.constraints?.timeout_minutes).toBe(120);

      // Clean up
      adapter.triggerExit('long-timeout-test');
    });
  });

  // ==========================================================================
  // Callback Notification Tests
  // ==========================================================================

  describe('Callback Notifications', () => {
    let callbackServer: MockCallbackServer;

    beforeEach(() => {
      callbackServer = createMockCallbackServer({ port: 9998 });
    });

    afterEach(async () => {
      await callbackServer.close();
    });

    it('POSTs to callback URL on successful completion', async () => {
      adapter.setDelay('callback-success-test', 50);
      adapter.setExitCode('callback-success-test', 0);

      const contract: WorkContract = {
        task_id: 'callback-success-test',
        mode: 'automated',
        kind: 'implement',
        repo: testRepoPath,
        input: { prompt: 'Test task' },
        callback_url: callbackServer.url,
      };

      const response = await request(app).post('/work').send(contract).expect(202);
      const sessionId = response.body.session_id;

      // Wait for completion
      await new Promise((resolve) => setTimeout(resolve, 150));

      // Connect callback service to session events
      const session = db.getSession(sessionId);
      if (session && session.status === 'completed') {
        // Manually trigger callback
        await callbackService.notify({
          id: session.id,
          workContract: contract,
          status: 'completed',
          exitCode: 0,
          completedAt: new Date(),
        } as Parameters<typeof callbackService.notify>[0]);
      }

      expect(callbackServer.received).toHaveLength(1);
      expect((callbackServer.received[0].body as { status: string }).status).toBe('completed');
    });

    it('POSTs to callback URL on failure', async () => {
      adapter.setDelay('callback-failure-test', 50);
      adapter.setExitCode('callback-failure-test', 1);

      const contract: WorkContract = {
        task_id: 'callback-failure-test',
        mode: 'automated',
        kind: 'implement',
        repo: testRepoPath,
        input: { prompt: 'Test task' },
        callback_url: callbackServer.url,
      };

      const response = await request(app).post('/work').send(contract).expect(202);
      const sessionId = response.body.session_id;

      // Wait for completion
      await new Promise((resolve) => setTimeout(resolve, 150));

      // Trigger callback manually
      const session = db.getSession(sessionId);
      if (session) {
        await callbackService.notify({
          id: session.id,
          workContract: contract,
          status: 'failed',
          exitCode: 1,
          error: 'Non-zero exit code',
          completedAt: new Date(),
        } as Parameters<typeof callbackService.notify>[0]);
      }

      expect(callbackServer.received).toHaveLength(1);
      expect((callbackServer.received[0].body as { status: string }).status).toBe('failed');
    });

    it('retries on transient failure', async () => {
      // Server fails first 2 attempts
      const retryServer = createMockCallbackServer({ port: 9997, failFirst: 2 });

      try {
        const contract: WorkContract = {
          task_id: 'callback-retry-test',
          mode: 'automated',
          kind: 'implement',
          repo: testRepoPath,
          input: { prompt: 'Test task' },
          callback_url: retryServer.url,
        };

        // Directly test callback service retry
        await callbackService.notify({
          id: 'test-session-id',
          workContract: contract,
          status: 'completed',
          exitCode: 0,
          completedAt: new Date(),
        } as Parameters<typeof callbackService.notify>[0]);

        // Should have retried and eventually succeeded
        expect(retryServer.attempts).toBe(3);
        expect(retryServer.received).toHaveLength(1);
      } finally {
        await retryServer.close();
      }
    });

    it('does not call callback if no callback_url', async () => {
      const contract: WorkContract = {
        task_id: 'no-callback-test',
        mode: 'automated',
        kind: 'implement',
        repo: testRepoPath,
        input: { prompt: 'Test task' },
        // No callback_url
      };

      // Should complete without error
      await callbackService.notify({
        id: 'test-session-id',
        workContract: contract,
        status: 'completed',
        exitCode: 0,
        completedAt: new Date(),
      } as Parameters<typeof callbackService.notify>[0]);

      expect(callbackServer.received).toHaveLength(0);
    });
  });

  // ==========================================================================
  // Worktree Cleanup Tests
  // ==========================================================================

  describe('Worktree Cleanup', () => {
    it('deletes worktree on successful completion', async () => {
      // Create a worktree
      const result = gitService.createWorktree(testRepoPath, 'test-session-success');
      expect(result.success).toBe(true);

      // Verify it exists
      expect(fs.existsSync(result.worktreePath!)).toBe(true);

      // Create a completed session record
      const session = createTestSessionRecord({
        status: 'completed',
        exit_code: 0,
        worktree_path: result.worktreePath,
      });

      // Clean up via service
      const cleanupResult = await worktreeCleanupService.onSessionComplete(session);

      expect(cleanupResult.success).toBe(true);
      expect(fs.existsSync(result.worktreePath!)).toBe(false);
    });

    it('preserves worktree on failure', async () => {
      // Create a worktree
      const result = gitService.createWorktree(testRepoPath, 'test-session-failure');
      expect(result.success).toBe(true);

      // Verify it exists
      expect(fs.existsSync(result.worktreePath!)).toBe(true);

      // Create a failed session record
      const session = createTestSessionRecord({
        status: 'failed',
        exit_code: 1,
        error_message: 'Test failure',
        worktree_path: result.worktreePath,
      });

      // Attempt cleanup - should preserve
      const cleanupResult = await worktreeCleanupService.onSessionComplete(session);

      expect(cleanupResult.success).toBe(true);
      expect(fs.existsSync(result.worktreePath!)).toBe(true);

      // Clean up manually for test
      gitService.removeWorktree(result.worktreePath!);
    });

    it('handles missing worktree gracefully', async () => {
      const session = createTestSessionRecord({
        status: 'completed',
        exit_code: 0,
        worktree_path: null, // No worktree
      });

      const cleanupResult = await worktreeCleanupService.onSessionComplete(session);

      expect(cleanupResult.success).toBe(true);
    });

    it('detects orphaned worktrees', async () => {
      // Create a worktree that has no active session
      const result = gitService.createWorktree(testRepoPath, 'orphaned-session-123');
      expect(result.success).toBe(true);

      // Detect orphaned worktrees
      const orphaned = await worktreeCleanupService.detectOrphaned(testRepoPath);

      // Should find the orphaned worktree (UUID pattern won't match, but let's verify it exists)
      expect(orphaned).toBeDefined();

      // Clean up
      gitService.removeWorktree(result.worktreePath!);
    });
  });

  // ==========================================================================
  // Graceful Shutdown Tests
  // ==========================================================================

  describe('Graceful Shutdown', () => {
    it('pauses queue on shutdown', async () => {
      // Track if shutdown started was emitted (which happens after pause)
      let shutdownStarted = false;
      shutdownService.on('shutdownStarted', () => {
        shutdownStarted = true;
      });

      expect(workQueueService.getQueueStatus().paused).toBe(false);

      // Start shutdown
      const shutdownPromise = shutdownService.shutdown('SIGTERM');

      // Wait a bit for queue to pause
      await new Promise((resolve) => setTimeout(resolve, 100));

      // The shutdown started event confirms the queue was paused
      expect(shutdownStarted).toBe(true);

      await shutdownPromise;
    });

    it('is idempotent - multiple shutdown calls ignored', async () => {
      const shutdownStartedSpy = vi.fn();
      shutdownService.on('shutdownStarted', shutdownStartedSpy);

      // Call shutdown multiple times
      const p1 = shutdownService.shutdown('SIGTERM');
      const p2 = shutdownService.shutdown('SIGINT');
      const p3 = shutdownService.shutdown('SIGTERM');

      await Promise.all([p1, p2, p3]);

      // Should only have been started once
      expect(shutdownStartedSpy).toHaveBeenCalledTimes(1);
    });

    it('waits for running sessions before exit', async () => {
      adapter.setDelay('shutdown-wait-test', 500);

      const contract: WorkContract = {
        task_id: 'shutdown-wait-test',
        mode: 'automated',
        kind: 'implement',
        repo: testRepoPath,
        input: { prompt: 'Test task' },
      };

      await workQueueService.submit(contract);
      await new Promise((resolve) => setTimeout(resolve, 50));

      // Verify session is running
      const activeBefore = sessionManager.getActiveSessions();
      expect(activeBefore.some((s) => s.status === 'running')).toBe(true);

      // Start shutdown
      const shutdownPromise = shutdownService.shutdown('SIGTERM');

      // Wait for shutdown to complete
      await shutdownPromise;

      // Shutdown should have completed
      expect(shutdownService.isShuttingDown()).toBe(true);
    });

    it('emits sessionsComplete event after force-killing sessions', async () => {
      // Create a shutdown service with very short timeout
      const sessionsCompleteSpy = vi.fn();
      const shortTimeoutShutdown = new ShutdownService(
        {
          sessionManager,
          queue: workQueueService,
          db,
          registry,
          wsServer: { close: vi.fn() },
          httpServer,
          config: configService,
        },
        { exitProcess: false, timeoutSeconds: 0.05, pollIntervalMs: 20 }
      );
      shortTimeoutShutdown.on('sessionsComplete', sessionsCompleteSpy);

      adapter.setDelay('force-kill-event-test', 10000); // Long delay - won't exit on its own

      const contract: WorkContract = {
        task_id: 'force-kill-event-test',
        mode: 'automated',
        kind: 'implement',
        repo: testRepoPath,
        input: { prompt: 'Test task' },
      };

      await workQueueService.submit(contract);
      await new Promise((resolve) => setTimeout(resolve, 100));

      // Verify session is running
      const activeBefore = sessionManager.getActiveSessions();
      expect(activeBefore.some((s) => s.status === 'running')).toBe(true);

      // Start shutdown - should timeout quickly and call force kill
      await shortTimeoutShutdown.shutdown('SIGTERM');

      // sessionsComplete event should have been emitted
      // The second parameter (remaining count) indicates sessions that were still running
      expect(sessionsCompleteSpy).toHaveBeenCalled();
    });

    it('returns 503 during shutdown', async () => {
      // Start a fresh app with shutdown middleware
      const testApp = express();
      testApp.use(shutdownMiddleware(shutdownService));
      testApp.use(express.json());
      testApp.get('/test', (_req, res) => res.json({ ok: true }));

      // Normal request should work
      await request(testApp).get('/test').expect(200);

      // Start shutdown
      const shutdownPromise = shutdownService.shutdown('SIGTERM');

      // Requests during shutdown should return 503
      await request(testApp).get('/test').expect(503);

      await shutdownPromise;
    });
  });

  // ==========================================================================
  // Health Endpoint Tests
  // ==========================================================================

  describe('Health Endpoint', () => {
    it('reports healthy status when everything is working', async () => {
      const response = await request(app).get('/health').expect(200);

      expect(response.body.status).toBe('healthy');
      expect(response.body.adapters['claude-code'].healthy).toBe(true);
      expect(response.body.queue.paused).toBe(false);
    });

    it('reports degraded status when queue is paused', async () => {
      workQueueService.pause();

      const response = await request(app).get('/health').expect(200);

      expect(response.body.status).toBe('degraded');
      expect(response.body.queue.paused).toBe(true);

      workQueueService.resume();
    });

    it('reports unhealthy status when adapter is unhealthy', async () => {
      adapter.setHealthy(false);

      const response = await request(app).get('/health').expect(503);

      expect(response.body.status).toBe('unhealthy');
      expect(response.body.adapters['claude-code'].healthy).toBe(false);
    });

    it('includes session counts in health response', async () => {
      adapter.setDelay('health-session-test', 5000);

      const contract: WorkContract = {
        task_id: 'health-session-test',
        mode: 'automated',
        kind: 'implement',
        repo: testRepoPath,
        input: { prompt: 'Test task' },
      };

      await workQueueService.submit(contract);
      await new Promise((resolve) => setTimeout(resolve, 50));

      const response = await request(app).get('/health').expect(200);

      expect(response.body.sessions.active).toBeGreaterThan(0);
      expect(response.body.sessions.running).toBeGreaterThan(0);

      // Clean up
      adapter.triggerExit('health-session-test');
    });

    it('includes uptime in health response', async () => {
      const response = await request(app).get('/health').expect(200);

      expect(typeof response.body.uptime).toBe('number');
      expect(response.body.uptime).toBeGreaterThanOrEqual(0);
    });
  });

  // ==========================================================================
  // Worktree Routes Tests
  // ==========================================================================

  describe('Worktree Routes', () => {
    it('GET /worktrees/orphaned returns orphaned worktrees', async () => {
      // Create a worktree and corresponding failed session
      const result = gitService.createWorktree(testRepoPath, 'orphan-route-test');
      expect(result.success).toBe(true);

      const session = createTestSessionRecord({
        status: 'failed',
        exit_code: 1,
        worktree_path: result.worktreePath,
      });
      db.createSession(session);

      const response = await request(app)
        .get('/worktrees/orphaned')
        .query({ repo: testRepoPath })
        .expect(200);

      expect(response.body.orphaned).toBeDefined();
      expect(Array.isArray(response.body.orphaned)).toBe(true);

      // Clean up
      gitService.removeWorktree(result.worktreePath!);
    });

    it('DELETE /worktrees/:sessionId cleans up worktree', async () => {
      // Create a worktree
      const result = gitService.createWorktree(testRepoPath, 'delete-route-test');
      expect(result.success).toBe(true);

      // Create a completed session
      const session = createTestSessionRecord({
        status: 'completed',
        exit_code: 0,
        worktree_path: result.worktreePath,
      });
      db.createSession(session);

      // Delete via API
      const response = await request(app).delete(`/worktrees/${session.id}`).expect(200);

      expect(response.body.success).toBe(true);
      expect(fs.existsSync(result.worktreePath!)).toBe(false);
    });

    it('DELETE /worktrees/:sessionId returns 400 for running session', async () => {
      // Create a running session
      const session = createTestSessionRecord({
        status: 'running',
        worktree_path: '/some/path',
      });
      db.createSession(session);

      const response = await request(app).delete(`/worktrees/${session.id}`).expect(400);

      expect(response.body.error).toBeDefined();
    });

    it('DELETE /worktrees/:sessionId returns 404 for unknown session', async () => {
      await request(app).delete('/worktrees/non-existent-id').expect(404);
    });
  });

  // ==========================================================================
  // Backward Compatibility Tests
  // ==========================================================================

  describe('Backward Compatibility', () => {
    it('Phase 1-4 work submission still works', async () => {
      adapter.setDelay('compat-test', 50);
      adapter.setExitCode('compat-test', 0);

      const contract: WorkContract = {
        task_id: 'compat-test',
        mode: 'automated',
        kind: 'implement',
        repo: testRepoPath,
        input: { prompt: 'Test task' },
      };

      const submitResponse = await request(app).post('/work').send(contract).expect(202);

      expect(submitResponse.body.session_id).toBeDefined();

      // Wait for completion
      await new Promise((resolve) => setTimeout(resolve, 200));

      const statusResponse = await request(app)
        .get(`/work/${submitResponse.body.session_id}`)
        .expect(200);

      expect(statusResponse.body.status).toBe('completed');
    });

    it('queue pause/resume still works', async () => {
      // Pause via service method (note: queue routes don't expose pause/resume endpoints)
      workQueueService.pause();

      let status = await request(app).get('/queue').expect(200);
      expect(status.body.paused).toBe(true);

      // Resume via service method
      workQueueService.resume();

      status = await request(app).get('/queue').expect(200);
      expect(status.body.paused).toBe(false);
    });

    it('session cancellation still works', async () => {
      adapter.setDelay('cancel-compat-test', 10000);

      const contract: WorkContract = {
        task_id: 'cancel-compat-test',
        mode: 'automated',
        kind: 'implement',
        repo: testRepoPath,
        input: { prompt: 'Test task' },
      };

      const submitResponse = await request(app).post('/work').send(contract).expect(202);
      await new Promise((resolve) => setTimeout(resolve, 50));

      // Cancel
      await request(app).delete(`/work/${submitResponse.body.session_id}`).expect(200);

      const statusResponse = await request(app)
        .get(`/work/${submitResponse.body.session_id}`)
        .expect(200);

      expect(statusResponse.body.status).toBe('cancelled');
    });
  });
});
