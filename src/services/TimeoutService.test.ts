/**
 * Unit tests for TimeoutService.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { DatabaseService } from './DatabaseService.js';
import { SessionManager } from '../SessionManager.js';
import { TimeoutService } from './TimeoutService.js';
import { ConfigService } from './ConfigService.js';
import { AdapterRegistry } from '../adapters/AdapterRegistry.js';
import type { AgentAdapter, SessionStatus } from '../adapters/types.js';
import type { WorkContract, SessionInfo, AgentType } from '../types.js';

// ============================================================================
// Mock Adapter and Registry
// ============================================================================

/**
 * Mock adapter that tracks stop calls.
 */
function createMockAdapter(type: AgentType = 'claude-code'): AgentAdapter & { stopCalls: Array<{ sessionId: string; graceful: boolean }> } {
  const stopCalls: Array<{ sessionId: string; graceful: boolean }> = [];

  return {
    type,
    capabilities: new Set(['automated', 'interactive', 'jsonl_events']),
    dependencies: [type === 'codex' ? 'codex' : 'claude'],
    stopCalls,

    async start(): Promise<never> {
      throw new Error('Not implemented');
    },

    async stop(sessionId: string, graceful = true): Promise<void> {
      stopCalls.push({ sessionId, graceful });
    },

    getStatus(): SessionStatus | undefined {
      return undefined;
    },

    async checkHealth() {
      return { healthy: true, dependencies: [] };
    },
  };
}

/**
 * Create a mock adapter registry with the provided adapters.
 */
function createMockRegistry(...adapters: AgentAdapter[]): AdapterRegistry {
  const registry = new AdapterRegistry();
  for (const adapter of adapters) {
    registry.register(adapter);
  }
  return registry;
}

/**
 * Create a minimal work contract for testing.
 */
function createTestContract(overrides: Partial<WorkContract> = {}): WorkContract {
  return {
    task_id: `task-${crypto.randomUUID()}`,
    mode: 'automated',
    kind: 'implement',
    repo: '/path/to/repo',
    input: { prompt: 'Test prompt' },
    ...overrides,
  };
}

// ============================================================================
// Tests
// ============================================================================

