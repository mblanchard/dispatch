/**
 * Server composition tests.
 *
 * These tests verify that the production server composition works correctly.
 * They use createApp() to create the same app configuration as production.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { execSync } from 'child_process';
import request from 'supertest';
import { EventEmitter } from 'events';

import { createApp, type AppInstance } from './createApp.js';
import { ConfigService, resetConfigService } from './services/ConfigService.js';
import { resetGitService } from './services/GitService.js';
import { resetAdapterRegistry } from './adapters/AdapterRegistry.js';
import type { AgentAdapter, SessionHandle, SessionStatus, HealthResult, AdapterCapability } from './adapters/types.js';
import type { WorkContract } from './types.js';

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
 */
class MockAdapter implements AgentAdapter {
  readonly type: string;
  readonly capabilities: Set<AdapterCapability>;
  readonly dependencies: string[];

  private exitCodeMap = new Map<string, number>();
  private delayMap = new Map<string, number>();
  private exitCallbacks = new Map<string, (exitCode: number, signal?: string) => void>();

  constructor(adapterType: string = 'claude-code', caps: AdapterCapability[] = ['automated', 'interactive']) {
    this.type = adapterType;
    this.capabilities = new Set(caps);
    this.dependencies = [];
  }

  setExitCode(taskId: string, exitCode: number): void {
    this.exitCodeMap.set(taskId, exitCode);
  }

  setDelay(taskId: string, delayMs: number): void {
    this.delayMap.set(taskId, delayMs);
  }

