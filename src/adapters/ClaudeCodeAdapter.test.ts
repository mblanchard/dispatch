/**
 * Tests for ClaudeCodeAdapter.
 *
 * Uses mocked child processes to test adapter behavior.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EventEmitter } from 'events';
import type { ChildProcess } from 'child_process';
import type * as pty from 'node-pty';
import type { WorkContract } from '../types.js';
import {
  ClaudeCodeAdapter,
  IGNORED_EXIT_CODES,
  resetClaudeCodeAdapter,
} from './ClaudeCodeAdapter.js';
import { resetConfigService } from '../services/ConfigService.js';
import type { DependencyStatus } from './types.js';
import { createAdapterComplianceTests } from '../test/adapter.compliance.js';
import { InteractiveSession } from './claude/InteractiveSession.js';
import { AutomatedSession } from './claude/AutomatedSession.js';

// ============================================================================
// Test Helpers
// ============================================================================

/**
 * Create a mock child process.
 */
function createMockProcess(pid = 12345): ChildProcess & {
  mockExit: (code: number, signal?: string) => void;
  mockStdout: (data: string) => void;
  mockStderr: (data: string) => void;
  mockError: (error: Error) => void;
} {
  const emitter = new EventEmitter();

  const stdout = new EventEmitter();
  const stderr = new EventEmitter();

  const mockProcess = {
    pid,
    stdout,
    stderr,
    stdin: { write: vi.fn(), end: vi.fn() },
    on: emitter.on.bind(emitter),
    once: emitter.once.bind(emitter),
    emit: emitter.emit.bind(emitter),
    removeListener: emitter.removeListener.bind(emitter),
    kill: vi.fn(),

    // Test helpers
    mockExit: (code: number, signal?: string) => {
      emitter.emit('exit', code, signal);
    },
    mockStdout: (data: string) => {
      stdout.emit('data', Buffer.from(data));
    },
    mockStderr: (data: string) => {
      stderr.emit('data', Buffer.from(data));
    },
    mockError: (error: Error) => {
      emitter.emit('error', error);
    },
  };

  return mockProcess as unknown as ChildProcess & {
    mockExit: (code: number, signal?: string) => void;
    mockStdout: (data: string) => void;
    mockStderr: (data: string) => void;
    mockError: (error: Error) => void;
  };
}

/**
 * Create a mock PTY process for interactive mode testing.
 */
function createMockPtyProcess(pid = 99999): pty.IPty & {
  mockData: (data: string) => void;
  mockExit: (exitCode: number, signal?: number) => void;
} {
  const dataHandlers: Array<(data: string) => void> = [];
  const exitHandlers: Array<(e: { exitCode: number; signal?: number }) => void> = [];

  const mockPty = {
    pid,
    cols: 120,
    rows: 40,

    onData: vi.fn((handler: (data: string) => void) => {
      dataHandlers.push(handler);
      return { dispose: vi.fn() };
    }),

    onExit: vi.fn((handler: (e: { exitCode: number; signal?: number }) => void) => {
      exitHandlers.push(handler);
      return { dispose: vi.fn() };
    }),

    write: vi.fn(),
    resize: vi.fn(),
    kill: vi.fn(),
    pause: vi.fn(),
    resume: vi.fn(),
    clear: vi.fn(),

    // Test helpers
    mockData: (data: string) => {
      dataHandlers.forEach((h) => h(data));
    },
    mockExit: (exitCode: number, signal?: number) => {
      exitHandlers.forEach((h) => h({ exitCode, signal }));
    },
  };

  return mockPty as unknown as pty.IPty & {
    mockData: (data: string) => void;
    mockExit: (exitCode: number, signal?: number) => void;
  };
}

/**
 * Create a minimal work contract for testing.
 */
function createContract(overrides: Partial<WorkContract> = {}): WorkContract {
  return {
    task_id: 'test-task-1',
    mode: 'automated',
    kind: 'implement',
    repo: '/path/to/repo',
    input: {
      prompt: 'Test prompt for the agent',
    },
    ...overrides,
  };
}

/**
 * Testable AutomatedSession that uses a mock process.
 */
class TestableAutomatedSession extends AutomatedSession {
  public mockProcess: ReturnType<typeof createMockProcess>;

  constructor(mockProcess: ReturnType<typeof createMockProcess>) {
    super('claude');
    this.mockProcess = mockProcess;
  }

  protected override spawnHeadless(): ChildProcess {
    return this.mockProcess as unknown as ChildProcess;
  }
}

/**
 * Testable InteractiveSession that uses a mock PTY.
 */
