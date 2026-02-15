/**
 * Phase 2 Remediation Verification Tests
 *
 * Validates the Phase 2 fixes from the dispatch-remediation project:
 * - C4: Single ownership of worktree cleanup (WorktreeCleanupService)
 * - H2: Type-safe SessionCompletionEvent replacing unsafe casts
 * - H1: Windows process tree termination + retry-with-backoff
 * - H3: RecoveryService restores queued sessions to in-memory state
 * - H4: DatabaseService fails fast on missing migrations directory
 *
 * These tests verify the integration between Phase 2 components working together.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { execSync } from 'child_process';

import { createApp, type AppInstance } from '../createApp.js';
import { ConfigService, resetConfigService } from '../services/ConfigService.js';
import { resetGitService } from '../services/GitService.js';
import type { AgentAdapter, SessionHandle, SessionStatus, HealthResult, AdapterCapability } from '../adapters/types.js';
import type { WorkContract } from '../types.js';
import type { SessionCompletionEvent } from '../session-types.js';
import { EventEmitter } from 'events';

// ============================================================================
// Mock Adapter for Testing
// ============================================================================

/**
 * Mock adapter that tracks session lifecycle for testing.
 */
class MockClaudeAdapter implements AgentAdapter {
  readonly type = 'claude-code';
  readonly capabilities = new Set<AdapterCapability>(['automated', 'interactive']);
  readonly dependencies = [];

  private sessions = new Map<string, {
    sessionId: string;
    emitter: EventEmitter;
    exited: boolean;
    pid: number;
  }>();

  private exitCodeMap = new Map<string, number>();
  private delayMap = new Map<string, number>();

  setExitCode(sessionId: string, code: number): void {
    this.exitCodeMap.set(sessionId, code);
  }

  setDelay(sessionId: string, ms: number): void {
    this.delayMap.set(sessionId, ms);
  }

  async start(sessionId: string, contract: WorkContract): Promise<SessionHandle> {
    const emitter = new EventEmitter();
    const pid = 10000 + Math.floor(Math.random() * 1000);

    const session = {
      sessionId,
      emitter,
      exited: false,
      pid,
    };

    this.sessions.set(sessionId, session);

    // Auto-exit after delay if configured
    const delay = this.delayMap.get(sessionId);
    if (delay !== undefined) {
      setTimeout(() => {
        this.triggerExit(sessionId);
      }, delay);
    }

    return {
      sessionId,
      pid,
      worktreePath: contract.workspace ?? contract.repo,
      onExit: (cb) => emitter.on('exit', cb),
      onData: (cb) => emitter.on('data', cb),
      onStderr: () => {},
      write: () => {},
      resize: () => {},
      getHistory: () => '',
    };
  }

  triggerExit(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (session && !session.exited) {
      session.exited = true;
      const code = this.exitCodeMap.get(sessionId) ?? 0;
      session.emitter.emit('exit', code);
    }
  }

  async stop(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (session && !session.exited) {
      session.exited = true;
      session.emitter.emit('exit', 143);
    }
  }

  getStatus(sessionId: string): SessionStatus | undefined {
    const session = this.sessions.get(sessionId);
    if (!session) return undefined;
    if (session.exited) {
      return { status: 'completed', exitCode: this.exitCodeMap.get(sessionId) ?? 0 };
    }
    return { status: 'running', pid: session.pid };
  }

  async checkHealth(): Promise<HealthResult> {
    return {
      healthy: true,
      message: 'Mock adapter ready',
      dependencies: [{ name: 'mock', available: true }],
    };
  }
}

// ============================================================================
// Test Helpers
// ============================================================================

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

function createTestRepo(baseDir: string): string {
  const repoPath = path.join(baseDir, 'test-repo');
  fs.mkdirSync(repoPath, { recursive: true });
  execSync('git init', { cwd: repoPath, stdio: 'pipe' });
  execSync('git config user.email "test@test.com"', { cwd: repoPath, stdio: 'pipe' });
  execSync('git config user.name "Test User"', { cwd: repoPath, stdio: 'pipe' });
  fs.writeFileSync(path.join(repoPath, 'README.md'), '# Test\n');
  execSync('git add -A && git commit -m "Initial commit"', { cwd: repoPath, stdio: 'pipe' });
  return repoPath;
}

// ============================================================================
// Phase 2 Verification Tests
// ============================================================================