  async start(sessionId: string, contract: WorkContract): Promise<SessionHandle> {
    // sessionId is the Dispatch-generated UUID (C1 fix)
    const worktreePath = contract.workspace ?? contract.repo;
    const emitter = new EventEmitter();

    const handle: SessionHandle = {
      sessionId,
      pid: 12345 + Math.floor(Math.random() * 1000),
      worktreePath,
      onExit: (callback) => {
        this.exitCallbacks.set(sessionId, callback);
        emitter.on('exit', callback);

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

  getStatus(sessionId: string): SessionStatus | undefined {
    if (this.exitCallbacks.has(sessionId)) {
      return { status: 'running', pid: 12345 };
    }
    return undefined;
  }

  async checkHealth(): Promise<HealthResult> {
    return {
      healthy: true,
      message: `Mock ${this.type} adapter is ready`,
      dependencies: [{ name: 'mock', available: true }],
    };
  }
}

// ============================================================================
// Test Suite
// ============================================================================

describe('Dispatch Server Composition', () => {
  let tempDir: string;
  let testRepoPath: string;
  let appInstance: AppInstance;

  beforeEach(() => {
    // Reset singletons
    resetConfigService();
    resetGitService();
    resetAdapterRegistry();

    // Create temp directory
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-server-test-'));
    testRepoPath = createTestRepo(tempDir);

    // Create config
    createTestConfig(tempDir);
  });

  afterEach(async () => {
    // Close app instance
    if (appInstance) {
      await appInstance.close();
    }

    // Clean up temp directory
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors
    }
  });

  describe('App Factory', () => {
    it('creates app with all required services', () => {
      const configService = new ConfigService(tempDir);
      const mockClaudeAdapter = new MockAdapter('claude-code');
      const mockCodexAdapter = new MockAdapter('codex', ['automated']);

      appInstance = createApp({
        configService,
        adapters: [mockClaudeAdapter, mockCodexAdapter],
      });

      expect(appInstance.app).toBeDefined();
      expect(appInstance.httpServer).toBeDefined();
      expect(appInstance.services).toBeDefined();
      expect(appInstance.config).toBeDefined();
      expect(appInstance.startup).toBeDefined();
      expect(appInstance.close).toBeDefined();

      // Verify all services are created
      expect(appInstance.services.db).toBeDefined();
      expect(appInstance.services.sessionManager).toBeDefined();
      expect(appInstance.services.gitService).toBeDefined();
      expect(appInstance.services.adapterRegistry).toBeDefined();
      expect(appInstance.services.workQueueService).toBeDefined();
      expect(appInstance.services.recoveryService).toBeDefined();
      expect(appInstance.services.reconciliationService).toBeDefined();
      expect(appInstance.services.timeoutService).toBeDefined();
      expect(appInstance.services.callbackService).toBeDefined();
      expect(appInstance.services.worktreeCleanupService).toBeDefined();
      expect(appInstance.services.shutdownService).toBeDefined();
      expect(appInstance.services.wsHandler).toBeDefined();
    });

    it('uses provided mock adapters instead of real ones', () => {
      const configService = new ConfigService(tempDir);
      const mockClaudeAdapter = new MockAdapter('claude-code');
      const mockCodexAdapter = new MockAdapter('codex', ['automated']);

      appInstance = createApp({
        configService,
        adapters: [mockClaudeAdapter, mockCodexAdapter],
      });

      const registry = appInstance.services.adapterRegistry;
      expect(registry.has('claude-code')).toBe(true);
      expect(registry.has('codex')).toBe(true);

      // Should be our mock adapters
      const claudeAdapter = registry.get('claude-code');
      const codexAdapter = registry.get('codex');
      expect(claudeAdapter).toBe(mockClaudeAdapter);
      expect(codexAdapter).toBe(mockCodexAdapter);
    });
  });

  describe('Health Endpoint (Production Routes)', () => {
    it('returns healthy status with adapters info', async () => {
      const configService = new ConfigService(tempDir);
      const mockClaudeAdapter = new MockAdapter('claude-code', ['automated', 'interactive']);
      const mockCodexAdapter = new MockAdapter('codex', ['automated']);

      appInstance = createApp({
        configService,
        adapters: [mockClaudeAdapter, mockCodexAdapter],
      });

      const response = await request(appInstance.app)
        .get('/health')
        .expect(200);

      expect(response.body.status).toBe('healthy');
      expect(response.body.adapters).toBeDefined();
      expect(response.body.adapters['claude-code']).toBeDefined();
      expect(response.body.adapters['claude-code'].healthy).toBe(true);
      expect(response.body.adapters['codex']).toBeDefined();
      expect(response.body.adapters['codex'].healthy).toBe(true);
    });

    it('includes queue and session counts', async () => {
      const configService = new ConfigService(tempDir);
      const mockClaudeAdapter = new MockAdapter('claude-code');

      appInstance = createApp({
        configService,
        adapters: [mockClaudeAdapter],
      });

      const response = await request(appInstance.app)
        .get('/health')
        .expect(200);

      expect(response.body.queue).toBeDefined();
      expect(typeof response.body.queue.depth).toBe('number');
      expect(typeof response.body.queue.paused).toBe('boolean');

      expect(response.body.sessions).toBeDefined();
      expect(typeof response.body.sessions.active).toBe('number');
      expect(typeof response.body.sessions.running).toBe('number');
    });

    it('reports adapter capabilities', async () => {
      const configService = new ConfigService(tempDir);
      const mockClaudeAdapter = new MockAdapter('claude-code', ['automated', 'interactive', 'jsonl_events']);
      const mockCodexAdapter = new MockAdapter('codex', ['automated']);

      appInstance = createApp({
        configService,
        adapters: [mockClaudeAdapter, mockCodexAdapter],
      });

      const response = await request(appInstance.app)
        .get('/health')
        .expect(200);

      // Claude adapter capabilities
      const claudeCaps = response.body.adapters['claude-code'].capabilities;
      expect(claudeCaps).toContain('automated');
      expect(claudeCaps).toContain('interactive');
      expect(claudeCaps).toContain('jsonl_events');

      // Codex adapter capabilities
      const codexCaps = response.body.adapters['codex'].capabilities;
      expect(codexCaps).toContain('automated');
      expect(codexCaps).not.toContain('interactive');
    });
  });

  describe('Work Endpoint (Production Routes)', () => {
    it('accepts valid work contracts', async () => {
      const configService = new ConfigService(tempDir);
      const mockClaudeAdapter = new MockAdapter('claude-code');

      appInstance = createApp({
        configService,
        adapters: [mockClaudeAdapter],
      });

      const contract: WorkContract = {
        task_id: 'test-work-submit',
        mode: 'automated',
        kind: 'implement',
        repo: testRepoPath,
        input: { prompt: 'Test task' },
      };

      const response = await request(appInstance.app)
        .post('/work')
        .send(contract)
        .expect(202);

      expect(response.body.session_id).toBeDefined();
      expect(typeof response.body.session_id).toBe('string');
    });

    it('returns 400 for invalid work contracts', async () => {
      const configService = new ConfigService(tempDir);
      const mockClaudeAdapter = new MockAdapter('claude-code');

      appInstance = createApp({
        configService,
        adapters: [mockClaudeAdapter],
      });

      // Missing required fields
      const invalidContract = {
        mode: 'automated',
        kind: 'implement',
        input: { prompt: 'Test' },
      };

      const response = await request(appInstance.app)
        .post('/work')
        .send(invalidContract)
        .expect(400);

      expect(response.body.error).toBe('validation_error');
    });

    it('returns 400 when repo is not a git repository', async () => {
      const configService = new ConfigService(tempDir);
      const mockClaudeAdapter = new MockAdapter('claude-code');

      appInstance = createApp({
        configService,
        adapters: [mockClaudeAdapter],
      });

      const contract: WorkContract = {
        task_id: 'invalid-repo',
        mode: 'automated',
        kind: 'implement',
        repo: path.join(tempDir, 'not-a-repo'),
        input: { prompt: 'Test task' },
      };

      const response = await request(appInstance.app)
        .post('/work')
        .send(contract)
        .expect(400);

      expect(response.body.error).toBe('validation_error');
      expect(response.body.message).toBe('Invalid work contract');
    });

    it('resolves relative data_dir against dispatch config root', async () => {
      const relativeDataDir = './dispatch-data';
      fs.writeFileSync(
        path.join(tempDir, 'config.json'),
        JSON.stringify({
          port: 3099,
          max_concurrent_sessions: 5,
          max_queue_depth: 100,
          data_dir: relativeDataDir,
          default_timeout_minutes: 60,
          log_level: 'error',
        })
      );

      const configService = new ConfigService(tempDir);
      const mockClaudeAdapter = new MockAdapter('claude-code');
      mockClaudeAdapter.setDelay('relative-data-dir', 5000);

      appInstance = createApp({
        configService,
        adapters: [mockClaudeAdapter],
      });

      const contract: WorkContract = {
        task_id: 'relative-data-dir',
        mode: 'automated',
        kind: 'implement',
        repo: testRepoPath,
        input: { prompt: 'Test task' },
      };

      const submitResponse = await request(appInstance.app)
        .post('/work')
        .send(contract)
        .expect(202);

      const sessionId = submitResponse.body.session_id;

      await new Promise((resolve) => setTimeout(resolve, 100));

      const statusResponse = await request(appInstance.app)
        .get(`/work/${sessionId}`)
        .expect(200);

      const expectedPrefix = path.join(tempDir, 'dispatch-data', 'worktrees');
      expect(path.isAbsolute(statusResponse.body.worktree_path)).toBe(true);
      expect(statusResponse.body.worktree_path.startsWith(expectedPrefix)).toBe(true);
    });

    it('routes to correct adapter based on agent_type', async () => {
      const configService = new ConfigService(tempDir);
      const mockClaudeAdapter = new MockAdapter('claude-code', ['automated', 'interactive']);
      const mockCodexAdapter = new MockAdapter('codex', ['automated']);

      appInstance = createApp({
        configService,
        adapters: [mockClaudeAdapter, mockCodexAdapter],
      });

      // Submit work for claude-code
      const claudeContract: WorkContract = {
        task_id: 'test-claude-routing',
        agent_type: 'claude-code',
        mode: 'automated',
        kind: 'implement',
        repo: testRepoPath,
        input: { prompt: 'Test task' },
      };

      const claudeResponse = await request(appInstance.app)
        .post('/work')
        .send(claudeContract)
        .expect(202);

      expect(claudeResponse.body.session_id).toBeDefined();

      // Submit work for codex
      const codexContract: WorkContract = {
        task_id: 'test-codex-routing',
        agent_type: 'codex',
        mode: 'automated',
        kind: 'implement',
        repo: testRepoPath,
        input: { prompt: 'Test task' },
      };

      const codexResponse = await request(appInstance.app)
        .post('/work')
        .send(codexContract)
        .expect(202);

      expect(codexResponse.body.session_id).toBeDefined();
    });

    it('rejects capability mismatches (codex + interactive)', async () => {
      const configService = new ConfigService(tempDir);
      const mockClaudeAdapter = new MockAdapter('claude-code', ['automated', 'interactive']);
      const mockCodexAdapter = new MockAdapter('codex', ['automated']);

      appInstance = createApp({
        configService,
        adapters: [mockClaudeAdapter, mockCodexAdapter],
      });

      const contract: WorkContract = {
        task_id: 'test-codex-interactive',
        agent_type: 'codex',
        mode: 'interactive', // Codex doesn't support this
        kind: 'implement',
        repo: testRepoPath,
        input: { prompt: 'Test task' },
      };

      const response = await request(appInstance.app)
        .post('/work')
        .send(contract)
        .expect(400);

      // Production routes use 'adapter_error' for capability mismatches
      expect(response.body.error).toBe('adapter_error');
      expect(response.body.message).toContain('codex');
      expect(response.body.message).toContain('interactive');
    });
  });

  describe('Queue Endpoint (Production Routes)', () => {
    it('returns queue status', async () => {
      const configService = new ConfigService(tempDir);
      const mockClaudeAdapter = new MockAdapter('claude-code');

      appInstance = createApp({
        configService,
        adapters: [mockClaudeAdapter],
      });

      const response = await request(appInstance.app)
        .get('/queue')
        .expect(200);

      expect(response.body).toHaveProperty('depth');
      expect(response.body).toHaveProperty('paused');
      expect(typeof response.body.depth).toBe('number');
      expect(typeof response.body.paused).toBe('boolean');
    });
  });

  describe('Session Lifecycle (Production Flow)', () => {
    it('completes session with exit code 0', async () => {
      const configService = new ConfigService(tempDir);
      const mockClaudeAdapter = new MockAdapter('claude-code');
      mockClaudeAdapter.setExitCode('test-complete', 0);
      mockClaudeAdapter.setDelay('test-complete', 50);

      appInstance = createApp({
        configService,
        adapters: [mockClaudeAdapter],
      });

      const contract: WorkContract = {
        task_id: 'test-complete',
        mode: 'automated',
        kind: 'implement',
        repo: testRepoPath,
        input: { prompt: 'Test task' },
      };

      const submitResponse = await request(appInstance.app)
        .post('/work')
        .send(contract)
        .expect(202);

      const sessionId = submitResponse.body.session_id;

      // Wait for completion
      await new Promise((resolve) => setTimeout(resolve, 200));

      const statusResponse = await request(appInstance.app)
        .get(`/work/${sessionId}`)
        .expect(200);

      expect(statusResponse.body.status).toBe('completed');
      expect(statusResponse.body.exit_code).toBe(0);
    });

    it('marks session as failed with non-zero exit code', async () => {
      const configService = new ConfigService(tempDir);
      const mockClaudeAdapter = new MockAdapter('claude-code');
      mockClaudeAdapter.setExitCode('test-fail', 1);
      mockClaudeAdapter.setDelay('test-fail', 50);

      appInstance = createApp({
        configService,
        adapters: [mockClaudeAdapter],
      });

      const contract: WorkContract = {
        task_id: 'test-fail',
        mode: 'automated',
        kind: 'implement',
        repo: testRepoPath,
        input: { prompt: 'Test task' },
      };

      const submitResponse = await request(appInstance.app)
        .post('/work')
        .send(contract)
        .expect(202);

      const sessionId = submitResponse.body.session_id;

      // Wait for completion
      await new Promise((resolve) => setTimeout(resolve, 200));

      const statusResponse = await request(appInstance.app)
        .get(`/work/${sessionId}`)
        .expect(200);

      expect(statusResponse.body.status).toBe('failed');
      expect(statusResponse.body.exit_code).toBe(1);
    });

    it('persists session to database', async () => {
      const configService = new ConfigService(tempDir);
      const mockClaudeAdapter = new MockAdapter('claude-code');
      mockClaudeAdapter.setDelay('test-persist', 50);

      appInstance = createApp({
        configService,
        adapters: [mockClaudeAdapter],
      });

      const contract: WorkContract = {
        task_id: 'test-persist',
        mode: 'automated',
        kind: 'implement',
        repo: testRepoPath,
        input: { prompt: 'Test task' },
      };

      const submitResponse = await request(appInstance.app)
        .post('/work')
        .send(contract)
        .expect(202);

      const sessionId = submitResponse.body.session_id;

      // Wait for completion
      await new Promise((resolve) => setTimeout(resolve, 200));

      // Verify in database
      const record = appInstance.services.db.getSession(sessionId);
      expect(record).toBeDefined();
      expect(record!.task_id).toBe('test-persist');
      expect(record!.status).toBe('completed');
    });
  });

  describe('Startup and Shutdown', () => {
    it('startup completes without error', async () => {
      const configService = new ConfigService(tempDir);
      const mockClaudeAdapter = new MockAdapter('claude-code');

      appInstance = createApp({
        configService,
        adapters: [mockClaudeAdapter],
      });

      // Startup should complete without throwing
      await expect(appInstance.startup()).resolves.not.toThrow();
    });

    it('fails fast when migrations directory does not exist (H4 fix)', () => {
      const configService = new ConfigService(tempDir);
      const mockClaudeAdapter = new MockAdapter('claude-code');

      // Use a non-existent migrations directory
      const nonExistentMigrationsDir = path.join(tempDir, 'non-existent-migrations');

      // createApp should throw synchronously when migrations directory is missing
      expect(() => createApp({
        configService,
        migrationsDir: nonExistentMigrationsDir,
        adapters: [mockClaudeAdapter],
      })).toThrow(/Migrations directory not found/);
    });

    it('close cleans up resources', async () => {
      const configService = new ConfigService(tempDir);
      const mockClaudeAdapter = new MockAdapter('claude-code');

      appInstance = createApp({
        configService,
        adapters: [mockClaudeAdapter],
      });

      // Close should complete without throwing
      await expect(appInstance.close()).resolves.not.toThrow();

      // Mark as closed so afterEach doesn't try to close again
      appInstance = null!;
    });
  });
});
