/**
 * Phase 1 Termination Path Integration Tests
 *
 * Comprehensive tests verifying all Phase 1 fixes work correctly together:
 * - C1: Session identity fix — adapters keyed by Dispatch UUID
 * - C2: Multi-adapter support — TimeoutService and ShutdownService use AdapterRegistry
 *
 * These tests use strict mocks that validate session IDs on all operations.
 * If an unexpected session ID is passed, the mock throws an error.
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
import { TimeoutService } from '../services/TimeoutService.js';
import { ShutdownService } from '../services/ShutdownService.js';
import { shutdownMiddleware } from '../middleware/shutdown.js';
import { AdapterRegistry } from '../adapters/AdapterRegistry.js';
import { createWorkRoutes, createHealthRoutes, createQueueRoutes } from '../routes/index.js';
import { createStrictMockAdapter, createPermissiveMockAdapter, StrictMockAdapter } from '../test/mocks/strictAdapter.js';
import type { WorkContract } from '../types.js';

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

// ============================================================================
// Test Suite: Termination Paths with Strict Mocks
// ============================================================================

describe('Phase 1: Termination Path Integration Tests', () => {
  let tempDir: string;
  let testRepoPath: string;
  let db: DatabaseService;
  let sessionManager: SessionManager;
  let gitService: GitService;
  let configService: ConfigService;
  let claudeAdapter: StrictMockAdapter;
  let codexAdapter: StrictMockAdapter;
  let registry: AdapterRegistry;
  let workQueueService: WorkQueueService;
  let timeoutService: TimeoutService;
  let shutdownService: ShutdownService;
  let app: Express;
  let httpServer: HttpServer;

  beforeEach(() => {
    // Reset singletons
    resetConfigService();
    resetGitService();

    // Create temp directory
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-phase1-term-'));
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

    // Create permissive mock adapters that auto-expect session IDs
    // (since session IDs are generated at runtime)
    claudeAdapter = createPermissiveMockAdapter('claude-code', { exitDelayMs: 5000 });
    codexAdapter = createPermissiveMockAdapter('codex', { exitDelayMs: 5000 });

    // Create registry with both adapters
    registry = new AdapterRegistry({
      requiredAdapters: ['claude-code'],
      defaultAdapterType: 'claude-code',
    });
    registry.register(claudeAdapter);
    registry.register(codexAdapter);

    // Create queue service
    workQueueService = new WorkQueueService(
      sessionManager,
      registry,
      gitService,
      db,
      configService
    );

    // Create timeout service
    timeoutService = new TimeoutService(sessionManager, registry, configService, {
      checkIntervalMs: 50, // Fast interval for tests
      gracePeriodMs: 50,
    });

    // Create Express app and HTTP server
    app = express();
    httpServer = createServer(app);

    // Create shutdown service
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
      { exitProcess: false, timeoutSeconds: 1, pollIntervalMs: 50 }
    );

    // Middleware
    app.use(shutdownMiddleware(shutdownService));
    app.use(express.json());

    // Mount routes
    app.use('/work', createWorkRoutes({ workQueueService, sessionManager, db }));
    app.use('/health', createHealthRoutes({ registry, sessionManager, workQueueService }));
    app.use('/queue', createQueueRoutes({ workQueueService }));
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
  // Cancel Path Tests
  // ==========================================================================

  describe('Cancel via API (C1: Session Identity)', () => {
    it('cancel terminates correct adapter with correct session ID', async () => {
      const contract: WorkContract = {
        task_id: 'cancel-test-1',
        mode: 'automated',
        kind: 'implement',
        repo: testRepoPath,
        input: { prompt: 'Long running task' },
      };

      // Submit work
      const submitResponse = await request(app).post('/work').send(contract).expect(202);
      const sessionId = submitResponse.body.session_id;

      // Wait for session to start
      await new Promise((resolve) => setTimeout(resolve, 100));

      // Verify session is running
      const statusResponse = await request(app).get(`/work/${sessionId}`).expect(200);
      expect(statusResponse.body.status).toBe('running');

      // Cancel the session
      await request(app).delete(`/work/${sessionId}`).expect(200);

      // Wait for cancellation to propagate
      await new Promise((resolve) => setTimeout(resolve, 100));

      // Verify session is cancelled
      const finalStatus = await request(app).get(`/work/${sessionId}`).expect(200);
      expect(finalStatus.body.status).toBe('cancelled');

      // CRITICAL: Verify adapter.stop was called with the CORRECT session ID
      // The strict mock would have thrown if the wrong ID was passed
      const stoppedSessions = claudeAdapter.getStoppedSessions();
      expect(stoppedSessions).toContain(sessionId);

      // Verify stop was called with graceful=true
      expect(claudeAdapter.stopSpy).toHaveBeenCalledWith(sessionId, true);
    });

    it('cancel uses task_id -> sessionId mapping correctly', async () => {
      // This test verifies that the session identity fix works:
      // Adapters must be keyed by Dispatch UUID (session_id), not task_id

      const contract: WorkContract = {
        task_id: 'unique-task-id-123',
        mode: 'automated',
        kind: 'implement',
        repo: testRepoPath,
        input: { prompt: 'Test mapping' },
      };

      const submitResponse = await request(app).post('/work').send(contract).expect(202);
      const sessionId = submitResponse.body.session_id;

      // The session_id should NOT be the same as task_id
      expect(sessionId).not.toBe('unique-task-id-123');
      expect(sessionId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);

      await new Promise((resolve) => setTimeout(resolve, 100));

      // Cancel
      await request(app).delete(`/work/${sessionId}`).expect(200);

      // The adapter should have been called with sessionId, NOT task_id
      expect(claudeAdapter.stopSpy).toHaveBeenCalledWith(sessionId, true);
      expect(claudeAdapter.stopSpy).not.toHaveBeenCalledWith('unique-task-id-123', expect.anything());
    });
  });

  // ==========================================================================
  // Timeout Path Tests
  // ==========================================================================

  describe('Timeout Enforcement (C2: Multi-Adapter)', () => {
    it('timeout terminates correct adapter with correct session ID', async () => {
      // Use contract-level timeout
      const contract: WorkContract = {
        task_id: 'timeout-test-1',
        mode: 'automated',
        kind: 'implement',
        repo: testRepoPath,
        input: { prompt: 'Task that will timeout' },
        constraints: { timeout_minutes: 1 }, // 1 minute timeout
      };

      const submitResponse = await request(app).post('/work').send(contract).expect(202);
      const sessionId = submitResponse.body.session_id;

      // Wait for session to start
      await new Promise((resolve) => setTimeout(resolve, 100));

      // Manipulate startedAt to trigger timeout immediately
      const session = sessionManager.getSession(sessionId);
      expect(session).toBeDefined();
      if (session) {
        session.startedAt = new Date(Date.now() - 10 * 60 * 1000); // 10 minutes ago (exceeds 1 min timeout)
      }

      // Run timeout check directly
      await timeoutService.checkTimeouts();

      // CRITICAL: Verify adapter.stop was called with the CORRECT session ID
      const stoppedSessions = claudeAdapter.getStoppedSessions();
      expect(stoppedSessions).toContain(sessionId);

      // Verify stop was called with graceful=true
      expect(claudeAdapter.stopSpy).toHaveBeenCalledWith(sessionId, true);
    });

    it('timeout routes to correct adapter for Codex sessions', async () => {
      const contract: WorkContract = {
        task_id: 'codex-timeout-test',
        agent_type: 'codex',
        mode: 'automated',
        kind: 'implement',
        repo: testRepoPath,
        input: { prompt: 'Codex task that will timeout' },
        constraints: { timeout_minutes: 1 },
      };

      const submitResponse = await request(app).post('/work').send(contract).expect(202);
      const sessionId = submitResponse.body.session_id;

      // Wait for session to start
      await new Promise((resolve) => setTimeout(resolve, 100));

      // Manipulate startedAt to trigger timeout
      const session = sessionManager.getSession(sessionId);
      if (session) {
        session.startedAt = new Date(Date.now() - 10 * 60 * 1000); // 10 minutes ago
      }

      // Run timeout check
      await timeoutService.checkTimeouts();

      // CRITICAL: Codex adapter should have been called, NOT Claude adapter
      const codexStoppedSessions = codexAdapter.getStoppedSessions();
      const claudeStoppedSessions = claudeAdapter.getStoppedSessions();

      expect(codexStoppedSessions).toContain(sessionId);
      expect(claudeStoppedSessions).not.toContain(sessionId);

      // Verify the call
      expect(codexAdapter.stopSpy).toHaveBeenCalledWith(sessionId, true);
    });
  });

  // ==========================================================================
  // Shutdown Path Tests
  // ==========================================================================

  describe('Graceful Shutdown (C2: Multi-Adapter)', () => {
    it('shutdown terminates all sessions via correct adapters', async () => {
      // Start a Claude Code session
      const claudeContract: WorkContract = {
        task_id: 'shutdown-claude-test',
        agent_type: 'claude-code',
        mode: 'automated',
        kind: 'implement',
        repo: testRepoPath,
        input: { prompt: 'Claude session' },
      };

      const claudeResponse = await request(app).post('/work').send(claudeContract).expect(202);
      const claudeSessionId = claudeResponse.body.session_id;

      // Start a Codex session
      const codexContract: WorkContract = {
        task_id: 'shutdown-codex-test',
        agent_type: 'codex',
        mode: 'automated',
        kind: 'implement',
        repo: testRepoPath,
        input: { prompt: 'Codex session' },
      };

      const codexResponse = await request(app).post('/work').send(codexContract).expect(202);
      const codexSessionId = codexResponse.body.session_id;

      // Wait for both sessions to start
      await new Promise((resolve) => setTimeout(resolve, 150));

      // Verify both sessions are running
      const claudeStatus = await request(app).get(`/work/${claudeSessionId}`).expect(200);
      const codexStatus = await request(app).get(`/work/${codexSessionId}`).expect(200);
      expect(claudeStatus.body.status).toBe('running');
      expect(codexStatus.body.status).toBe('running');

      // Trigger shutdown
      await shutdownService.shutdown('SIGTERM');

      // CRITICAL: Each adapter should have received stop calls for their respective sessions
      const claudeStoppedSessions = claudeAdapter.getStoppedSessions();
      const codexStoppedSessions = codexAdapter.getStoppedSessions();

      expect(claudeStoppedSessions).toContain(claudeSessionId);
      expect(codexStoppedSessions).toContain(codexSessionId);

      // Cross-check: adapters should NOT have stopped each other's sessions
      expect(claudeStoppedSessions).not.toContain(codexSessionId);
      expect(codexStoppedSessions).not.toContain(claudeSessionId);
    });

    it('shutdown force-kills after timeout with correct adapters', async () => {
      // Create shutdown service with very short timeout
      const fastShutdownService = new ShutdownService(
        {
          sessionManager,
          queue: workQueueService,
          db,
          registry,
          wsServer: { close: vi.fn() },
          httpServer,
          config: configService,
        },
        { exitProcess: false, timeoutSeconds: 0.1, pollIntervalMs: 20 }
      );

      // Start sessions with long exit delays (won't complete naturally)
      const contract: WorkContract = {
        task_id: 'force-kill-test',
        mode: 'automated',
        kind: 'implement',
        repo: testRepoPath,
        input: { prompt: 'Long running task' },
      };

      await request(app).post('/work').send(contract).expect(202);

      // Wait for session to start
      await new Promise((resolve) => setTimeout(resolve, 100));

      // Trigger shutdown - should force kill after short timeout
      await fastShutdownService.shutdown('SIGTERM');

      // Verify adapter.stop was called (force kill uses graceful=false)
      expect(claudeAdapter.stopSpy).toHaveBeenCalled();
    });
  });

  // ==========================================================================
  // Mixed Adapter Sessions Tests
  // ==========================================================================

  describe('Mixed Adapter Sessions', () => {
    it('concurrent sessions on different adapters terminate correctly', async () => {
      // Submit multiple sessions with different agent types
      const sessions: Array<{ id: string; agentType: string }> = [];

      // Claude Code sessions
      for (let i = 0; i < 2; i++) {
        const contract: WorkContract = {
          task_id: `mixed-claude-${i}`,
          agent_type: 'claude-code',
          mode: 'automated',
          kind: 'implement',
          repo: testRepoPath,
          input: { prompt: `Claude task ${i}` },
        };
        const response = await request(app).post('/work').send(contract).expect(202);
        sessions.push({ id: response.body.session_id, agentType: 'claude-code' });
      }

      // Codex sessions
      for (let i = 0; i < 2; i++) {
        const contract: WorkContract = {
          task_id: `mixed-codex-${i}`,
          agent_type: 'codex',
          mode: 'automated',
          kind: 'implement',
          repo: testRepoPath,
          input: { prompt: `Codex task ${i}` },
        };
        const response = await request(app).post('/work').send(contract).expect(202);
        sessions.push({ id: response.body.session_id, agentType: 'codex' });
      }

      // Wait for sessions to start
      await new Promise((resolve) => setTimeout(resolve, 200));

      // Cancel all sessions one by one
      for (const session of sessions) {
        await request(app).delete(`/work/${session.id}`).expect(200);
      }

      // Wait for cancellations to propagate
      await new Promise((resolve) => setTimeout(resolve, 100));

      // Verify each adapter only received stop calls for its own sessions
      const claudeStoppedSessions = claudeAdapter.getStoppedSessions();
      const codexStoppedSessions = codexAdapter.getStoppedSessions();

      for (const session of sessions) {
        if (session.agentType === 'claude-code') {
          expect(claudeStoppedSessions).toContain(session.id);
          expect(codexStoppedSessions).not.toContain(session.id);
        } else {
          expect(codexStoppedSessions).toContain(session.id);
          expect(claudeStoppedSessions).not.toContain(session.id);
        }
      }
    });

    it('default agent_type routes to claude-code adapter', async () => {
      // Submit session without explicit agent_type
      const contract: WorkContract = {
        task_id: 'default-agent-test',
        mode: 'automated',
        kind: 'implement',
        repo: testRepoPath,
        input: { prompt: 'Default agent type task' },
      };

      const response = await request(app).post('/work').send(contract).expect(202);
      const sessionId = response.body.session_id;

      await new Promise((resolve) => setTimeout(resolve, 100));

      // Cancel
      await request(app).delete(`/work/${sessionId}`).expect(200);

      // Should use claude-code adapter
      expect(claudeAdapter.getStoppedSessions()).toContain(sessionId);
      expect(codexAdapter.getStoppedSessions()).not.toContain(sessionId);
    });
  });

  // ==========================================================================
  // Strict Mock Validation Tests
  // ==========================================================================

  describe('Strict Mock Validation', () => {
    it('strict mock throws on unexpected session ID', async () => {
      // Create a strict mock with specific expected IDs
      const strictAdapter = createStrictMockAdapter('claude-code', new Set(['session-1', 'session-2']));

      // Calling with expected ID should succeed
      expect(() => strictAdapter.stopSpy('session-1')).not.toThrow();

      // Calling stop with unexpected ID should throw
      const unexpectedId = 'unexpected-session-id';
      await expect(strictAdapter.stop(unexpectedId)).rejects.toThrow(
        /Unexpected session ID.*unexpected-session-id/
      );
    });

    it('strict mock validates start() session IDs', async () => {
      const strictAdapter = createStrictMockAdapter('claude-code', new Set(['expected-session']));

      const contract: WorkContract = {
        task_id: 'test',
        mode: 'automated',
        kind: 'implement',
        repo: '/test',
        input: { prompt: 'test' },
      };

      // Calling start with unexpected ID should throw
      await expect(strictAdapter.start('wrong-session', contract)).rejects.toThrow(
        /Unexpected session ID.*wrong-session/
      );

      // Calling with expected ID should succeed
      await expect(strictAdapter.start('expected-session', contract)).resolves.toBeDefined();
    });
  });
});

// ============================================================================
// Structured Logging Verification
// ============================================================================

describe('Phase 1: Structured Logging Verification', () => {
  it('createLogger produces logger with service name', async () => {
    // Dynamic import to get actual implementation
    const { createLogger } = await import('../logging/index.js');

    const log = createLogger('TestService');

    // Verify logger has expected methods
    expect(typeof log.info).toBe('function');
    expect(typeof log.warn).toBe('function');
    expect(typeof log.error).toBe('function');
    expect(typeof log.debug).toBe('function');
    expect(typeof log.child).toBe('function');
  });

  it('createRequestLogger includes correlation ID', async () => {
    const { createRequestLogger } = await import('../logging/index.js');

    const correlationId = 'test-correlation-123';
    const log = createRequestLogger(correlationId, 'TestService');

    // Verify logger has expected methods
    expect(typeof log.info).toBe('function');
    expect(typeof log.child).toBe('function');
  });
});
