/**
 * Tests for WorkQueueService.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EventEmitter } from 'events';
import {
  WorkQueueService,
  QueueFullError,
  ValidationError,
  AdapterError,
} from './WorkQueueService.js';
import type { WorkContract, SessionInfo, AgentType } from '../types.js';
import type { SessionHandle, SessionStatus, HealthResult, AdapterCapability } from '../adapters/types.js';
import type { AdapterRegistry, CapabilityValidationResult } from '../adapters/AdapterRegistry.js';
import type { SessionManager } from '../SessionManager.js';
import type { DatabaseService } from './DatabaseService.js';
import type { ConfigService } from './ConfigService.js';
import type { GitService, WorktreeResult } from './GitService.js';

// ============================================================================
// Mock Helpers
// ============================================================================

function createMockContract(overrides: Partial<WorkContract> = {}): WorkContract {
  return {
    task_id: 'test-task-1',
    mode: 'automated',
    kind: 'implement',
    repo: '/test/repo',
    input: { prompt: 'Test task' },
    ...overrides,
  };
}

function createMockSession(contract: WorkContract, overrides: Partial<SessionInfo> = {}): SessionInfo {
  return {
    id: `session-${Math.random().toString(36).substring(7)}`,
    workContract: contract,
    status: 'queued',
    createdAt: new Date(),
    ...overrides,
  };
}

function createMockSessionHandle(sessionId: string): SessionHandle & { exitCallback?: (code: number, signal?: string) => void } {
  const handle: SessionHandle & { exitCallback?: (code: number, signal?: string) => void } = {
    sessionId,
    pid: Math.floor(Math.random() * 10000),
    worktreePath: `/data/worktrees/${sessionId}`,
    onExit(callback) {
      handle.exitCallback = callback;
    },
    onData() {},
  };
  return handle;
}

interface MockSessionManager extends EventEmitter {
  createSession: ReturnType<typeof vi.fn>;
  startSession: ReturnType<typeof vi.fn>;
  completeSession: ReturnType<typeof vi.fn>;
  failSession: ReturnType<typeof vi.fn>;
  stopSession: ReturnType<typeof vi.fn>;
  getSession: ReturnType<typeof vi.fn>;
  getActiveSessions: ReturnType<typeof vi.fn>;
  getRunningCount: ReturnType<typeof vi.fn>;
  sessions: Map<string, SessionInfo>;
}

function createMockSessionManager(): MockSessionManager {
  const emitter = new EventEmitter() as MockSessionManager;
  emitter.sessions = new Map();

  emitter.createSession = vi.fn((contract: WorkContract) => {
    const session = createMockSession(contract);
    emitter.sessions.set(session.id, session);
    return session;
  });

  emitter.startSession = vi.fn((id: string, pid: number, worktreePath: string) => {
    const session = emitter.sessions.get(id);
    if (session) {
      session.status = 'running';
      session.pid = pid;
      session.worktreePath = worktreePath;
      session.startedAt = new Date();
    }
  });

  emitter.completeSession = vi.fn(async (id: string, _exitCode: number) => {
    const session = emitter.sessions.get(id);
    if (session) {
      session.status = 'completed';
      session.completedAt = new Date();
      emitter.emit('sessionCompleted', session);
    }
  });

  emitter.failSession = vi.fn((id: string, error: string) => {
    const session = emitter.sessions.get(id);
    if (session) {
      session.status = 'failed';
      session.error = error;
      session.completedAt = new Date();
      emitter.emit('sessionFailed', session);
    }
  });

  emitter.stopSession = vi.fn(async (id: string) => {
    const session = emitter.sessions.get(id);
    if (session) {
      session.status = 'cancelled';
      session.completedAt = new Date();
    }
  });

  emitter.getSession = vi.fn((id: string) => emitter.sessions.get(id));

  emitter.getActiveSessions = vi.fn(() => {
    return Array.from(emitter.sessions.values()).filter(
      (s) => s.status === 'queued' || s.status === 'running'
    );
  });

  emitter.getRunningCount = vi.fn(() => {
    return Array.from(emitter.sessions.values()).filter((s) => s.status === 'running').length;
  });

  return emitter;
}

interface MockAdapter {
  type: string;
  capabilities: Set<string>;
  dependencies: string[];
  start: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
  getStatus: ReturnType<typeof vi.fn>;
  checkHealth: ReturnType<typeof vi.fn>;
  handles: Map<string, SessionHandle & { exitCallback?: (code: number, signal?: string) => void }>;
}

function createMockAdapter(type: AgentType = 'claude-code', caps: AdapterCapability[] = ['automated', 'interactive']): MockAdapter {
  const handles = new Map<string, SessionHandle & { exitCallback?: (code: number, signal?: string) => void }>();

  return {
    type,
    capabilities: new Set(caps),
    dependencies: [type === 'claude-code' ? 'claude' : 'codex'],
    handles,
    // Updated signature: sessionId is now the first parameter (C1 fix)
    // The adapter keys by sessionId (Dispatch UUID), not contract.task_id
    start: vi.fn(async (sessionId: string, _contract: WorkContract) => {
      const handle = createMockSessionHandle(sessionId);
      handles.set(sessionId, handle);
      return handle;
    }),
    stop: vi.fn(async (_sessionId: string) => {}),
    getStatus: vi.fn((_sessionId: string): SessionStatus | undefined => undefined),
    checkHealth: vi.fn(async (): Promise<HealthResult> => ({
      healthy: true,
      dependencies: [{ name: type === 'claude-code' ? 'claude' : 'codex', available: true }],
    })),
  };
}

interface MockAdapterRegistry {
  adapters: Map<string, MockAdapter>;
  get: ReturnType<typeof vi.fn>;
  getDefault: ReturnType<typeof vi.fn>;
  has: ReturnType<typeof vi.fn>;
  validateCapability: ReturnType<typeof vi.fn>;
  register: (adapter: MockAdapter) => void;
}

function createMockAdapterRegistry(): MockAdapterRegistry {
  const adapters = new Map<string, MockAdapter>();

  const registry: MockAdapterRegistry = {
    adapters,
    get: vi.fn((type: string) => adapters.get(type)),
    getDefault: vi.fn(() => adapters.get('claude-code')),
    has: vi.fn((type: string) => adapters.has(type)),
    validateCapability: vi.fn((agentType: string, mode: 'interactive' | 'automated'): CapabilityValidationResult => {
      const adapter = adapters.get(agentType);
      if (!adapter) {
        return { valid: false, error: `Unknown agent type: ${agentType}` };
      }
      if (!adapter.capabilities.has(mode)) {
        return { valid: false, error: `Adapter '${agentType}' does not support '${mode}' mode` };
      }
      return { valid: true };
    }),
    register: (adapter: MockAdapter) => {
      adapters.set(adapter.type, adapter);
    },
  };

  return registry;
}

interface MockDatabase {
  enqueue: ReturnType<typeof vi.fn>;
  dequeue: ReturnType<typeof vi.fn>;
  getQueueDepth: ReturnType<typeof vi.fn>;
  isQueued: ReturnType<typeof vi.fn>;
  getDatabase: ReturnType<typeof vi.fn>;
  queue: string[];
  sessionData: Map<string, { project_id: string | null }>;
}

function createMockDatabase(): MockDatabase {
  const queue: string[] = [];
  const sessionData = new Map<string, { project_id: string | null }>();

  const mockDb = {
    prepare: vi.fn((sql: string) => ({
      get: vi.fn((...args: unknown[]) => {
        // Simulate query for excluding projects
        if (sql.includes('work_queue wq') && sql.includes('NOT IN')) {
          const excludedProjects = args as string[];
          for (const sessionId of queue) {
            const data = sessionData.get(sessionId);
            if (!data?.project_id || !excludedProjects.includes(data.project_id)) {
              return { session_id: sessionId };
            }
          }
          return undefined;
        }
        return undefined;
      }),
      run: vi.fn((sessionId: string) => {
        const idx = queue.indexOf(sessionId);
        if (idx !== -1) {
          queue.splice(idx, 1);
        }
      }),
    })),
  };

  return {
    queue,
    sessionData,
    enqueue: vi.fn((sessionId: string) => {
      queue.push(sessionId);
    }),
    dequeue: vi.fn(() => {
      return queue.shift();
    }),
    getQueueDepth: vi.fn(() => queue.length),
    isQueued: vi.fn((sessionId: string) => queue.includes(sessionId)),
    getDatabase: vi.fn(() => mockDb),
  };
}

interface MockConfig {
  load: ReturnType<typeof vi.fn>;
  config: {
    max_concurrent_sessions: number;
    max_queue_depth: number;
  };
}

function createMockConfig(overrides: Partial<MockConfig['config']> = {}): MockConfig {
  const config = {
    max_concurrent_sessions: 5,
    max_queue_depth: 100,
    ...overrides,
  };

  return {
    config,
    load: vi.fn(() => config),
  };
}

interface MockGitService {
  validateRepository: ReturnType<typeof vi.fn>;
  createWorktree: ReturnType<typeof vi.fn>;
  removeWorktree: ReturnType<typeof vi.fn>;
}

function createMockGitService(): MockGitService {
  return {
    validateRepository: vi.fn(() => ({ success: true })),
    createWorktree: vi.fn((_repo: string, sessionId: string): WorktreeResult => ({
      success: true,
      worktreePath: `/data/worktrees/${sessionId}`,
      branch: `dispatch/${sessionId}`,
    })),
    removeWorktree: vi.fn(() => ({ success: true })),
  };
}

// ============================================================================
// Tests
// ============================================================================

describe('WorkQueueService', () => {
  let service: WorkQueueService;
  let sessionManager: MockSessionManager;
  let registry: MockAdapterRegistry;
  let claudeAdapter: MockAdapter;
  let codexAdapter: MockAdapter;
  let db: MockDatabase;
  let config: MockConfig;
  let gitService: MockGitService;

  beforeEach(() => {
    sessionManager = createMockSessionManager();
    registry = createMockAdapterRegistry();

    // Create and register adapters
    claudeAdapter = createMockAdapter('claude-code', ['automated', 'interactive']);
    codexAdapter = createMockAdapter('codex', ['automated']); // Codex only supports automated mode
    registry.register(claudeAdapter);
    registry.register(codexAdapter);

    db = createMockDatabase();
    config = createMockConfig();
    gitService = createMockGitService();

    service = new WorkQueueService(
      sessionManager as unknown as SessionManager,
      registry as unknown as AdapterRegistry,
      gitService as unknown as GitService,
      db as unknown as DatabaseService,
      config as unknown as ConfigService
    );
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  describe('submit()', () => {
    it('creates session record and enqueues', async () => {
      const contract = createMockContract();

      const result = await service.submit(contract);

      expect(result.sessionId).toBeDefined();
      expect(sessionManager.createSession).toHaveBeenCalledWith(
        expect.objectContaining(contract)
      );
      expect(db.enqueue).toHaveBeenCalledWith(result.sessionId);
    });

    it('emits workSubmitted event', async () => {
      const contract = createMockContract();
      const emitSpy = vi.fn();
      service.on('workSubmitted', emitSpy);

      await service.submit(contract);

      expect(emitSpy).toHaveBeenCalledWith(expect.objectContaining({
        workContract: expect.objectContaining(contract),
      }));
    });

    it('rejects invalid contracts', async () => {
      const invalidContract = { invalid: 'contract' } as unknown as WorkContract;

      await expect(service.submit(invalidContract)).rejects.toThrow(ValidationError);
    });

    it('rejects non-git repos at submit time', async () => {
      const contract = createMockContract({ repo: '/not-a-repo' });
      gitService.validateRepository.mockReturnValueOnce({
        success: false,
        error: 'Not a git repository: /not-a-repo',
      });

      await expect(service.submit(contract)).rejects.toThrow(ValidationError);
      expect(sessionManager.createSession).not.toHaveBeenCalled();
      expect(db.enqueue).not.toHaveBeenCalled();
    });

    it('rejects when queue is full (503)', async () => {
      config.config.max_queue_depth = 2;
      db.queue.push('s1', 's2');

      const contract = createMockContract();

      await expect(service.submit(contract)).rejects.toThrow(QueueFullError);
    });

    it('emits queueFull event when queue is at capacity', async () => {
      config.config.max_queue_depth = 2;
      db.queue.push('s1', 's2');

      const emitSpy = vi.fn();
      service.on('queueFull', emitSpy);

      const contract = createMockContract();

      await expect(service.submit(contract)).rejects.toThrow(QueueFullError);
      expect(emitSpy).toHaveBeenCalledWith(2);
    });

    it('validates contract fields', async () => {
      const contract = createMockContract({ input: { prompt: '' } });

      await expect(service.submit(contract)).rejects.toThrow(ValidationError);
    });
  });

  describe('processQueue()', () => {
    it('starts session when slot available', async () => {
      const contract = createMockContract();
      const result = await service.submit(contract);

      // Give setImmediate a chance to run
      await new Promise((r) => setImmediate(r));
      await service.processQueue();

      expect(claudeAdapter.start).toHaveBeenCalled();
      expect(sessionManager.startSession).toHaveBeenCalledWith(
        result.sessionId,
        expect.any(Number),
        expect.any(String)
      );
    });

    it('respects max_concurrent_sessions limit (default: 5)', async () => {
      config.config.max_concurrent_sessions = 2;

      // Submit 3 contracts
      const contracts = [
        createMockContract({ task_id: 'task-1' }),
        createMockContract({ task_id: 'task-2' }),
        createMockContract({ task_id: 'task-3' }),
      ];

      for (const c of contracts) {
        await service.submit(c);
      }

      // Process queue
      await service.processQueue();

      // Only 2 should be started
      expect(claudeAdapter.start).toHaveBeenCalledTimes(2);
      expect(db.getQueueDepth()).toBe(1);
    });

    it('starts multiple sessions up to limit in parallel', async () => {
      config.config.max_concurrent_sessions = 3;

      // Submit 5 contracts
      for (let i = 0; i < 5; i++) {
        await service.submit(createMockContract({ task_id: `task-${i}` }));
      }

      await service.processQueue();

      // Should start 3 (the limit)
      expect(claudeAdapter.start).toHaveBeenCalledTimes(3);
      expect(sessionManager.getRunningCount()).toBe(3);
    });

    it('does nothing when paused', async () => {
      service.pause();

      await service.submit(createMockContract());
      await service.processQueue();

      expect(claudeAdapter.start).not.toHaveBeenCalled();
    });
  });

  describe('auto-processing on session complete', () => {
    it('auto-processes when session completes (fills slot)', async () => {
      config.config.max_concurrent_sessions = 1;

      // Submit 2 contracts
      const result1 = await service.submit(createMockContract({ task_id: 'task-1' }));
      await service.submit(createMockContract({ task_id: 'task-2' }));

      await service.processQueue();

      // Only first should be started
      expect(claudeAdapter.start).toHaveBeenCalledTimes(1);

      // Simulate first session completing (handles are now keyed by Dispatch session ID)
      const handle = claudeAdapter.handles.get(result1.sessionId);
      expect(handle?.exitCallback).toBeDefined();
      handle?.exitCallback?.(0);

      // Wait for event handling
      await new Promise((r) => setImmediate(r));
      await new Promise((r) => setImmediate(r));

      // Second should now be started
      expect(claudeAdapter.start).toHaveBeenCalledTimes(2);
    });

    it('auto-processes when session fails', async () => {
      config.config.max_concurrent_sessions = 1;

      const result1 = await service.submit(createMockContract({ task_id: 'task-1' }));
      await service.submit(createMockContract({ task_id: 'task-2' }));

      await service.processQueue();

      // Simulate first session failing (handles are now keyed by Dispatch session ID)
      const handle = claudeAdapter.handles.get(result1.sessionId);
      handle?.exitCallback?.(1); // Non-zero exit code

      await new Promise((r) => setImmediate(r));
      await new Promise((r) => setImmediate(r));

      // Second should be started
      expect(claudeAdapter.start).toHaveBeenCalledTimes(2);
    });
  });

  describe('serial execution per project', () => {
    it('only runs one session per project at a time', async () => {
      config.config.max_concurrent_sessions = 5;

      // Submit 3 contracts for the same project
      const contracts = [
        createMockContract({ task_id: 'task-1', project_id: 'project-a' }),
        createMockContract({ task_id: 'task-2', project_id: 'project-a' }),
        createMockContract({ task_id: 'task-3', project_id: 'project-a' }),
      ];

      for (const c of contracts) {
        await service.submit(c);
        // Track project_id in mock database
        const sessions = Array.from(sessionManager.sessions.values());
        const lastSession = sessions[sessions.length - 1];
        db.sessionData.set(lastSession.id, { project_id: c.project_id || null });
      }

      await service.processQueue();

      // Only first should be started (project serialization)
      expect(claudeAdapter.start).toHaveBeenCalledTimes(1);
    });

    it('starts sessions from different projects in parallel', async () => {
      config.config.max_concurrent_sessions = 5;

      const contracts = [
        createMockContract({ task_id: 'task-1', project_id: 'project-a' }),
        createMockContract({ task_id: 'task-2', project_id: 'project-b' }),
        createMockContract({ task_id: 'task-3', project_id: 'project-c' }),
      ];

      for (const c of contracts) {
        await service.submit(c);
        const sessions = Array.from(sessionManager.sessions.values());
        const lastSession = sessions[sessions.length - 1];
        db.sessionData.set(lastSession.id, { project_id: c.project_id || null });
      }

      await service.processQueue();

      // All 3 should be started (different projects)
      expect(claudeAdapter.start).toHaveBeenCalledTimes(3);
    });

    it('sessions without project_id run in parallel', async () => {
      config.config.max_concurrent_sessions = 5;

      const contracts = [
        createMockContract({ task_id: 'task-1' }), // No project
        createMockContract({ task_id: 'task-2' }), // No project
        createMockContract({ task_id: 'task-3' }), // No project
      ];

      for (const c of contracts) {
        await service.submit(c);
        const sessions = Array.from(sessionManager.sessions.values());
        const lastSession = sessions[sessions.length - 1];
        db.sessionData.set(lastSession.id, { project_id: null });
      }

      await service.processQueue();

      // All 3 should be started (no project serialization)
      expect(claudeAdapter.start).toHaveBeenCalledTimes(3);
    });

    it('next project session starts when previous completes', async () => {
      config.config.max_concurrent_sessions = 5;

      const contracts = [
        createMockContract({ task_id: 'task-1', project_id: 'project-a' }),
        createMockContract({ task_id: 'task-2', project_id: 'project-a' }),
      ];

      const sessionIds: string[] = [];
      for (const c of contracts) {
        const result = await service.submit(c);
        sessionIds.push(result.sessionId);
        const sessions = Array.from(sessionManager.sessions.values());
        const lastSession = sessions[sessions.length - 1];
        db.sessionData.set(lastSession.id, { project_id: c.project_id || null });
      }

      await service.processQueue();

      expect(claudeAdapter.start).toHaveBeenCalledTimes(1);

      // Complete first session (handles are now keyed by Dispatch session ID)
      const handle = claudeAdapter.handles.get(sessionIds[0]);
      handle?.exitCallback?.(0);

      await new Promise((r) => setImmediate(r));
      await new Promise((r) => setImmediate(r));

      // Second should now start
      expect(claudeAdapter.start).toHaveBeenCalledTimes(2);
    });
  });

  describe('cancel()', () => {
    it('removes queued session from queue and marks cancelled', async () => {
      const contract = createMockContract();
      const result = await service.submit(contract);

      // Cancel before processing
      await service.cancel(result.sessionId);

      expect(sessionManager.stopSession).toHaveBeenCalledWith(result.sessionId);

      const session = sessionManager.getSession(result.sessionId);
      expect(session?.status).toBe('cancelled');
    });

    it('stops running session', async () => {
      const contract = createMockContract();
      const result = await service.submit(contract);

      await service.processQueue();

      // Session should be running now
      const session = sessionManager.getSession(result.sessionId);
      expect(session?.status).toBe('running');

      await service.cancel(result.sessionId);

      expect(claudeAdapter.stop).toHaveBeenCalledWith(result.sessionId, true);
      expect(sessionManager.stopSession).toHaveBeenCalledWith(result.sessionId);
    });

    it('emits workCancelled event', async () => {
      const emitSpy = vi.fn();
      service.on('workCancelled', emitSpy);

      const contract = createMockContract();
      const result = await service.submit(contract);

      await service.cancel(result.sessionId);

      expect(emitSpy).toHaveBeenCalledWith(result.sessionId);
    });
  });

  describe('pause() and resume()', () => {
    it('pause() stops processing', async () => {
      const contract = createMockContract();
      await service.submit(contract);

      service.pause();
      await service.processQueue();

      expect(claudeAdapter.start).not.toHaveBeenCalled();
      expect(service.isPaused()).toBe(true);
    });

    it('resume() continues processing', async () => {
      const contract = createMockContract();
      await service.submit(contract);

      service.pause();
      await service.processQueue();

      expect(claudeAdapter.start).not.toHaveBeenCalled();

      service.resume();

      // resume() triggers processQueue
      await new Promise((r) => setImmediate(r));

      expect(claudeAdapter.start).toHaveBeenCalled();
      expect(service.isPaused()).toBe(false);
    });
  });

  describe('getQueueStatus()', () => {
    it('returns accurate queue status', async () => {
      config.config.max_concurrent_sessions = 2;

      // Submit 3 contracts, start 2
      for (let i = 0; i < 3; i++) {
        await service.submit(createMockContract({ task_id: `task-${i}` }));
      }

      await service.processQueue();

      const status = service.getQueueStatus();

      expect(status.depth).toBe(1); // 1 still queued
      expect(status.activeCount).toBe(2); // 2 running
      expect(status.maxConcurrent).toBe(2);
      expect(status.pending).toHaveLength(1);
      expect(status.paused).toBe(false);
    });

    it('reflects paused state', () => {
      service.pause();

      const status = service.getQueueStatus();

      expect(status.paused).toBe(true);
    });
  });

  describe('error handling', () => {
    it('emits processingError when session start fails', async () => {
      gitService.createWorktree = vi.fn(() => ({
        success: false,
        error: 'Git worktree failed',
      }));

      const emitSpy = vi.fn();
      service.on('processingError', emitSpy);

      const contract = createMockContract();
      await service.submit(contract);
      await service.processQueue();

      expect(emitSpy).toHaveBeenCalled();
      expect(sessionManager.failSession).toHaveBeenCalled();
    });

    it('resets processing flag after adapter.start() throws', async () => {
      // Make adapter.start() throw an error
      claudeAdapter.start = vi.fn().mockRejectedValue(new Error('Adapter crashed'));

      const contract = createMockContract();
      await service.submit(contract);

      // Process queue - should not throw
      await service.processQueue();

      // Verify processing flag is reset (queue can process again)
      // Submit another contract and verify it can be processed
      claudeAdapter.start = vi.fn().mockResolvedValue(createMockSessionHandle('new-session'));

      await service.submit(createMockContract({ task_id: 'task-2' }));
      await service.processQueue();

      // Second session should be processable (proves flag was reset)
      expect(claudeAdapter.start).toHaveBeenCalled();
    });

    it('next queue item can be processed after error in previous item', async () => {
      config.config.max_concurrent_sessions = 5;

      // First call throws, second succeeds
      let callCount = 0;
      claudeAdapter.start = vi.fn().mockImplementation(async (sessionId: string) => {
        callCount++;
        if (callCount === 1) {
          throw new Error('First session failed to start');
        }
        return createMockSessionHandle(sessionId);
      });

      // Submit two contracts
      await service.submit(createMockContract({ task_id: 'task-1' }));
      await service.submit(createMockContract({ task_id: 'task-2' }));

      // Process queue - should handle error and continue
      await service.processQueue();

      // Both items should have been attempted
      expect(claudeAdapter.start).toHaveBeenCalledTimes(2);

      // First session should be marked as failed
      expect(sessionManager.failSession).toHaveBeenCalledTimes(1);

      // Second session should be running
      expect(sessionManager.startSession).toHaveBeenCalledTimes(1);
    });

    it('continues processing after error', async () => {
      config.config.max_concurrent_sessions = 5;

      // First call fails, second succeeds
      let callCount = 0;
      gitService.createWorktree = vi.fn((repo: string, sessionId: string) => {
        callCount++;
        if (callCount === 1) {
          return { success: false, error: 'Failed' };
        }
        return {
          success: true,
          worktreePath: `/data/worktrees/${sessionId}`,
          branch: `dispatch/${sessionId}`,
        };
      });

      await service.submit(createMockContract({ task_id: 'task-1' }));
      await service.submit(createMockContract({ task_id: 'task-2' }));

      await service.processQueue();

      // Second session should still start
      expect(claudeAdapter.start).toHaveBeenCalledTimes(1);
    });
  });

  describe('worktree creation', () => {
    it('creates worktree with project_id when present', async () => {
      const contract = createMockContract({ project_id: 'my-project' });
      await service.submit(contract);
      await service.processQueue();

      expect(gitService.createWorktree).toHaveBeenCalledWith(
        contract.repo,
        expect.any(String),
        { projectId: 'my-project' }
      );
    });

    it('creates worktree without project_id when absent', async () => {
      const contract = createMockContract({ project_id: undefined });
      await service.submit(contract);
      await service.processQueue();

      expect(gitService.createWorktree).toHaveBeenCalledWith(
        contract.repo,
        expect.any(String),
        { projectId: undefined }
      );
    });
  });

  describe('workStarted event', () => {
    it('emits workStarted when session begins', async () => {
      const emitSpy = vi.fn();
      service.on('workStarted', emitSpy);

      const contract = createMockContract();
      await service.submit(contract);
      await service.processQueue();

      expect(emitSpy).toHaveBeenCalledWith(expect.objectContaining({
        status: 'running',
        pid: expect.any(Number),
        worktreePath: expect.any(String),
      }));
    });
  });

  describe('registry-based adapter lookup', () => {
    it('uses claude-code adapter by default when agent_type not specified', async () => {
      const contract = createMockContract(); // No agent_type
      await service.submit(contract);
      await service.processQueue();

      expect(registry.get).toHaveBeenCalledWith('claude-code');
      expect(claudeAdapter.start).toHaveBeenCalled();
      expect(codexAdapter.start).not.toHaveBeenCalled();
    });

    it('routes to claude-code adapter when explicitly specified', async () => {
      const contract = createMockContract({ agent_type: 'claude-code' });
      await service.submit(contract);
      await service.processQueue();

      expect(registry.get).toHaveBeenCalledWith('claude-code');
      expect(claudeAdapter.start).toHaveBeenCalled();
      expect(codexAdapter.start).not.toHaveBeenCalled();
    });

    it('routes to codex adapter when agent_type is codex', async () => {
      const contract = createMockContract({ agent_type: 'codex' });
      await service.submit(contract);
      await service.processQueue();

      expect(registry.get).toHaveBeenCalledWith('codex');
      expect(codexAdapter.start).toHaveBeenCalled();
      expect(claudeAdapter.start).not.toHaveBeenCalled();
    });

    it('throws AdapterError during submit for unknown agent_type', async () => {
      // Note: The Zod schema validates agent_type before submit() reaches adapter lookup.
      // For truly unknown agent types not in the schema, Zod will reject with ValidationError.
      // To test AdapterError for unknown agent_type, we need to bypass Zod validation
      // by using a registry that doesn't have the requested adapter registered.

      // Remove codex adapter so 'codex' becomes unknown
      registry.adapters.delete('codex');
      registry.get = vi.fn((type: string) => registry.adapters.get(type));

      const contract = createMockContract({ agent_type: 'codex' }); // Codex was unregistered

      // submit() now validates the adapter synchronously and throws on error
      await expect(service.submit(contract)).rejects.toThrow(AdapterError);
      await expect(service.submit(contract)).rejects.toThrow('Unknown agent type: codex');
    });

    it('validates capability before starting session', async () => {
      const contract = createMockContract({ mode: 'automated' });
      await service.submit(contract);
      await service.processQueue();

      expect(registry.validateCapability).toHaveBeenCalledWith('claude-code', 'automated');
    });

    it('throws AdapterError during submit when adapter does not support requested mode', async () => {
      // Codex only supports automated mode, try interactive
      const contract = createMockContract({ agent_type: 'codex', mode: 'interactive' });

      // submit() now validates capability synchronously and throws on error
      await expect(service.submit(contract)).rejects.toThrow(AdapterError);
      await expect(service.submit(contract)).rejects.toThrow("does not support 'interactive' mode");
    });

    it('allows interactive mode for claude-code adapter', async () => {
      const contract = createMockContract({ agent_type: 'claude-code', mode: 'interactive' });
      await service.submit(contract);
      await service.processQueue();

      expect(claudeAdapter.start).toHaveBeenCalled();
      expect(sessionManager.failSession).not.toHaveBeenCalled();
    });

    it('uses correct adapter when cancelling running session', async () => {
      // Start a codex session
      const contract = createMockContract({ task_id: 'task-codex', agent_type: 'codex' });
      const result = await service.submit(contract);
      await service.processQueue();

      // Cancel the running session
      await service.cancel(result.sessionId);

      // Should use codex adapter to stop
      expect(codexAdapter.stop).toHaveBeenCalledWith(result.sessionId, true);
      expect(claudeAdapter.stop).not.toHaveBeenCalled();
    });

    it('uses correct adapter for mixed agent type sessions', async () => {
      config.config.max_concurrent_sessions = 5;

      // Submit contracts for different adapters
      await service.submit(createMockContract({ task_id: 'task-1', agent_type: 'claude-code' }));
      await service.submit(createMockContract({ task_id: 'task-2', agent_type: 'codex' }));
      await service.submit(createMockContract({ task_id: 'task-3' })); // Default to claude-code

      await service.processQueue();

      // Both adapters should have been used
      expect(claudeAdapter.start).toHaveBeenCalledTimes(2); // task-1 and task-3
      expect(codexAdapter.start).toHaveBeenCalledTimes(1); // task-2
    });
  });
});