describe('TimeoutService', () => {
  let db: DatabaseService;
  let sessionManager: SessionManager;
  let adapter: ReturnType<typeof createMockAdapter>;
  let registry: AdapterRegistry;
  let configService: ConfigService;
  let timeoutService: TimeoutService;
  let tempDir: string;

  beforeEach(() => {
    // Create temp directory and database
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-timeout-test-'));
    const dbPath = path.join(tempDir, 'test.db');
    const migrationsDir = path.resolve(import.meta.dirname, '..', '..', 'migrations');

    db = new DatabaseService(dbPath, migrationsDir);
    db.runMigrations();

    // Create config file with default timeout
    const configPath = path.join(tempDir, 'config.json');
    fs.writeFileSync(
      configPath,
      JSON.stringify({ default_timeout_minutes: 60 })
    );
    configService = new ConfigService(tempDir);

    sessionManager = new SessionManager(db, null);
    adapter = createMockAdapter('claude-code');
    registry = createMockRegistry(adapter);
    timeoutService = new TimeoutService(sessionManager, registry, configService, {
      checkIntervalMs: 100, // Short interval for tests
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
  });

  afterEach(() => {
    timeoutService.stop();
    db.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  describe('lifecycle', () => {
    it('starts and stops cleanly', () => {
      expect(timeoutService.isRunning()).toBe(false);

      timeoutService.start();
      expect(timeoutService.isRunning()).toBe(true);

      timeoutService.stop();
      expect(timeoutService.isRunning()).toBe(false);
    });

    it('start is idempotent', () => {
      timeoutService.start();
      timeoutService.start(); // Second call should be no-op
      expect(timeoutService.isRunning()).toBe(true);
    });

    it('stop is idempotent', () => {
      timeoutService.start();
      timeoutService.stop();
      timeoutService.stop(); // Second call should be no-op
      expect(timeoutService.isRunning()).toBe(false);
    });

    it('stop works when not started', () => {
      // Should not throw
      timeoutService.stop();
      expect(timeoutService.isRunning()).toBe(false);
    });
  });

  describe('checkTimeouts()', () => {
    it('does nothing when no sessions exist', async () => {
      await timeoutService.checkTimeouts();
      expect(adapter.stopCalls).toHaveLength(0);
    });

    it('does nothing when sessions are not running', async () => {
      // Create a queued session
      const contract = createTestContract();
      sessionManager.createSession(contract);
      // Session is queued, not running

      await timeoutService.checkTimeouts();
      expect(adapter.stopCalls).toHaveLength(0);
    });

    it('does nothing when session has not exceeded timeout', async () => {
      const contract = createTestContract({
        constraints: { timeout_minutes: 60 },
      });
      const session = sessionManager.createSession(contract);

      // Start the session (simulating started 1 minute ago)
      sessionManager.startSession(session.id, 12345, '/path/to/worktree');

      await timeoutService.checkTimeouts();
      expect(adapter.stopCalls).toHaveLength(0);
    });

    it('terminates session that has exceeded timeout', async () => {
      const contract = createTestContract({
        constraints: { timeout_minutes: 1 }, // 1 minute timeout
      });
      const session = sessionManager.createSession(contract);
      sessionManager.startSession(session.id, 12345, '/path/to/worktree');

      // Manipulate startedAt to be in the past
      const sessionInfo = sessionManager.getSession(session.id)!;
      sessionInfo.startedAt = new Date(Date.now() - 2 * 60 * 1000); // 2 minutes ago

      await timeoutService.checkTimeouts();

      // Should have called stop with graceful=true
      expect(adapter.stopCalls).toHaveLength(1);
      expect(adapter.stopCalls[0]).toEqual({
        sessionId: session.id,
        graceful: true,
      });

      // Session should be marked as failed
      const updatedSession = sessionManager.getSession(session.id);
      expect(updatedSession).toBeUndefined(); // Removed from active tracking after failure
    });

    it('terminates multiple expired sessions', async () => {
      // Create two sessions that have exceeded timeout
      const sessions: SessionInfo[] = [];
      for (let i = 0; i < 2; i++) {
        const contract = createTestContract({
          task_id: `task-${i}`,
          constraints: { timeout_minutes: 1 },
        });
        const session = sessionManager.createSession(contract);
        sessionManager.startSession(session.id, 12345 + i, `/path/to/worktree${i}`);
        const sessionInfo = sessionManager.getSession(session.id)!;
        sessionInfo.startedAt = new Date(Date.now() - 5 * 60 * 1000); // 5 minutes ago
        sessions.push(session);
      }

      await timeoutService.checkTimeouts();

      expect(adapter.stopCalls).toHaveLength(2);
    });

    it('uses contract timeout over config default', async () => {
      // Config has 60 minute default, contract has 1 minute
      const contract = createTestContract({
        constraints: { timeout_minutes: 1 },
      });
      const session = sessionManager.createSession(contract);
      sessionManager.startSession(session.id, 12345, '/path/to/worktree');

      // Set startedAt to 2 minutes ago (exceeds contract timeout but not config default)
      const sessionInfo = sessionManager.getSession(session.id)!;
      sessionInfo.startedAt = new Date(Date.now() - 2 * 60 * 1000);

      await timeoutService.checkTimeouts();

      // Should terminate because contract timeout (1 min) is exceeded
      expect(adapter.stopCalls).toHaveLength(1);
    });

    it('uses config default when contract has no timeout', async () => {
      // Update config to have 1 minute default
      const configPath = path.join(tempDir, 'config.json');
      fs.writeFileSync(
        configPath,
        JSON.stringify({ default_timeout_minutes: 1 })
      );
      configService.clearCache();

      const contract = createTestContract(); // No constraints
      const session = sessionManager.createSession(contract);
      sessionManager.startSession(session.id, 12345, '/path/to/worktree');

      // Set startedAt to 2 minutes ago
      const sessionInfo = sessionManager.getSession(session.id)!;
      sessionInfo.startedAt = new Date(Date.now() - 2 * 60 * 1000);

      await timeoutService.checkTimeouts();

      expect(adapter.stopCalls).toHaveLength(1);
    });

    it('does not terminate when timeout is 0 (disabled)', async () => {
      const contract = createTestContract({
        constraints: { timeout_minutes: 0 }, // Disabled
      });
      const session = sessionManager.createSession(contract);
      sessionManager.startSession(session.id, 12345, '/path/to/worktree');

      // Set startedAt to long ago
      const sessionInfo = sessionManager.getSession(session.id)!;
      sessionInfo.startedAt = new Date(Date.now() - 1000 * 60 * 1000); // 1000 minutes ago

      await timeoutService.checkTimeouts();

      // Should NOT terminate
      expect(adapter.stopCalls).toHaveLength(0);
    });

    it('skips sessions without startedAt', async () => {
      const contract = createTestContract({
        constraints: { timeout_minutes: 1 },
      });
      const session = sessionManager.createSession(contract);

      // Directly manipulate session state to be running without startedAt
      const sessionInfo = sessionManager.getSession(session.id)!;
      sessionInfo.status = 'running';
      sessionInfo.pid = 12345;
      sessionInfo.startedAt = undefined;

      await timeoutService.checkTimeouts();

      expect(adapter.stopCalls).toHaveLength(0);
    });
  });

  describe('events', () => {
    it('emits sessionTimedOut event when session is terminated', async () => {
      const contract = createTestContract({
        constraints: { timeout_minutes: 1 },
      });
      const session = sessionManager.createSession(contract);
      sessionManager.startSession(session.id, 12345, '/path/to/worktree');

      const sessionInfo = sessionManager.getSession(session.id)!;
      sessionInfo.startedAt = new Date(Date.now() - 2 * 60 * 1000);

      const timedOutEvents: Array<{ sessionId: string; elapsed: number }> = [];
      timeoutService.on('sessionTimedOut', (sessionId, elapsed) => {
        timedOutEvents.push({ sessionId, elapsed });
      });

      await timeoutService.checkTimeouts();

      expect(timedOutEvents).toHaveLength(1);
      expect(timedOutEvents[0].sessionId).toBe(session.id);
      expect(timedOutEvents[0].elapsed).toBeGreaterThanOrEqual(2);
    });

    it('emits checkCompleted event after each check', async () => {
      const checkEvents: Array<{ checked: number; timedOut: number }> = [];
      timeoutService.on('checkCompleted', (checked, timedOut) => {
        checkEvents.push({ checked, timedOut });
      });

      await timeoutService.checkTimeouts();

      expect(checkEvents).toHaveLength(1);
      expect(checkEvents[0].checked).toBe(0);
      expect(checkEvents[0].timedOut).toBe(0);
    });

    it('reports correct counts in checkCompleted', async () => {
      // Create 2 sessions: one that should timeout, one that shouldn't
      const expiredContract = createTestContract({
        task_id: 'expired',
        constraints: { timeout_minutes: 1 },
      });
      const expiredSession = sessionManager.createSession(expiredContract);
      sessionManager.startSession(expiredSession.id, 12345, '/path/to/worktree1');
      const expiredInfo = sessionManager.getSession(expiredSession.id)!;
      expiredInfo.startedAt = new Date(Date.now() - 5 * 60 * 1000);

      const validContract = createTestContract({
        task_id: 'valid',
        constraints: { timeout_minutes: 60 },
      });
      const validSession = sessionManager.createSession(validContract);
      sessionManager.startSession(validSession.id, 12346, '/path/to/worktree2');

      const checkEvents: Array<{ checked: number; timedOut: number }> = [];
      timeoutService.on('checkCompleted', (checked, timedOut) => {
        checkEvents.push({ checked, timedOut });
      });

      await timeoutService.checkTimeouts();

      // Note: After timeout, the expired session is removed from active sessions
      // So checked count reflects sessions at start of check
      expect(checkEvents).toHaveLength(1);
      expect(checkEvents[0].timedOut).toBe(1);
    });
  });

  describe('error handling', () => {
    it('continues processing after adapter.stop throws', async () => {
      // Override adapter to throw on stop
      const errorAdapter = createMockAdapter('claude-code');
      let stopCallCount = 0;
      errorAdapter.stop = async (sessionId: string, graceful = true) => {
        stopCallCount++;
        if (stopCallCount === 1) {
          throw new Error('Stop failed');
        }
        errorAdapter.stopCalls.push({ sessionId, graceful });
      };

      const errorRegistry = createMockRegistry(errorAdapter);
      const errorTimeoutService = new TimeoutService(
        sessionManager,
        errorRegistry,
        configService
      );

      // Create two sessions that should timeout
      for (let i = 0; i < 2; i++) {
        const contract = createTestContract({
          task_id: `task-${i}`,
          constraints: { timeout_minutes: 1 },
        });
        const session = sessionManager.createSession(contract);
        sessionManager.startSession(session.id, 12345 + i, `/worktree${i}`);
        const sessionInfo = sessionManager.getSession(session.id)!;
        sessionInfo.startedAt = new Date(Date.now() - 5 * 60 * 1000);
      }

      await errorTimeoutService.checkTimeouts();

      // Should have attempted both stops
      expect(stopCallCount).toBe(2);

      // Error is logged via pino - behavior verified by both stops being attempted
    });

    it('marks session as failed with timeout message', async () => {
      const contract = createTestContract({
        constraints: { timeout_minutes: 1 },
      });
      const session = sessionManager.createSession(contract);
      sessionManager.startSession(session.id, 12345, '/path/to/worktree');

      const sessionInfo = sessionManager.getSession(session.id)!;
      sessionInfo.startedAt = new Date(Date.now() - 3 * 60 * 1000);

      await timeoutService.checkTimeouts();

      // Session should be failed
      const dbSession = db.getSession(session.id);
      expect(dbSession?.status).toBe('failed');
      expect(dbSession?.error_message).toContain('Timeout after');
      expect(dbSession?.error_message).toContain('minutes');
    });
  });

  describe('periodic checking', () => {
    it('runs periodic checks when started', async () => {
      const contract = createTestContract({
        constraints: { timeout_minutes: 1 },
      });
      const session = sessionManager.createSession(contract);
      sessionManager.startSession(session.id, 12345, '/path/to/worktree');

      const sessionInfo = sessionManager.getSession(session.id)!;
      sessionInfo.startedAt = new Date(Date.now() - 5 * 60 * 1000);

      timeoutService.start();

      // Wait for at least one check interval
      await new Promise((resolve) => setTimeout(resolve, 150));

      expect(adapter.stopCalls.length).toBeGreaterThanOrEqual(1);
    });
  });

  describe('session state preservation', () => {
    it('preserves worktree for failed sessions (does not delete)', async () => {
      const contract = createTestContract({
        constraints: { timeout_minutes: 1 },
      });
      const session = sessionManager.createSession(contract);
      const worktreePath = '/path/to/worktree';
      sessionManager.startSession(session.id, 12345, worktreePath);

      const sessionInfo = sessionManager.getSession(session.id)!;
      sessionInfo.startedAt = new Date(Date.now() - 5 * 60 * 1000);

      await timeoutService.checkTimeouts();

      // Session should be failed but worktree path should be preserved
      const dbSession = db.getSession(session.id);
      expect(dbSession?.status).toBe('failed');
      expect(dbSession?.worktree_path).toBe(worktreePath);
    });
  });

  describe('integration with SessionManager', () => {
    it('session is removed from active sessions after timeout', async () => {
      const contract = createTestContract({
        constraints: { timeout_minutes: 1 },
      });
      const session = sessionManager.createSession(contract);
      sessionManager.startSession(session.id, 12345, '/path/to/worktree');

      const sessionInfo = sessionManager.getSession(session.id)!;
      sessionInfo.startedAt = new Date(Date.now() - 5 * 60 * 1000);

      expect(sessionManager.getSession(session.id)).toBeDefined();
      expect(sessionManager.getActiveSessions().length).toBe(1);

      await timeoutService.checkTimeouts();

      // Session should be removed from active tracking
      expect(sessionManager.getSession(session.id)).toBeUndefined();
      expect(sessionManager.getActiveSessions().length).toBe(0);
    });

    it('works correctly with SessionManager events', async () => {
      const failedSessions: SessionInfo[] = [];
      sessionManager.on('sessionFailed', (session) => {
        failedSessions.push(session);
      });

      const contract = createTestContract({
        constraints: { timeout_minutes: 1 },
      });
      const session = sessionManager.createSession(contract);
      sessionManager.startSession(session.id, 12345, '/path/to/worktree');

      const sessionInfo = sessionManager.getSession(session.id)!;
      sessionInfo.startedAt = new Date(Date.now() - 5 * 60 * 1000);

      await timeoutService.checkTimeouts();

      expect(failedSessions).toHaveLength(1);
      expect(failedSessions[0].id).toBe(session.id);
      expect(failedSessions[0].error).toContain('Timeout');
    });
  });

  describe('multi-adapter support', () => {
    it('timeout uses correct adapter for Codex session', async () => {
      // Create separate adapters for each agent type
      const claudeAdapter = createMockAdapter('claude-code');
      const codexAdapter = createMockAdapter('codex');
      const multiRegistry = createMockRegistry(claudeAdapter, codexAdapter);

      const multiTimeoutService = new TimeoutService(
        sessionManager,
        multiRegistry,
        configService,
        { checkIntervalMs: 100 }
      );

      // Create a Codex session that will timeout
      const contract = createTestContract({
        agent_type: 'codex',
        constraints: { timeout_minutes: 1 },
      });
      const session = sessionManager.createSession(contract);
      sessionManager.startSession(session.id, 12345, '/path/to/worktree');

      // Set startedAt to be past timeout
      const sessionInfo = sessionManager.getSession(session.id)!;
      sessionInfo.startedAt = new Date(Date.now() - 5 * 60 * 1000);

      await multiTimeoutService.checkTimeouts();

      // Codex adapter should have been called, not Claude
      expect(codexAdapter.stopCalls).toHaveLength(1);
      expect(codexAdapter.stopCalls[0]).toEqual({
        sessionId: session.id,
        graceful: true,
      });
      expect(claudeAdapter.stopCalls).toHaveLength(0);
    });

    it('timeout uses claude-code adapter for session without explicit agent_type', async () => {
      // Create separate adapters for each agent type
      const claudeAdapter = createMockAdapter('claude-code');
      const codexAdapter = createMockAdapter('codex');
      const multiRegistry = createMockRegistry(claudeAdapter, codexAdapter);

      const multiTimeoutService = new TimeoutService(
        sessionManager,
        multiRegistry,
        configService,
        { checkIntervalMs: 100 }
      );

      // Create a session without explicit agent_type (defaults to claude-code)
      const contract = createTestContract({
        constraints: { timeout_minutes: 1 },
      });
      // Ensure agent_type is undefined
      delete (contract as { agent_type?: AgentType }).agent_type;

      const session = sessionManager.createSession(contract);
      sessionManager.startSession(session.id, 12345, '/path/to/worktree');

      // Set startedAt to be past timeout
      const sessionInfo = sessionManager.getSession(session.id)!;
      sessionInfo.startedAt = new Date(Date.now() - 5 * 60 * 1000);

      await multiTimeoutService.checkTimeouts();

      // Claude adapter should have been called (default), not Codex
      expect(claudeAdapter.stopCalls).toHaveLength(1);
      expect(claudeAdapter.stopCalls[0].sessionId).toBe(session.id);
      expect(codexAdapter.stopCalls).toHaveLength(0);
    });

    it('logs error and skips termination when adapter not found for agent type', async () => {
      // Registry with only claude-code adapter
      const claudeOnlyRegistry = createMockRegistry(createMockAdapter('claude-code'));

      const singleAdapterTimeoutService = new TimeoutService(
        sessionManager,
        claudeOnlyRegistry,
        configService,
        { checkIntervalMs: 100 }
      );

      // Create a Codex session (but no Codex adapter is registered)
      const contract = createTestContract({
        agent_type: 'codex',
        constraints: { timeout_minutes: 1 },
      });
      const session = sessionManager.createSession(contract);
      sessionManager.startSession(session.id, 12345, '/path/to/worktree');

      // Set startedAt to be past timeout
      const sessionInfo = sessionManager.getSession(session.id)!;
      sessionInfo.startedAt = new Date(Date.now() - 5 * 60 * 1000);

      // Should not throw, just log error and skip
      await singleAdapterTimeoutService.checkTimeouts();

      // Session should still exist (not terminated due to missing adapter)
      expect(sessionManager.getSession(session.id)).toBeDefined();
    });

    it('handles mixed sessions with different agent types', async () => {
      // Create separate adapters for each agent type
      const claudeAdapter = createMockAdapter('claude-code');
      const codexAdapter = createMockAdapter('codex');
      const multiRegistry = createMockRegistry(claudeAdapter, codexAdapter);

      const multiTimeoutService = new TimeoutService(
        sessionManager,
        multiRegistry,
        configService,
        { checkIntervalMs: 100 }
      );

      // Create a Claude Code session
      const claudeContract = createTestContract({
        task_id: 'claude-task',
        agent_type: 'claude-code',
        constraints: { timeout_minutes: 1 },
      });
      const claudeSession = sessionManager.createSession(claudeContract);
      sessionManager.startSession(claudeSession.id, 12345, '/path/to/worktree1');
      sessionManager.getSession(claudeSession.id)!.startedAt = new Date(Date.now() - 5 * 60 * 1000);

      // Create a Codex session
      const codexContract = createTestContract({
        task_id: 'codex-task',
        agent_type: 'codex',
        constraints: { timeout_minutes: 1 },
      });
      const codexSession = sessionManager.createSession(codexContract);
      sessionManager.startSession(codexSession.id, 12346, '/path/to/worktree2');
      sessionManager.getSession(codexSession.id)!.startedAt = new Date(Date.now() - 5 * 60 * 1000);

      await multiTimeoutService.checkTimeouts();

      // Each adapter should have received the stop call for its respective session
      expect(claudeAdapter.stopCalls).toHaveLength(1);
      expect(claudeAdapter.stopCalls[0].sessionId).toBe(claudeSession.id);

      expect(codexAdapter.stopCalls).toHaveLength(1);
      expect(codexAdapter.stopCalls[0].sessionId).toBe(codexSession.id);
    });
  });
});