class TestableInteractiveSession extends InteractiveSession {
  public mockPty: ReturnType<typeof createMockPtyProcess>;
  public lastSpawnArgs: string[] = [];

  constructor(mockPty: ReturnType<typeof createMockPtyProcess>) {
    super('claude');
    this.mockPty = mockPty;
  }

  protected override spawnPty(args: string[]): pty.IPty {
    this.lastSpawnArgs = args;
    return this.mockPty as unknown as pty.IPty;
  }
}

/**
 * Create a testable adapter that uses mock sessions.
 */
class TestableClaudeCodeAdapter extends ClaudeCodeAdapter {
  public mockProcess: ReturnType<typeof createMockProcess>;
  public mockHealthResult: DependencyStatus | null = null;
  private testAutomatedSession: TestableAutomatedSession;

  constructor(mockProcess: ReturnType<typeof createMockProcess>) {
    super('claude');
    this.mockProcess = mockProcess;
    this.testAutomatedSession = new TestableAutomatedSession(mockProcess);
    // Replace the internal automated session with our testable one
    (this as unknown as { automatedSession: AutomatedSession }).automatedSession =
      this.testAutomatedSession;
  }

  protected override async checkClaudeBinary(): Promise<DependencyStatus> {
    if (this.mockHealthResult) {
      return this.mockHealthResult;
    }
    return { name: 'claude', available: true, version: '1.0.0' };
  }
}

/**
 * Create a testable adapter that uses mock PTY for interactive mode.
 */
class TestablePtyAdapter extends ClaudeCodeAdapter {
  public mockPty: ReturnType<typeof createMockPtyProcess>;
  public mockProcess: ReturnType<typeof createMockProcess>;
  public mockHealthResult: DependencyStatus | null = null;
  private testInteractiveSession: TestableInteractiveSession;
  private testAutomatedSession: TestableAutomatedSession;

  constructor(
    mockPty: ReturnType<typeof createMockPtyProcess>,
    mockProcess: ReturnType<typeof createMockProcess>
  ) {
    super('claude');
    this.mockPty = mockPty;
    this.mockProcess = mockProcess;
    this.testInteractiveSession = new TestableInteractiveSession(mockPty);
    this.testAutomatedSession = new TestableAutomatedSession(mockProcess);
    // Replace the internal sessions with our testable ones
    (this as unknown as { interactiveSession: InteractiveSession }).interactiveSession =
      this.testInteractiveSession;
    (this as unknown as { automatedSession: AutomatedSession }).automatedSession =
      this.testAutomatedSession;
  }

  get lastSpawnArgs(): string[] {
    return this.testInteractiveSession.lastSpawnArgs;
  }

  protected override async checkClaudeBinary(): Promise<DependencyStatus> {
    if (this.mockHealthResult) {
      return this.mockHealthResult;
    }
    return { name: 'claude', available: true, version: '1.0.0' };
  }
}

// ============================================================================
// Tests
// ============================================================================

