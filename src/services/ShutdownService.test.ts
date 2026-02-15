/**
 * Unit tests for ShutdownService.
 */

import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { createServer, type Server } from 'http';
import { DatabaseService } from './DatabaseService.js';
import { SessionManager } from '../SessionManager.js';
import { ShutdownService, registerShutdownHandlers } from './ShutdownService.js';
import { WorkQueueService } from './WorkQueueService.js';
import { ConfigService } from './ConfigService.js';
import { AdapterRegistry } from '../adapters/AdapterRegistry.js';
import type { AgentAdapter, SessionStatus, SessionHandle } from '../adapters/types.js';
import type { WorkContract, AgentType } from '../types.js';

// ============================================================================
// Mocks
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

    async start(): Promise<SessionHandle> {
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
 * Mock WebSocket server.
 */
function createMockWsServer(): { close: Mock; closeCalled: boolean } {
  const mock = {
    closeCalled: false,
    close: vi.fn(() => {
      mock.closeCalled = true;
    }),
  };
  return mock;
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

/**
 * Mock WorkQueueService with a pause method.
 */
function createMockWorkQueueService(): { pause: Mock; isPaused: () => boolean; paused: boolean } {
  const mock = {
    paused: false,
    pause: vi.fn(() => {
      mock.paused = true;
    }),
    isPaused: () => mock.paused,
  };
  return mock;
}

// ============================================================================
// Tests
// ============================================================================

describe('ShutdownService', () => {
  let db: DatabaseService;
  let sessionManager: SessionManager;
  let adapter: ReturnType<typeof createMockAdapter>;
  let registry: AdapterRegistry;
  let configService: ConfigService;
  let mockWsServer: ReturnType<typeof createMockWsServer>;
  let mockQueue: ReturnType<typeof createMockWorkQueueService>;
  let httpServer: Server;
  let tempDir: string;

  beforeEach(() => {
    // Create temp directory and database
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-shutdown-test-'));
    const dbPath = path.join(tempDir, 'test.db');
    const migrationsDir = path.resolve(import.meta.dirname, '..', '..', 'migrations');

    db = new DatabaseService(dbPath, migrationsDir);
    db.runMigrations();

    // Create config file with shutdown timeout
    const configPath = path.join(tempDir, 'config.json');
    fs.writeFileSync(
      configPath,
      JSON.stringify({ shutdown_timeout_seconds: 5 })
    );
    configService = new ConfigService(tempDir);

    sessionManager = new SessionManager(db, null);
    adapter = createMockAdapter('claude-code');
    registry = createMockRegistry(adapter);
    mockWsServer = createMockWsServer();
    mockQueue = createMockWorkQueueService();
    httpServer = createServer();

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
    // Restore mocks first so db.close() works properly
    vi.restoreAllMocks();
    try {
      db.close();
    } catch {
      // Ignore errors - the database may already be closed by the test
    }
    httpServer.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  describe('isShuttingDown()', () => {
    it('returns false initially', () => {
      const shutdownService = new ShutdownService(
        {
          sessionManager,
          queue: mockQueue as unknown as WorkQueueService,
          db,
          registry,
          wsServer: mockWsServer,
          httpServer,
          config: configService,
        },
        { exitProcess: false }
      );

      expect(shutdownService.isShuttingDown()).toBe(false);
    });

    it('returns true after shutdown is initiated', async () => {
      const shutdownService = new ShutdownService(
        {
          sessionManager,
          queue: mockQueue as unknown as WorkQueueService,
          db,
          registry,
          wsServer: mockWsServer,
          httpServer,
          config: configService,
        },
        { exitProcess: false, timeoutSeconds: 0 }
      );

      const shutdownPromise = shutdownService.shutdown('SIGTERM');
      expect(shutdownService.isShuttingDown()).toBe(true);
      await shutdownPromise;
    });
  });

  describe('shutdown()', () => {
    it('is idempotent - subsequent calls are ignored', async () => {
      const shutdownService = new ShutdownService(
        {
          sessionManager,
          queue: mockQueue as unknown as WorkQueueService,
          db,
          registry,
          wsServer: mockWsServer,
          httpServer,
          config: configService,
        },
        { exitProcess: false, timeoutSeconds: 0 }
      );

      // First shutdown
      await shutdownService.shutdown('SIGTERM');

      // Second shutdown should be a no-op
      const pauseCallsBefore = mockQueue.pause.mock.calls.length;
      await shutdownService.shutdown('SIGINT');
      const pauseCallsAfter = mockQueue.pause.mock.calls.length;

      // Should not have called pause again
      expect(pauseCallsAfter).toBe(pauseCallsBefore);
    });

    it('pauses the work queue', async () => {
      const shutdownService = new ShutdownService(
        {
          sessionManager,
          queue: mockQueue as unknown as WorkQueueService,
          db,
          registry,
          wsServer: mockWsServer,
          httpServer,
          config: configService,
        },
        { exitProcess: false, timeoutSeconds: 0 }
      );

      await shutdownService.shutdown('SIGTERM');

      expect(mockQueue.pause).toHaveBeenCalledTimes(1);
    });

    it('closes WebSocket server', async () => {
      const shutdownService = new ShutdownService(
        {
          sessionManager,
          queue: mockQueue as unknown as WorkQueueService,
          db,
          registry,
          wsServer: mockWsServer,
          httpServer,
          config: configService,
        },
        { exitProcess: false, timeoutSeconds: 0 }
      );

      await shutdownService.shutdown('SIGTERM');

      expect(mockWsServer.close).toHaveBeenCalledTimes(1);
    });

    it('closes HTTP server', async () => {
      const closeSpy = vi.spyOn(httpServer, 'close');

      const shutdownService = new ShutdownService(
        {
          sessionManager,
          queue: mockQueue as unknown as WorkQueueService,
          db,
          registry,
          wsServer: mockWsServer,
          httpServer,
          config: configService,
        },
        { exitProcess: false, timeoutSeconds: 0 }
      );

      await shutdownService.shutdown('SIGTERM');

      expect(closeSpy).toHaveBeenCalled();
    });

    it('closes database connection', async () => {
      const closeSpy = vi.spyOn(db, 'close');

      const shutdownService = new ShutdownService(
        {
          sessionManager,
          queue: mockQueue as unknown as WorkQueueService,
          db,
          registry,
          wsServer: mockWsServer,
          httpServer,
          config: configService,
        },
        { exitProcess: false, timeoutSeconds: 0 }
      );

      await shutdownService.shutdown('SIGTERM');

      expect(closeSpy).toHaveBeenCalled();
    });

    it('runs additional cleanup functions', async () => {
      const cleanupFn1 = vi.fn();
      const cleanupFn2 = vi.fn().mockResolvedValue(undefined);

      const shutdownService = new ShutdownService(
        {
          sessionManager,
          queue: mockQueue as unknown as WorkQueueService,
          db,
          registry,
          wsServer: mockWsServer,
          httpServer,
          config: configService,
          additionalCleanup: [cleanupFn1, cleanupFn2],
        },
        { exitProcess: false, timeoutSeconds: 0 }
      );

      await shutdownService.shutdown('SIGTERM');

      expect(cleanupFn1).toHaveBeenCalledTimes(1);
      expect(cleanupFn2).toHaveBeenCalledTimes(1);
    });

    it('continues cleanup even if one function fails', async () => {
      const cleanupFn1 = vi.fn().mockRejectedValue(new Error('Cleanup error'));
      const cleanupFn2 = vi.fn();

      const shutdownService = new ShutdownService(
        {
          sessionManager,
          queue: mockQueue as unknown as WorkQueueService,
          db,
          registry,
          wsServer: mockWsServer,
          httpServer,
          config: configService,
          additionalCleanup: [cleanupFn1, cleanupFn2],
        },
        { exitProcess: false, timeoutSeconds: 0 }
      );

      await shutdownService.shutdown('SIGTERM');

      expect(cleanupFn1).toHaveBeenCalledTimes(1);
      expect(cleanupFn2).toHaveBeenCalledTimes(1);
      // Error is logged via pino - behavior verified by both cleanup functions being called
    });
  });

  describe('waiting for sessions', () => {
    it('completes immediately when no sessions are running', async () => {
      const shutdownService = new ShutdownService(
        {
          sessionManager,
          queue: mockQueue as unknown as WorkQueueService,
          db,
          registry,
          wsServer: mockWsServer,
          httpServer,
          config: configService,
        },
        { exitProcess: false, timeoutSeconds: 5 }
      );

      const startTime = Date.now();
      await shutdownService.shutdown('SIGTERM');
      const elapsed = Date.now() - startTime;

      // Should complete quickly without waiting
      expect(elapsed).toBeLessThan(1000);
    });

    it('waits for running sessions to complete', async () => {
      // Create a running session
      const contract = createTestContract();
      const session = sessionManager.createSession(contract);
      sessionManager.startSession(session.id, 12345, '/path/to/worktree');

      const shutdownService = new ShutdownService(
        {
          sessionManager,
          queue: mockQueue as unknown as WorkQueueService,
          db,
          registry,
          wsServer: mockWsServer,
          httpServer,
          config: configService,
        },
        { exitProcess: false, timeoutSeconds: 2, pollIntervalMs: 100 }
      );

      // Start shutdown and mark session complete after a short delay
      const shutdownPromise = shutdownService.shutdown('SIGTERM');

      // Simulate session completing after 200ms
      setTimeout(() => {
        sessionManager.failSession(session.id, 'Test complete');
      }, 200);

      await shutdownPromise;

      // Should have completed without force-killing (adapter.stop not called with graceful=false)
      expect(adapter.stopCalls.filter((c) => !c.graceful)).toHaveLength(0);
    });

    it('force-kills sessions after timeout', async () => {
      // Create a running session that won't complete
      const contract = createTestContract();
      const session = sessionManager.createSession(contract);
      sessionManager.startSession(session.id, 12345, '/path/to/worktree');

      const shutdownService = new ShutdownService(
        {
          sessionManager,
          queue: mockQueue as unknown as WorkQueueService,
          db,
          registry,
          wsServer: mockWsServer,
          httpServer,
          config: configService,
        },
        { exitProcess: false, timeoutSeconds: 1, pollIntervalMs: 100 }
      );

      await shutdownService.shutdown('SIGTERM');

      // Should have called stop with graceful=false (force kill)
      expect(adapter.stopCalls.filter((c) => !c.graceful).length).toBeGreaterThanOrEqual(1);
    });

    it('uses configured shutdown_timeout_seconds from config', async () => {
      // Update config to have longer timeout
      const configPath = path.join(tempDir, 'config.json');
      fs.writeFileSync(
        configPath,
        JSON.stringify({ shutdown_timeout_seconds: 10 })
      );
      configService.clearCache();

      // Create a running session
      const contract = createTestContract();
      const session = sessionManager.createSession(contract);
      sessionManager.startSession(session.id, 12345, '/path/to/worktree');

      const shutdownService = new ShutdownService(
        {
          sessionManager,
          queue: mockQueue as unknown as WorkQueueService,
          db,
          registry,
          wsServer: mockWsServer,
          httpServer,
          config: configService,
        },
        { exitProcess: false, pollIntervalMs: 100 }
      );

      const startTime = Date.now();

      // Simulate session completing after 200ms
      setTimeout(() => {
        sessionManager.failSession(session.id, 'Test complete');
      }, 200);

      await shutdownService.shutdown('SIGTERM');
      const elapsed = Date.now() - startTime;

      // Should complete quickly because session ended before timeout
      expect(elapsed).toBeLessThan(1000);
    });

    it('uses default timeout when config is missing', async () => {
      // Remove config file
      fs.unlinkSync(path.join(tempDir, 'config.json'));
      const freshConfigService = new ConfigService(tempDir);

      const shutdownService = new ShutdownService(
        {
          sessionManager,
          queue: mockQueue as unknown as WorkQueueService,
          db,
          registry,
          wsServer: mockWsServer,
          httpServer,
          config: freshConfigService,
        },
        { exitProcess: false, pollIntervalMs: 100 }
      );

      // Should not throw and should use default timeout
      await shutdownService.shutdown('SIGTERM');
      expect(mockQueue.pause).toHaveBeenCalled();
    });
  });

  describe('events', () => {
    it('emits shutdownStarted event', async () => {
      const shutdownService = new ShutdownService(
        {
          sessionManager,
          queue: mockQueue as unknown as WorkQueueService,
          db,
          registry,
          wsServer: mockWsServer,
          httpServer,
          config: configService,
        },
        { exitProcess: false, timeoutSeconds: 0 }
      );

      const events: string[] = [];
      shutdownService.on('shutdownStarted', (signal) => {
        events.push(signal);
      });

      await shutdownService.shutdown('SIGTERM');

      expect(events).toContain('SIGTERM');
    });

    it('emits sessionsComplete event', async () => {
      const shutdownService = new ShutdownService(
        {
          sessionManager,
          queue: mockQueue as unknown as WorkQueueService,
          db,
          registry,
          wsServer: mockWsServer,
          httpServer,
          config: configService,
        },
        { exitProcess: false, timeoutSeconds: 0 }
      );

      const events: Array<{ graceful: boolean; remaining: number }> = [];
      shutdownService.on('sessionsComplete', (graceful, remaining) => {
        events.push({ graceful, remaining });
      });

      await shutdownService.shutdown('SIGTERM');

      expect(events).toHaveLength(1);
      expect(events[0].graceful).toBe(true);
      expect(events[0].remaining).toBe(0);
    });

    it('emits shutdownComplete event', async () => {
      const shutdownService = new ShutdownService(
        {
          sessionManager,
          queue: mockQueue as unknown as WorkQueueService,
          db,
          registry,
          wsServer: mockWsServer,
          httpServer,
          config: configService,
        },
        { exitProcess: false, timeoutSeconds: 0 }
      );

      const events: boolean[] = [];
      shutdownService.on('shutdownComplete', () => {
        events.push(true);
      });

      await shutdownService.shutdown('SIGTERM');

      expect(events).toHaveLength(1);
    });

    it('emits sessionsComplete with graceful=false when timeout exceeded', async () => {
      // Create a running session that won't complete
      const contract = createTestContract();
      const session = sessionManager.createSession(contract);
      sessionManager.startSession(session.id, 12345, '/path/to/worktree');

      const shutdownService = new ShutdownService(
        {
          sessionManager,
          queue: mockQueue as unknown as WorkQueueService,
          db,
          registry,
          wsServer: mockWsServer,
          httpServer,
          config: configService,
        },
        { exitProcess: false, timeoutSeconds: 1, pollIntervalMs: 100 }
      );

      const events: Array<{ graceful: boolean; remaining: number }> = [];
      shutdownService.on('sessionsComplete', (graceful, remaining) => {
        events.push({ graceful, remaining });
      });

      await shutdownService.shutdown('SIGTERM');

      expect(events).toHaveLength(1);
      expect(events[0].graceful).toBe(false);
      expect(events[0].remaining).toBe(1);
    });
  });

  describe('error handling', () => {
    it('handles WebSocket close error gracefully', async () => {
      const errorWsServer = {
        close: vi.fn(() => {
          throw new Error('WS close error');
        }),
      };

      const shutdownService = new ShutdownService(
        {
          sessionManager,
          queue: mockQueue as unknown as WorkQueueService,
          db,
          registry,
          wsServer: errorWsServer,
          httpServer,
          config: configService,
        },
        { exitProcess: false, timeoutSeconds: 0 }
      );

      // Should not throw - error is logged via pino
      await shutdownService.shutdown('SIGTERM');
      // Behavior verified by shutdown completing without throwing
    });

    it('handles database close error gracefully', async () => {
      vi.spyOn(db, 'close').mockImplementation(() => {
        throw new Error('DB close error');
      });

      const shutdownService = new ShutdownService(
        {
          sessionManager,
          queue: mockQueue as unknown as WorkQueueService,
          db,
          registry,
          wsServer: mockWsServer,
          httpServer,
          config: configService,
        },
        { exitProcess: false, timeoutSeconds: 0 }
      );

      // Should not throw - error is logged via pino
      await shutdownService.shutdown('SIGTERM');
      // Behavior verified by shutdown completing without throwing
    });

    it('handles session stop error during force-kill', async () => {
      // Create a running session
      const contract = createTestContract();
      const session = sessionManager.createSession(contract);
      sessionManager.startSession(session.id, 12345, '/path/to/worktree');

      // Make adapter.stop throw
      adapter.stop = vi.fn().mockRejectedValue(new Error('Stop error'));

      const shutdownService = new ShutdownService(
        {
          sessionManager,
          queue: mockQueue as unknown as WorkQueueService,
          db,
          registry,
          wsServer: mockWsServer,
          httpServer,
          config: configService,
        },
        { exitProcess: false, timeoutSeconds: 1, pollIntervalMs: 100 }
      );

      // Should not throw - error is logged via pino
      await shutdownService.shutdown('SIGTERM');
      // Behavior verified by shutdown completing without throwing
    });
  });

  describe('registerShutdownHandlers()', () => {
    it('registers SIGTERM handler', () => {
      const onSpy = vi.spyOn(process, 'on');

      const shutdownService = new ShutdownService(
        {
          sessionManager,
          queue: mockQueue as unknown as WorkQueueService,
          db,
          registry,
          wsServer: mockWsServer,
          httpServer,
          config: configService,
        },
        { exitProcess: false }
      );

      registerShutdownHandlers(shutdownService);

      expect(onSpy).toHaveBeenCalledWith('SIGTERM', expect.any(Function));
    });

    it('registers SIGINT handler', () => {
      const onSpy = vi.spyOn(process, 'on');

      const shutdownService = new ShutdownService(
        {
          sessionManager,
          queue: mockQueue as unknown as WorkQueueService,
          db,
          registry,
          wsServer: mockWsServer,
          httpServer,
          config: configService,
        },
        { exitProcess: false }
      );

      registerShutdownHandlers(shutdownService);

      expect(onSpy).toHaveBeenCalledWith('SIGINT', expect.any(Function));
    });
  });

  describe('exit code', () => {
    it('calls process.exit(0) on successful shutdown when exitProcess is true', async () => {
      const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);

      const shutdownService = new ShutdownService(
        {
          sessionManager,
          queue: mockQueue as unknown as WorkQueueService,
          db,
          registry,
          wsServer: mockWsServer,
          httpServer,
          config: configService,
        },
        { exitProcess: true, timeoutSeconds: 0 }
      );

      await shutdownService.shutdown('SIGTERM');

      expect(exitSpy).toHaveBeenCalledWith(0);
    });

    it('does not call process.exit when exitProcess is false', async () => {
      const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);

      const shutdownService = new ShutdownService(
        {
          sessionManager,
          queue: mockQueue as unknown as WorkQueueService,
          db,
          registry,
          wsServer: mockWsServer,
          httpServer,
          config: configService,
        },
        { exitProcess: false, timeoutSeconds: 0 }
      );

      await shutdownService.shutdown('SIGTERM');

      expect(exitSpy).not.toHaveBeenCalled();
    });
  });

  describe('multi-adapter support', () => {
    it('shutdown uses correct adapter for Codex session', async () => {
      // Create separate adapters for each agent type
      const claudeAdapter = createMockAdapter('claude-code');
      const codexAdapter = createMockAdapter('codex');
      const multiRegistry = createMockRegistry(claudeAdapter, codexAdapter);

      // Create a running Codex session
      const contract = createTestContract({ agent_type: 'codex' });
      const session = sessionManager.createSession(contract);
      sessionManager.startSession(session.id, 12345, '/path/to/worktree');

      const shutdownService = new ShutdownService(
        {
          sessionManager,
          queue: mockQueue as unknown as WorkQueueService,
          db,
          registry: multiRegistry,
          wsServer: mockWsServer,
          httpServer,
          config: configService,
        },
        { exitProcess: false, timeoutSeconds: 1, pollIntervalMs: 100 }
      );

      await shutdownService.shutdown('SIGTERM');

      // Codex adapter should have been called, not Claude
      expect(codexAdapter.stopCalls).toHaveLength(1);
      expect(codexAdapter.stopCalls[0]).toEqual({
        sessionId: session.id,
        graceful: false, // Force kill during shutdown
      });
      expect(claudeAdapter.stopCalls).toHaveLength(0);
    });

    it('shutdown uses claude-code adapter for session without explicit agent_type', async () => {
      // Create separate adapters for each agent type
      const claudeAdapter = createMockAdapter('claude-code');
      const codexAdapter = createMockAdapter('codex');
      const multiRegistry = createMockRegistry(claudeAdapter, codexAdapter);

      // Create a running session without agent_type (defaults to claude-code)
      const contract = createTestContract();
      // Ensure no agent_type is set (undefined defaults to claude-code)
      delete (contract as unknown as Record<string, unknown>).agent_type;
      const session = sessionManager.createSession(contract);
      sessionManager.startSession(session.id, 12345, '/path/to/worktree');

      const shutdownService = new ShutdownService(
        {
          sessionManager,
          queue: mockQueue as unknown as WorkQueueService,
          db,
          registry: multiRegistry,
          wsServer: mockWsServer,
          httpServer,
          config: configService,
        },
        { exitProcess: false, timeoutSeconds: 1, pollIntervalMs: 100 }
      );

      await shutdownService.shutdown('SIGTERM');

      // Claude adapter should have been called (default), not Codex
      expect(claudeAdapter.stopCalls).toHaveLength(1);
      expect(claudeAdapter.stopCalls[0].sessionId).toBe(session.id);
      expect(codexAdapter.stopCalls).toHaveLength(0);
    });

    it('logs error and skips termination when adapter not found for agent type', async () => {
      // Registry with only claude-code adapter
      const claudeOnlyRegistry = createMockRegistry(createMockAdapter('claude-code'));

      // Create a Codex session (but no Codex adapter is registered)
      const contract = createTestContract({ agent_type: 'codex' });
      const session = sessionManager.createSession(contract);
      sessionManager.startSession(session.id, 12345, '/path/to/worktree');

      const shutdownService = new ShutdownService(
        {
          sessionManager,
          queue: mockQueue as unknown as WorkQueueService,
          db,
          registry: claudeOnlyRegistry,
          wsServer: mockWsServer,
          httpServer,
          config: configService,
        },
        { exitProcess: false, timeoutSeconds: 1, pollIntervalMs: 100 }
      );

      // Should not throw - error is logged and session is skipped
      await shutdownService.shutdown('SIGTERM');

      // Session should still be in the session manager (not stopped via manager)
      // since we couldn't find an adapter for it
      const sessionInfo = sessionManager.getSession(session.id);
      // The session status will still be 'running' since we couldn't stop it
      expect(sessionInfo?.status).toBe('running');
    });

    it('shutdown terminates sessions from multiple adapters', async () => {
      // Create separate adapters for each agent type
      const claudeAdapter = createMockAdapter('claude-code');
      const codexAdapter = createMockAdapter('codex');
      const multiRegistry = createMockRegistry(claudeAdapter, codexAdapter);

      // Create a Claude session
      const claudeContract = createTestContract({
        task_id: 'claude-task',
        agent_type: 'claude-code',
      });
      const claudeSession = sessionManager.createSession(claudeContract);
      sessionManager.startSession(claudeSession.id, 12345, '/path/to/worktree1');

      // Create a Codex session
      const codexContract = createTestContract({
        task_id: 'codex-task',
        agent_type: 'codex',
      });
      const codexSession = sessionManager.createSession(codexContract);
      sessionManager.startSession(codexSession.id, 12346, '/path/to/worktree2');

      const shutdownService = new ShutdownService(
        {
          sessionManager,
          queue: mockQueue as unknown as WorkQueueService,
          db,
          registry: multiRegistry,
          wsServer: mockWsServer,
          httpServer,
          config: configService,
        },
        { exitProcess: false, timeoutSeconds: 1, pollIntervalMs: 100 }
      );

      await shutdownService.shutdown('SIGTERM');

      // Each adapter should have received the stop call for its respective session
      expect(claudeAdapter.stopCalls).toHaveLength(1);
      expect(claudeAdapter.stopCalls[0].sessionId).toBe(claudeSession.id);
      expect(claudeAdapter.stopCalls[0].graceful).toBe(false); // Force kill

      expect(codexAdapter.stopCalls).toHaveLength(1);
      expect(codexAdapter.stopCalls[0].sessionId).toBe(codexSession.id);
      expect(codexAdapter.stopCalls[0].graceful).toBe(false); // Force kill
    });
  });
});