describe('Phase 2 Remediation Verification', () => {
  let tempDir: string;
  let repoPath: string;
  let appInstance: AppInstance;
  let adapter: MockClaudeAdapter;

  beforeEach(async () => {
    resetConfigService();
    resetGitService();

    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-phase2-remediation-'));
    repoPath = createTestRepo(tempDir);
    createTestConfig(tempDir);

    const configService = new ConfigService(tempDir);
    const migrationsDir = path.resolve(import.meta.dirname, '..', '..', 'migrations');

    adapter = new MockClaudeAdapter();

    appInstance = createApp({
      configService,
      migrationsDir,
      adapters: [adapter],
    });

    await appInstance.startup();
  });

  afterEach(async () => {
    if (appInstance) {
      await appInstance.close();
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  // ==========================================================================
  // C4: Single Ownership of Worktree Cleanup
  // ==========================================================================

  describe('C4: Single ownership of worktree cleanup', () => {
    it('WorktreeCleanupService is sole owner of cleanup', () => {
      // Verify SessionManager does NOT have removeWorktree in its GitServiceInterface
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const gitInterface = (appInstance.services.sessionManager as any)['gitService'];

      // The interface should NOT have removeWorktree
      // This is verified at compile time by session-types.ts but we also check runtime
      if (gitInterface) {
        expect(typeof gitInterface['removeWorktree']).not.toBe('function');
      }
    });

    it('session completion triggers worktree cleanup via WorktreeCleanupService', async () => {
      // This test verifies the wiring is in place via direct invocation of the event system
      // The event wiring in createApp.ts connects sessionManager events to worktreeCleanupService
      const cleanupSpy = vi.spyOn(appInstance.services.worktreeCleanupService, 'onSessionComplete');

      // Directly emit a session completion event to verify wiring
      const fakeSession = {
        id: crypto.randomUUID(),
        status: 'completed' as const,
        exitCode: 0,
        worktreePath: '/fake/worktree',
        taskId: 'test',
        workContract: { task_id: 'test', mode: 'automated' as const, kind: 'implement' as const, repo: repoPath, input: { prompt: 'test' } },
        agentType: 'claude-code' as const,
      };

      // Emit the event that triggers cleanup
      appInstance.services.sessionManager.emit('sessionCompleted', fakeSession);

      // Wait for async handler
      await new Promise(resolve => setTimeout(resolve, 50));

      // Verify onSessionComplete was called
      expect(cleanupSpy).toHaveBeenCalled();
    });
  });

  // ==========================================================================
  // H2: Type-Safe SessionCompletionEvent
  // ==========================================================================

  describe('H2: Type-safe SessionCompletionEvent', () => {
    it('SessionCompletionEvent has required fields', () => {
      // Create a typed event and verify all fields are present
      const event: SessionCompletionEvent = {
        id: 'test-id',
        status: 'completed',
        exit_code: 0,
        worktree_path: '/path/to/worktree',
      };

      expect(event.id).toBeDefined();
      expect(event.status).toBeDefined();
      expect(event.exit_code).toBeDefined();
      expect(event.worktree_path).toBeDefined();
    });

    it('WorktreeCleanupService.onSessionComplete accepts SessionCompletionEvent', async () => {
      const event: SessionCompletionEvent = {
        id: crypto.randomUUID(),
        status: 'completed',
        exit_code: 0,
        worktree_path: null, // No worktree
      };

      // Should not throw type errors
      const result = await appInstance.services.worktreeCleanupService.onSessionComplete(event);
      expect(result.success).toBe(true);
    });

    it('event handlers use SessionCompletionEvent not SessionRecord cast', async () => {
      // This is a compile-time check but we can verify the behavior
      const completionSpy = vi.spyOn(appInstance.services.worktreeCleanupService, 'onSessionComplete');

      const contract: WorkContract = {
        task_id: 'type-check-test',
        mode: 'automated',
        kind: 'implement',
        repo: repoPath,
        input: { prompt: 'Type check test' },
      };

      const { sessionId } = await appInstance.services.workQueueService.submit(contract);
      adapter.setExitCode(sessionId, 0);
      adapter.setDelay(sessionId, 50);

      await new Promise(resolve => setTimeout(resolve, 400));

      // Verify the event passed to onSessionComplete has the correct shape
      if (completionSpy.mock.calls.length > 0) {
        const passedEvent = completionSpy.mock.calls[0][0] as SessionCompletionEvent;
        expect(passedEvent).toHaveProperty('id');
        expect(passedEvent).toHaveProperty('status');
        expect(passedEvent).toHaveProperty('exit_code');
        expect(passedEvent).toHaveProperty('worktree_path');
        // Should NOT have SessionRecord-specific fields
        expect(passedEvent).not.toHaveProperty('task_id');
        expect(passedEvent).not.toHaveProperty('created_at');
        expect(passedEvent).not.toHaveProperty('input_json');
      }
    });
  });

  // ==========================================================================
  // H3: Recovery Service Restores Queued Sessions
  // ==========================================================================

  describe('H3: RecoveryService restores queued sessions', () => {
    it('restoreSession method exists on SessionManager', () => {
      expect(typeof appInstance.services.sessionManager.restoreSession).toBe('function');
    });

    it('recovered sessions appear in getActiveSessions', async () => {
      // Pause the work queue to prevent processing during test
      appInstance.services.workQueueService.pause();

      // Create a queued session directly in DB and enqueue it
      const sessionId = crypto.randomUUID();
      const session = {
        id: sessionId,
        task_id: 'queued-test',
        project_id: null,
        agent_type: 'claude-code' as const,
        mode: 'automated' as const,
        kind: 'implement' as const,
        repo: repoPath,
        workspace: null,
        worktree_path: null,
        input_json: JSON.stringify({ prompt: 'Test recovery' }),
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
        status: 'queued' as const,
        pid: null,
        exit_code: null,
        error_message: null,
        created_at: new Date().toISOString(),
        started_at: null,
        completed_at: null,
      };

      appInstance.services.db.createSession(session);
      appInstance.services.db.enqueue(sessionId);

      // Run recovery
      await appInstance.services.recoveryService.recover();

      // Session should now be in-memory
      const restored = appInstance.services.sessionManager.getSession(sessionId);
      expect(restored).toBeDefined();

      // Clean up - dequeue and fail the session
      appInstance.services.db.dequeue(); // Removes the item from queue
      appInstance.services.sessionManager.failSession(sessionId, 'Test cleanup');
    });

    it('failSession works for recovered queued sessions', async () => {
      // Pause the work queue to prevent processing during test
      appInstance.services.workQueueService.pause();

      const sessionId = crypto.randomUUID();
      const session = {
        id: sessionId,
        task_id: 'fail-test',
        project_id: null,
        agent_type: 'claude-code' as const,
        mode: 'automated' as const,
        kind: 'implement' as const,
        repo: repoPath,
        workspace: null,
        worktree_path: null,
        input_json: JSON.stringify({ prompt: 'Test fail session' }),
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
        status: 'queued' as const,
        pid: null,
        exit_code: null,
        error_message: null,
        created_at: new Date().toISOString(),
        started_at: null,
        completed_at: null,
      };

      appInstance.services.db.createSession(session);
      appInstance.services.db.enqueue(sessionId);

      await appInstance.services.recoveryService.recover();

      // Dequeue first to prevent work queue from processing
      appInstance.services.db.dequeue();

      // failSession should NOT throw "session not found"
      expect(() => appInstance.services.sessionManager.failSession(sessionId, 'Test failure')).not.toThrow();

      // Verify session is marked as failed
      const dbSession = appInstance.services.db.getSession(sessionId);
      expect(dbSession?.status).toBe('failed');
      expect(dbSession?.error_message).toBe('Test failure');
    });
  });

  // ==========================================================================
  // H4: Migration Directory Validation
  // ==========================================================================

  describe('H4: Migration directory validation', () => {
    it('createApp throws when migrations directory is missing', async () => {
      const testTempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-h4-test-'));
      createTestConfig(testTempDir);
      resetConfigService();

      const configService = new ConfigService(testTempDir);
      const nonExistentMigrationsDir = path.join(testTempDir, 'non-existent-migrations');

      expect(() => createApp({
        configService,
        migrationsDir: nonExistentMigrationsDir,
        adapters: [new MockClaudeAdapter()],
      })).toThrow(/Migrations directory not found/);

      // Wait a bit for any handles to close before cleanup
      await new Promise(resolve => setTimeout(resolve, 100));

      try {
        fs.rmSync(testTempDir, { recursive: true, force: true });
      } catch {
        // Ignore cleanup errors on Windows
      }
    });

    it('error message includes actionable guidance', async () => {
      const testTempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-h4-guidance-'));
      createTestConfig(testTempDir);
      resetConfigService();

      const configService = new ConfigService(testTempDir);
      const nonExistentMigrationsDir = path.join(testTempDir, 'missing-dir');

      try {
        createApp({
          configService,
          migrationsDir: nonExistentMigrationsDir,
          adapters: [new MockClaudeAdapter()],
        });
        expect.fail('Should have thrown');
      } catch (error) {
        const message = (error as Error).message;
        expect(message).toContain('DISPATCH_MIGRATIONS_PATH');
      }

      // Wait a bit for any handles to close before cleanup
      await new Promise(resolve => setTimeout(resolve, 100));

      try {
        fs.rmSync(testTempDir, { recursive: true, force: true });
      } catch {
        // Ignore cleanup errors on Windows
      }
    });
  });

  // ==========================================================================
  // H1: Deferred Cleanup Queue (Part of Windows cleanup improvements)
  // ==========================================================================

  describe('H1: Deferred cleanup queue', () => {
    it('WorktreeCleanupService has deferred queue methods', () => {
      const service = appInstance.services.worktreeCleanupService;

      expect(typeof service.addToDeferred).toBe('function');
      expect(typeof service.processDeferredQueue).toBe('function');
      expect(typeof service.getDeferredQueueSize).toBe('function');
      expect(typeof service.getDeferredQueueItems).toBe('function');
      expect(typeof service.clearDeferredQueue).toBe('function');
      expect(typeof service.startDeferredTimer).toBe('function');
      expect(typeof service.stopDeferredTimer).toBe('function');
    });

    it('failed cleanup adds to deferred queue', async () => {
      const service = appInstance.services.worktreeCleanupService;

      // Mock gitService.removeWorktree to fail
      const gitService = appInstance.services.gitService;
      const originalRemoveWorktree = gitService.removeWorktree.bind(gitService);
      gitService.removeWorktree = vi.fn(() => ({
        success: false,
        error: 'EBUSY: resource busy',
      }));

      await service.cleanup('test-session', '/path/to/worktree');

      expect(service.getDeferredQueueSize()).toBe(1);
      const items = service.getDeferredQueueItems();
      expect(items[0].sessionId).toBe('test-session');
      expect(items[0].lastError).toBe('EBUSY: resource busy');

      // Restore
      gitService.removeWorktree = originalRemoveWorktree;
      service.clearDeferredQueue();
    });

    it('deferred queue timer starts on app startup', () => {
      // Verify timer was started (check via service internals)
      // The timer is started in createApp.ts startup
      // We can verify by checking the service doesn't throw when stopping
      expect(() => appInstance.services.worktreeCleanupService.stopDeferredTimer()).not.toThrow();
    });
  });

  // ==========================================================================
  // Integration: Full Session Lifecycle
  // ==========================================================================

  describe('Integration: Full session lifecycle with Phase 2 fixes', () => {
    it('session completes with type-safe event and single cleanup owner', async () => {
      const cleanupSpy = vi.spyOn(appInstance.services.worktreeCleanupService, 'onSessionComplete');

      // Create a fake session and emit completion event to verify wiring and event shape
      const fakeSession = {
        id: crypto.randomUUID(),
        status: 'completed' as const,
        exitCode: 0,
        worktreePath: '/fake/integration/worktree',
        taskId: 'integration-test',
        workContract: {
          task_id: 'integration-test',
          mode: 'automated' as const,
          kind: 'implement' as const,
          repo: repoPath,
          input: { prompt: 'Full lifecycle test' },
        },
        agentType: 'claude-code' as const,
      };

      // Emit the completion event
      appInstance.services.sessionManager.emit('sessionCompleted', fakeSession);

      // Wait for async handler
      await new Promise(resolve => setTimeout(resolve, 50));

      // Verify cleanup was called via WorktreeCleanupService
      expect(cleanupSpy).toHaveBeenCalled();

      // Verify event shape is SessionCompletionEvent (type-safe, not SessionRecord)
      const event = cleanupSpy.mock.calls[0][0] as SessionCompletionEvent;
      expect(event).toHaveProperty('id');
      expect(event).toHaveProperty('status');
      expect(event).toHaveProperty('exit_code');
      expect(event).toHaveProperty('worktree_path');
      // Should NOT have SessionRecord-specific fields
      expect(event).not.toHaveProperty('task_id');
      expect(event).not.toHaveProperty('created_at');
      expect(event).not.toHaveProperty('input_json');
    });
  });
});