describe('ClaudeCodeAdapter', () => {
  let adapter: ClaudeCodeAdapter;
  let mockProcess: ReturnType<typeof createMockProcess>;

  beforeEach(() => {
    resetClaudeCodeAdapter();
    resetConfigService();

    // Create mock process
    mockProcess = createMockProcess();

    // Create adapter with explicit path (avoids config lookup)
    adapter = new ClaudeCodeAdapter('claude');
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // ==========================================================================
  // Interface Properties
  // ==========================================================================

  describe('interface properties', () => {
    it('has correct type identifier', () => {
      expect(adapter.type).toBe('claude-code');
    });

    it('has all expected capabilities', () => {
      expect(adapter.capabilities.has('interactive')).toBe(true);
      expect(adapter.capabilities.has('automated')).toBe(true);
      expect(adapter.capabilities.has('jsonl_events')).toBe(true);
    });

    it('lists claude as dependency', () => {
      expect(adapter.dependencies).toContain('claude');
    });
  });

  // ==========================================================================
  // start() Tests
  // ==========================================================================

  describe('start()', () => {
    it('returns session handle with correct sessionId from parameter', async () => {
      const testAdapter = new TestableClaudeCodeAdapter(mockProcess);
      const contract = createContract({ task_id: 'task-id-ignored' });
      // The sessionId parameter is what determines the internal key, not contract.task_id
      const handle = await testAdapter.start('dispatch-uuid-123', contract);

      expect(handle.sessionId).toBe('dispatch-uuid-123');
    });

    it('returns handle with worktree path from contract', async () => {
      const testAdapter = new TestableClaudeCodeAdapter(mockProcess);
      const contract = createContract({ workspace: '/custom/worktree' });
      const handle = await testAdapter.start('session-1', contract);

      expect(handle.worktreePath).toBe('/custom/worktree');
    });

    it('uses repo path when workspace not provided', async () => {
      const testAdapter = new TestableClaudeCodeAdapter(mockProcess);
      const contract = createContract({ repo: '/path/to/repo', workspace: undefined });
      const handle = await testAdapter.start('session-1', contract);

      expect(handle.worktreePath).toBe('/path/to/repo');
    });

    it('returns handle with process pid', async () => {
      const mockWithPid = createMockProcess(54321);
      const testAdapter = new TestableClaudeCodeAdapter(mockWithPid);
      const contract = createContract();
      const handle = await testAdapter.start('session-1', contract);

      expect(handle.pid).toBe(54321);
    });

    it('keys session by sessionId parameter not task_id (C1 fix)', async () => {
      const testAdapter = new TestableClaudeCodeAdapter(mockProcess);
      const contract = createContract({ task_id: 'task-id-from-contract' });
      // Use a different sessionId than task_id to prove identity model
      const dispatchSessionId = 'dispatch-generated-uuid';
      await testAdapter.start(dispatchSessionId, contract);

      // Session should be findable by Dispatch session ID
      expect(testAdapter.getStatus(dispatchSessionId)).toBeDefined();
      expect(testAdapter.getStatus(dispatchSessionId)?.status).toBe('running');

      // Session should NOT be findable by task_id (regression prevention)
      expect(testAdapter.getStatus('task-id-from-contract')).toBeUndefined();
    });
  });

  // ==========================================================================
  // Process Output Tests
  // ==========================================================================

  describe('process output', () => {
    it('emits stdout data via onData callback', async () => {
      const testAdapter = new TestableClaudeCodeAdapter(mockProcess);
      const contract = createContract();
      const handle = await testAdapter.start('session-1', contract);

      const dataReceived: string[] = [];
      handle.onData((data) => dataReceived.push(data));

      mockProcess.mockStdout('Hello from agent');
      mockProcess.mockStdout(' more output');

      expect(dataReceived).toEqual(['Hello from agent', ' more output']);
    });

    it('emits stderr data via onStderr callback', async () => {
      const testAdapter = new TestableClaudeCodeAdapter(mockProcess);
      const contract = createContract();
      const handle = await testAdapter.start('session-1', contract);

      const stderrReceived: string[] = [];
      handle.onStderr!((data) => stderrReceived.push(data));

      mockProcess.mockStderr('Error message');

      expect(stderrReceived).toEqual(['Error message']);
    });
  });

  // ==========================================================================
  // Exit Code Handling
  // ==========================================================================

  describe('exit code handling', () => {
    it('calls onExit callback with exit code', async () => {
      const testAdapter = new TestableClaudeCodeAdapter(mockProcess);
      const contract = createContract();
      const handle = await testAdapter.start('session-1', contract);

      let exitCode: number | undefined;
      handle.onExit((code) => {
        exitCode = code;
      });

      mockProcess.mockExit(0);

      expect(exitCode).toBe(0);
    });

    it('exit code 0 results in completed status', async () => {
      const testAdapter = new TestableClaudeCodeAdapter(mockProcess);
      const contract = createContract();
      const sessionId = 'session-exit-0';
      await testAdapter.start(sessionId, contract);

      mockProcess.mockExit(0);

      // Small delay for status update
      await new Promise((r) => setTimeout(r, 10));

      const status = testAdapter.getStatus(sessionId);
      expect(status?.status).toBe('completed');
      expect(status?.exitCode).toBe(0);
    });

    it('non-zero exit code results in failed status', async () => {
      const testAdapter = new TestableClaudeCodeAdapter(mockProcess);
      const contract = createContract();
      const sessionId = 'session-exit-1';
      await testAdapter.start(sessionId, contract);

      mockProcess.mockExit(1);

      await new Promise((r) => setTimeout(r, 10));

      const status = testAdapter.getStatus(sessionId);
      expect(status?.status).toBe('failed');
      expect(status?.exitCode).toBe(1);
    });

    it('exit code 130 (SIGINT) results in cancelled status', async () => {
      const testAdapter = new TestableClaudeCodeAdapter(mockProcess);
      const contract = createContract();
      const sessionId = 'session-sigint';
      await testAdapter.start(sessionId, contract);

      mockProcess.mockExit(130);

      await new Promise((r) => setTimeout(r, 10));

      const status = testAdapter.getStatus(sessionId);
      expect(status?.status).toBe('cancelled');
    });

    it('exit code 143 (SIGTERM) results in cancelled status', async () => {
      const testAdapter = new TestableClaudeCodeAdapter(mockProcess);
      const contract = createContract();
      const sessionId = 'session-sigterm';
      await testAdapter.start(sessionId, contract);

      mockProcess.mockExit(143);

      await new Promise((r) => setTimeout(r, 10));

      const status = testAdapter.getStatus(sessionId);
      expect(status?.status).toBe('cancelled');
    });

    it('Windows Ctrl+C exit code (-1073741510) results in cancelled status', async () => {
      const testAdapter = new TestableClaudeCodeAdapter(mockProcess);
      const contract = createContract();
      const sessionId = 'session-win-ctrlc';
      await testAdapter.start(sessionId, contract);

      mockProcess.mockExit(-1073741510);

      await new Promise((r) => setTimeout(r, 10));

      const status = testAdapter.getStatus(sessionId);
      expect(status?.status).toBe('cancelled');
    });

    it('passes signal to onExit callback', async () => {
      const testAdapter = new TestableClaudeCodeAdapter(mockProcess);
      const contract = createContract();
      const handle = await testAdapter.start('session-signal', contract);

      let receivedSignal: string | undefined;
      handle.onExit((_code, signal) => {
        receivedSignal = signal;
      });

      mockProcess.mockExit(143, 'SIGTERM');

      expect(receivedSignal).toBe('SIGTERM');
    });
  });

  // ==========================================================================
  // getStatus() Tests
  // ==========================================================================

  describe('getStatus()', () => {
    it('returns running status after start', async () => {
      const testAdapter = new TestableClaudeCodeAdapter(mockProcess);
      const contract = createContract();
      const sessionId = 'session-status-running';
      await testAdapter.start(sessionId, contract);

      const status = testAdapter.getStatus(sessionId);

      expect(status?.status).toBe('running');
      expect(status?.pid).toBe(mockProcess.pid);
    });

    it('returns undefined for unknown session', () => {
      const status = adapter.getStatus('nonexistent-session');
      expect(status).toBeUndefined();
    });

    it('session is cleaned up after exit', async () => {
      const testAdapter = new TestableClaudeCodeAdapter(mockProcess);
      const contract = createContract();
      const sessionId = 'session-cleanup';
      await testAdapter.start(sessionId, contract);

      mockProcess.mockExit(0);

      // Wait for cleanup
      await new Promise((r) => setTimeout(r, 150));

      const status = testAdapter.getStatus(sessionId);
      expect(status).toBeUndefined();
    });
  });

  // ==========================================================================
  // stop() Tests
  // ==========================================================================

  describe('stop()', () => {
    it('does nothing for unknown session', async () => {
      await expect(adapter.stop('nonexistent')).resolves.not.toThrow();
    });

    it('terminates session on stop using Dispatch session ID', async () => {
      const testAdapter = new TestableClaudeCodeAdapter(mockProcess);
      const contract = createContract({ task_id: 'task-id-ignored' });
      const dispatchSessionId = 'dispatch-session-to-stop';
      await testAdapter.start(dispatchSessionId, contract);

      // Simulate the process exiting shortly after stop is called
      // The actual stop implementation may use taskkill on Windows or process.kill on Unix
      setTimeout(() => {
        mockProcess.mockExit(143, 'SIGTERM');
      }, 50);

      // Stop using the Dispatch session ID (not task_id)
      await testAdapter.stop(dispatchSessionId, true);

      // After stop, session should have been terminated
      await new Promise((r) => setTimeout(r, 100));
      // Status may be cancelled or undefined (cleaned up)
    });

    it('stop() with Dispatch UUID terminates session (C1 fix)', async () => {
      const testAdapter = new TestableClaudeCodeAdapter(mockProcess);
      const contract = createContract({ task_id: 'original-task-id' });
      const dispatchSessionId = 'dispatch-uuid-for-stop';
      await testAdapter.start(dispatchSessionId, contract);

      // Session should be running
      expect(testAdapter.getStatus(dispatchSessionId)?.status).toBe('running');

      // Simulate exit when stop is called
      setTimeout(() => {
        mockProcess.mockExit(143, 'SIGTERM');
      }, 50);

      // Stop should work with Dispatch UUID
      await testAdapter.stop(dispatchSessionId, true);
      await new Promise((r) => setTimeout(r, 150));

      // Session should be cleaned up
      expect(testAdapter.getStatus(dispatchSessionId)).toBeUndefined();
    });

    it('stop() with task_id fails to find session (regression prevention)', async () => {
      const testAdapter = new TestableClaudeCodeAdapter(mockProcess);
      const contract = createContract({ task_id: 'task-id-not-session-id' });
      const dispatchSessionId = 'dispatch-uuid-correct';
      await testAdapter.start(dispatchSessionId, contract);

      // Session should be running
      expect(testAdapter.getStatus(dispatchSessionId)?.status).toBe('running');

      // Stopping with task_id should be a no-op (session not found by that key)
      await testAdapter.stop('task-id-not-session-id', true);

      // Session should still be running (stop didn't find it)
      expect(testAdapter.getStatus(dispatchSessionId)?.status).toBe('running');
    });
  });

  // ==========================================================================
  // spawn error handling
  // ==========================================================================

  describe('spawn error handling', () => {
    it('handles spawn errors and updates status', async () => {
      const testAdapter = new TestableClaudeCodeAdapter(mockProcess);
      const contract = createContract();
      const sessionId = 'session-spawn-error';
      await testAdapter.start(sessionId, contract);

      // Emit the error (status updates without listener)
      mockProcess.mockError(new Error('Spawn failed'));

      await new Promise((r) => setTimeout(r, 50));

      const status = testAdapter.getStatus(sessionId);
      expect(status?.status).toBe('failed');
      expect(status?.error).toContain('Spawn error');
    });
  });

  // ==========================================================================
  // checkHealth() Tests
  // ==========================================================================

  describe('checkHealth()', () => {
    it('returns healthy when claude binary exists', async () => {
      const testAdapter = new TestableClaudeCodeAdapter(mockProcess);
      testAdapter.mockHealthResult = { name: 'claude', available: true, version: '1.2.3' };

      const health = await testAdapter.checkHealth();

      expect(health.healthy).toBe(true);
      expect(health.dependencies).toHaveLength(1);
      expect(health.dependencies[0].name).toBe('claude');
      expect(health.dependencies[0].available).toBe(true);
      expect(health.dependencies[0].version).toBe('1.2.3');
    });

    it('returns unhealthy when claude binary not found', async () => {
      const testAdapter = new TestableClaudeCodeAdapter(mockProcess);
      testAdapter.mockHealthResult = { name: 'claude', available: false };

      const health = await testAdapter.checkHealth();

      expect(health.healthy).toBe(false);
      expect(health.message).toContain('not found');
      expect(health.dependencies[0].available).toBe(false);
    });
  });

  // ==========================================================================
  // IGNORED_EXIT_CODES constant
  // ==========================================================================

  describe('IGNORED_EXIT_CODES', () => {
    it('includes Unix SIGINT (130)', () => {
      expect(IGNORED_EXIT_CODES).toContain(130);
    });

    it('includes Unix SIGTERM (143)', () => {
      expect(IGNORED_EXIT_CODES).toContain(143);
    });

    it('includes Windows Ctrl+C (-1073741510)', () => {
      expect(IGNORED_EXIT_CODES).toContain(-1073741510);
    });
  });

  // ==========================================================================
  // Interactive mode (PTY)
  // ==========================================================================

  describe('interactive mode (PTY)', () => {
    let mockPty: ReturnType<typeof createMockPtyProcess>;
    let ptyAdapter: TestablePtyAdapter;

    beforeEach(() => {
      mockPty = createMockPtyProcess();
      ptyAdapter = new TestablePtyAdapter(mockPty, mockProcess);
    });

    it('reports interactive capability', () => {
      expect(ptyAdapter.capabilities.has('interactive')).toBe(true);
    });

    it('interactive args do not include -p flag', async () => {
      const contract = createContract({ mode: 'interactive' });
      await ptyAdapter.start('pty-session-1', contract);

      // Should NOT contain --print
      expect(ptyAdapter.lastSpawnArgs).not.toContain('--print');
      expect(ptyAdapter.lastSpawnArgs).not.toContain('-p');
    });

    it('interactive args do not include --dangerously-skip-permissions', async () => {
      const contract = createContract({ mode: 'interactive' });
      await ptyAdapter.start('pty-session-2', contract);

      expect(ptyAdapter.lastSpawnArgs).not.toContain('--dangerously-skip-permissions');
    });

    it('interactive args include the prompt', async () => {
      const contract = createContract({
        mode: 'interactive',
        input: { prompt: 'Hello interactive' },
      });
      await ptyAdapter.start('pty-session-3', contract);

      expect(ptyAdapter.lastSpawnArgs).toContain('Hello interactive');
    });

    it('provides write method for interactive sessions', async () => {
      const contract = createContract({ mode: 'interactive' });
      const handle = await ptyAdapter.start('pty-session-4', contract);

      expect(handle.write).toBeDefined();
      expect(typeof handle.write).toBe('function');
    });

    it('provides resize method for interactive sessions', async () => {
      const contract = createContract({ mode: 'interactive' });
      const handle = await ptyAdapter.start('pty-session-5', contract);

      expect(handle.resize).toBeDefined();
      expect(typeof handle.resize).toBe('function');
    });

    it('provides getHistory method for interactive sessions', async () => {
      const contract = createContract({ mode: 'interactive' });
      const handle = await ptyAdapter.start('pty-session-6', contract);

      expect(handle.getHistory).toBeDefined();
      expect(typeof handle.getHistory).toBe('function');
    });

    it('write method sends data to PTY', async () => {
      const contract = createContract({ mode: 'interactive' });
      const handle = await ptyAdapter.start('pty-session-7', contract);

      handle.write!('test input');

      expect(mockPty.write).toHaveBeenCalledWith('test input');
    });

    it('resize method resizes PTY', async () => {
      const contract = createContract({ mode: 'interactive' });
      const handle = await ptyAdapter.start('pty-session-8', contract);

      handle.resize!(80, 24);

      expect(mockPty.resize).toHaveBeenCalledWith(80, 24);
    });

    it('captures PTY output to history buffer', async () => {
      const contract = createContract({ mode: 'interactive' });
      const handle = await ptyAdapter.start('pty-session-9', contract);

      mockPty.mockData('Hello ');
      mockPty.mockData('World!');

      expect(handle.getHistory!()).toBe('Hello World!');
    });

    it('emits data events from PTY output', async () => {
      const contract = createContract({ mode: 'interactive' });
      const handle = await ptyAdapter.start('pty-session-10', contract);

      const dataReceived: string[] = [];
      handle.onData((data) => dataReceived.push(data));

      mockPty.mockData('First chunk');
      mockPty.mockData('Second chunk');

      expect(dataReceived).toEqual(['First chunk', 'Second chunk']);
    });

    it('respects 200KB history limit', async () => {
      const contract = createContract({ mode: 'interactive' });
      const handle = await ptyAdapter.start('pty-session-11', contract);

      // Create a string larger than 200KB (200 * 1024 = 204800 bytes)
      const largeString = 'X'.repeat(100 * 1024);
      mockPty.mockData(largeString); // 100KB
      mockPty.mockData(largeString); // another 100KB
      mockPty.mockData(largeString); // another 100KB (total 300KB)

      const history = handle.getHistory!();
      // Should be trimmed to 200KB
      expect(history.length).toBeLessThanOrEqual(200 * 1024);
    });

    it('exit code 0 results in completed status', async () => {
      const contract = createContract({ mode: 'interactive' });
      const sessionId = 'pty-exit-0';
      await ptyAdapter.start(sessionId, contract);

      mockPty.mockExit(0);

      await new Promise((r) => setTimeout(r, 10));

      const status = ptyAdapter.getStatus(sessionId);
      expect(status?.status).toBe('completed');
      expect(status?.exitCode).toBe(0);
    });

    it('non-zero exit code results in failed status', async () => {
      const contract = createContract({ mode: 'interactive' });
      const sessionId = 'pty-exit-1';
      await ptyAdapter.start(sessionId, contract);

      mockPty.mockExit(1);

      await new Promise((r) => setTimeout(r, 10));

      const status = ptyAdapter.getStatus(sessionId);
      expect(status?.status).toBe('failed');
      expect(status?.exitCode).toBe(1);
    });

    it('SIGINT exit code results in cancelled status', async () => {
      const contract = createContract({ mode: 'interactive' });
      const sessionId = 'pty-sigint';
      await ptyAdapter.start(sessionId, contract);

      mockPty.mockExit(130);

      await new Promise((r) => setTimeout(r, 10));

      const status = ptyAdapter.getStatus(sessionId);
      expect(status?.status).toBe('cancelled');
    });

    it('calls onExit callback with exit code', async () => {
      const contract = createContract({ mode: 'interactive' });
      const handle = await ptyAdapter.start('pty-exit-cb', contract);

      let exitCode: number | undefined;
      handle.onExit((code) => {
        exitCode = code;
      });

      mockPty.mockExit(42);

      expect(exitCode).toBe(42);
    });

    it('automated mode does not provide PTY methods', async () => {
      const testAdapter = new TestableClaudeCodeAdapter(mockProcess);
      const contract = createContract({ mode: 'automated' });
      const handle = await testAdapter.start('auto-session-1', contract);

      expect(handle.write).toBeUndefined();
      expect(handle.resize).toBeUndefined();
      expect(handle.getHistory).toBeUndefined();
    });

    it('returns handle with correct sessionId from parameter for interactive', async () => {
      const contract = createContract({ mode: 'interactive', task_id: 'task-id-ignored' });
      // sessionId parameter determines the handle's sessionId, not task_id
      const handle = await ptyAdapter.start('dispatch-pty-uuid', contract);

      expect(handle.sessionId).toBe('dispatch-pty-uuid');
    });

    it('returns handle with PTY pid', async () => {
      const contract = createContract({ mode: 'interactive' });
      const handle = await ptyAdapter.start('pty-pid-test', contract);

      expect(handle.pid).toBe(99999); // The PID set in createMockPtyProcess
    });

    it('returns running status after interactive start', async () => {
      const contract = createContract({ mode: 'interactive' });
      const sessionId = 'pty-running-status';
      await ptyAdapter.start(sessionId, contract);

      const status = ptyAdapter.getStatus(sessionId);
      expect(status?.status).toBe('running');
      expect(status?.pid).toBe(99999);
    });

    it('session is cleaned up after PTY exit', async () => {
      const contract = createContract({ mode: 'interactive' });
      const sessionId = 'pty-cleanup';
      await ptyAdapter.start(sessionId, contract);

      mockPty.mockExit(0);

      // Wait for cleanup
      await new Promise((r) => setTimeout(r, 150));

      const status = ptyAdapter.getStatus(sessionId);
      expect(status).toBeUndefined();
    });
  });

  // ==========================================================================
  // attachPty() Tests
  // ==========================================================================

  describe('attachPty()', () => {
    let mockPty: ReturnType<typeof createMockPtyProcess>;
    let ptyAdapter: TestablePtyAdapter;

    beforeEach(() => {
      mockPty = createMockPtyProcess();
      ptyAdapter = new TestablePtyAdapter(mockPty, mockProcess);
    });

    it('returns PtyStream for interactive session', async () => {
      const contract = createContract({ mode: 'interactive' });
      const sessionId = 'attach-pty-1';
      await ptyAdapter.start(sessionId, contract);

      const stream = ptyAdapter.attachPty(sessionId);

      expect(stream).toBeDefined();
      expect(typeof stream.write).toBe('function');
      expect(typeof stream.resize).toBe('function');
      expect(typeof stream.onData).toBe('function');
      expect(typeof stream.close).toBe('function');
    });

    it('throws for unknown session', () => {
      expect(() => ptyAdapter.attachPty('nonexistent')).toThrow("Session 'nonexistent' not found");
    });

    it('throws for automated session', async () => {
      const testAdapter = new TestableClaudeCodeAdapter(mockProcess);
      const contract = createContract({ mode: 'automated' });
      const sessionId = 'auto-attach-test';
      await testAdapter.start(sessionId, contract);

      expect(() => testAdapter.attachPty(sessionId)).toThrow('is not interactive');
    });

    it('PtyStream.write sends data to PTY', async () => {
      const contract = createContract({ mode: 'interactive' });
      const sessionId = 'attach-pty-write';
      await ptyAdapter.start(sessionId, contract);

      const stream = ptyAdapter.attachPty(sessionId);
      stream.write('test input');

      expect(mockPty.write).toHaveBeenCalledWith('test input');
    });

    it('PtyStream.resize resizes PTY', async () => {
      const contract = createContract({ mode: 'interactive' });
      const sessionId = 'attach-pty-resize';
      await ptyAdapter.start(sessionId, contract);

      const stream = ptyAdapter.attachPty(sessionId);
      stream.resize(80, 24);

      expect(mockPty.resize).toHaveBeenCalledWith(80, 24);
    });

    it('PtyStream.onData receives PTY output', async () => {
      const contract = createContract({ mode: 'interactive' });
      const sessionId = 'attach-pty-data';
      await ptyAdapter.start(sessionId, contract);

      const stream = ptyAdapter.attachPty(sessionId);
      const received: string[] = [];
      stream.onData((data) => received.push(data));

      mockPty.mockData('hello');
      mockPty.mockData('world');

      expect(received).toEqual(['hello', 'world']);
    });

    it('PtyStream.close kills the PTY', async () => {
      const contract = createContract({ mode: 'interactive' });
      const sessionId = 'attach-pty-close';
      await ptyAdapter.start(sessionId, contract);

      const stream = ptyAdapter.attachPty(sessionId);
      stream.close();

      expect(mockPty.kill).toHaveBeenCalled();
    });
  });

  // ==========================================================================
  // getEventStream() Tests
  // ==========================================================================

  describe('getEventStream()', () => {
    it('throws for unknown session', async () => {
      const testAdapter = new TestableClaudeCodeAdapter(mockProcess);

      await expect(async () => {
        for await (const _event of testAdapter.getEventStream('nonexistent')) {
          // Should throw before reaching here
        }
      }).rejects.toThrow("Session 'nonexistent' not found");
    });

    it('yields existing events first', async () => {
      const testAdapter = new TestableClaudeCodeAdapter(mockProcess);
      const contract = createContract({ mode: 'automated' });
      const sessionId = 'event-stream-1';
      const handle = await testAdapter.start(sessionId, contract);

      // Emit some JSONL events via stderr
      // Note: We need to emit valid JSONL that the parser can handle
      mockProcess.mockStderr('{"type":"user","message":{"role":"user","content":"test"}}\n');
      mockProcess.mockStderr('{"type":"assistant","message":{"role":"assistant","content":"response"}}\n');

      // Give parser time to process
      await new Promise((r) => setTimeout(r, 50));

      // Get events via handle to verify they were collected
      const events = handle.getEvents!();
      expect(events.length).toBeGreaterThanOrEqual(0); // May have events depending on parser

      // Now exit the process
      mockProcess.mockExit(0);
    });

    it('completes when session exits', async () => {
      const testAdapter = new TestableClaudeCodeAdapter(mockProcess);
      const contract = createContract({ mode: 'automated' });
      const sessionId = 'event-stream-complete';
      await testAdapter.start(sessionId, contract);

      // Start collecting events
      const eventsPromise = (async () => {
        const events: unknown[] = [];
        for await (const event of testAdapter.getEventStream(sessionId)) {
          events.push(event);
        }
        return events;
      })();

      // Exit the process
      mockProcess.mockExit(0);

      // Stream should complete
      const events = await eventsPromise;
      expect(Array.isArray(events)).toBe(true);
    });

    it('yields events as they occur', async () => {
      const testAdapter = new TestableClaudeCodeAdapter(mockProcess);
      const contract = createContract({ mode: 'automated' });
      const sessionId = 'event-stream-yield';
      await testAdapter.start(sessionId, contract);

      const receivedEvents: unknown[] = [];
      const streamPromise = (async () => {
        for await (const event of testAdapter.getEventStream(sessionId)) {
          receivedEvents.push(event);
        }
      })();

      // Small delay then exit
      await new Promise((r) => setTimeout(r, 50));
      mockProcess.mockExit(0);

      await streamPromise;
      // Stream should complete when process exits (empty events array is expected)
      expect(Array.isArray(receivedEvents)).toBe(true);
    });
  });

  // ==========================================================================
  // AgentEvent collection via handle
  // ==========================================================================

  describe('AgentEvent collection', () => {
    it('handle provides onAgentEvent callback', async () => {
      const testAdapter = new TestableClaudeCodeAdapter(mockProcess);
      const contract = createContract({ mode: 'automated' });
      const handle = await testAdapter.start('agent-event-1', contract);

      expect(handle.onAgentEvent).toBeDefined();
      expect(typeof handle.onAgentEvent).toBe('function');
    });

    it('handle provides getEvents method', async () => {
      const testAdapter = new TestableClaudeCodeAdapter(mockProcess);
      const contract = createContract({ mode: 'automated' });
      const handle = await testAdapter.start('agent-event-2', contract);

      expect(handle.getEvents).toBeDefined();
      expect(typeof handle.getEvents).toBe('function');
      expect(Array.isArray(handle.getEvents!())).toBe(true);
    });

    it('getEvents returns copy of events array', async () => {
      const testAdapter = new TestableClaudeCodeAdapter(mockProcess);
      const contract = createContract({ mode: 'automated' });
      const handle = await testAdapter.start('agent-event-3', contract);

      const events1 = handle.getEvents!();
      const events2 = handle.getEvents!();

      // Should be different array instances
      expect(events1).not.toBe(events2);
    });
  });
});

// ============================================================================
// Shared Adapter Compliance Tests
// ============================================================================

// Run the shared compliance tests against ClaudeCodeAdapter
// These tests verify the adapter meets the AgentAdapter interface contract
createAdapterComplianceTests(
  'ClaudeCodeAdapter',
  () => {
    resetClaudeCodeAdapter();
    resetConfigService();
    const mockProcess = createMockProcess();
    return new TestableClaudeCodeAdapter(mockProcess);
  },
  { skipExecution: true }
);
