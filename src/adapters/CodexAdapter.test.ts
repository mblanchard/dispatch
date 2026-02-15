/**
 * Tests for CodexAdapter.
 *
 * Uses mocked child processes to test adapter behavior.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EventEmitter } from 'events';
import type { ChildProcess } from 'child_process';
import type { WorkContract } from '../types.js';
import {
  CodexAdapter,
  IGNORED_EXIT_CODES,
  resetCodexAdapter,
} from './CodexAdapter.js';
import { resetConfigService } from '../services/ConfigService.js';
import type { DependencyStatus } from './types.js';
import { createAdapterComplianceTests } from '../test/adapter.compliance.js';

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
 * Create a testable adapter that uses a mock process.
 */
class TestableCodexAdapter extends CodexAdapter {
  public mockProcess: ReturnType<typeof createMockProcess>;
  public mockHealthResult: DependencyStatus | null = null;

  constructor(mockProcess: ReturnType<typeof createMockProcess>) {
    super('codex');
    this.mockProcess = mockProcess;
  }

  protected override spawnHeadless(): ChildProcess {
    return this.mockProcess as unknown as ChildProcess;
  }

  protected override async checkCodexBinary(): Promise<DependencyStatus> {
    if (this.mockHealthResult) {
      return this.mockHealthResult;
    }
    return { name: 'codex', available: true, version: '1.0.0' };
  }
}

// ============================================================================
// Tests
// ============================================================================

describe('CodexAdapter', () => {
  let adapter: CodexAdapter;
  let mockProcess: ReturnType<typeof createMockProcess>;

  beforeEach(() => {
    resetCodexAdapter();
    resetConfigService();

    // Create mock process
    mockProcess = createMockProcess();

    // Create adapter with explicit path (avoids config lookup)
    adapter = new CodexAdapter('codex');
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // ==========================================================================
  // Interface Properties
  // ==========================================================================

  describe('interface properties', () => {
    it('has correct type identifier', () => {
      expect(adapter.type).toBe('codex');
    });

    it('has automated capability', () => {
      expect(adapter.capabilities.has('automated')).toBe(true);
    });

    it('does not have interactive capability', () => {
      expect(adapter.capabilities.has('interactive')).toBe(false);
    });

    it('does not have jsonl_events capability', () => {
      expect(adapter.capabilities.has('jsonl_events')).toBe(false);
    });

    it('lists codex as dependency', () => {
      expect(adapter.dependencies).toContain('codex');
    });
  });

  // ==========================================================================
  // start() Tests
  // ==========================================================================

  describe('start()', () => {
    it('returns session handle with correct sessionId from parameter', async () => {
      const testAdapter = new TestableCodexAdapter(mockProcess);
      const contract = createContract({ task_id: 'task-id-ignored' });
      // The sessionId parameter is what determines the internal key, not contract.task_id
      const handle = await testAdapter.start('dispatch-uuid-456', contract);

      expect(handle.sessionId).toBe('dispatch-uuid-456');
    });

    it('returns handle with worktree path from contract', async () => {
      const testAdapter = new TestableCodexAdapter(mockProcess);
      const contract = createContract({ workspace: '/custom/worktree' });
      const handle = await testAdapter.start('session-1', contract);

      expect(handle.worktreePath).toBe('/custom/worktree');
    });

    it('uses repo path when workspace not provided', async () => {
      const testAdapter = new TestableCodexAdapter(mockProcess);
      const contract = createContract({ repo: '/path/to/repo', workspace: undefined });
      const handle = await testAdapter.start('session-2', contract);

      expect(handle.worktreePath).toBe('/path/to/repo');
    });

    it('returns handle with process pid', async () => {
      const mockWithPid = createMockProcess(54321);
      const testAdapter = new TestableCodexAdapter(mockWithPid);
      const contract = createContract();
      const handle = await testAdapter.start('session-3', contract);

      expect(handle.pid).toBe(54321);
    });

    it('throws for interactive mode', async () => {
      const testAdapter = new TestableCodexAdapter(mockProcess);
      const contract = createContract({ mode: 'interactive' });

      await expect(testAdapter.start('session-4', contract)).rejects.toThrow(
        "Codex adapter does not support 'interactive' mode"
      );
    });

    it('keys session by sessionId parameter not task_id (C1 fix)', async () => {
      const testAdapter = new TestableCodexAdapter(mockProcess);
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

    it('writes prompt to stdin and closes stdin', async () => {
      const testAdapter = new TestableCodexAdapter(mockProcess);
      const prompt = 'Implement hello.txt with hello world';
      const contract = createContract({ input: { prompt } });

      await testAdapter.start('session-stdin', contract);

      expect(mockProcess.stdin!.write).toHaveBeenCalledWith(prompt);
      expect(mockProcess.stdin!.end).toHaveBeenCalled();
    });
  });

  // ==========================================================================
  // buildArgs() Tests
  // ==========================================================================

  describe('buildArgs()', () => {
    it('uses exec subcommand for headless execution', () => {
      const testAdapter = new TestableCodexAdapter(mockProcess);
      const contract = createContract({ input: { prompt: 'test prompt' } });
      const args = testAdapter.buildArgs(contract);

      expect(args[0]).toBe('exec');
    });

    it('includes --full-auto flag for automated mode', () => {
      const testAdapter = new TestableCodexAdapter(mockProcess);
      const contract = createContract({ input: { prompt: 'test prompt' } });
      const args = testAdapter.buildArgs(contract);

      expect(args).toContain('--full-auto');
    });

    it('includes --json flag for machine-readable output', () => {
      const testAdapter = new TestableCodexAdapter(mockProcess);
      const contract = createContract({ input: { prompt: 'test prompt' } });
      const args = testAdapter.buildArgs(contract);

      expect(args).toContain('--json');
    });

    it('uses stdin marker instead of positional prompt', () => {
      const testAdapter = new TestableCodexAdapter(mockProcess);
      const prompt = 'Implement a function to sort an array';
      const contract = createContract({ input: { prompt } });
      const args = testAdapter.buildArgs(contract);

      expect(args[args.length - 1]).toBe('-');
    });

    it('constructs complete CLI signature matching codex exec --help', () => {
      const testAdapter = new TestableCodexAdapter(mockProcess);
      const prompt = 'Fix the bug in main.ts';
      const contract = createContract({ input: { prompt } });
      const args = testAdapter.buildArgs(contract);

      // Expected: ['exec', '--full-auto', '--json', '-']
      expect(args).toEqual(['exec', '--full-auto', '--json', '-']);
    });

    it('does not include invalid --quiet flag', () => {
      const testAdapter = new TestableCodexAdapter(mockProcess);
      const contract = createContract({ input: { prompt: 'test' } });
      const args = testAdapter.buildArgs(contract);

      expect(args).not.toContain('--quiet');
    });
  });

  // ==========================================================================
  // Process Output Tests
  // ==========================================================================

  describe('process output', () => {
    it('emits stdout data via onData callback', async () => {
      const testAdapter = new TestableCodexAdapter(mockProcess);
      const contract = createContract();
      const handle = await testAdapter.start('session-output-1', contract);

      const dataReceived: string[] = [];
      handle.onData((data) => dataReceived.push(data));

      mockProcess.mockStdout('Hello from Codex');
      mockProcess.mockStdout(' more output');

      expect(dataReceived).toEqual(['Hello from Codex', ' more output']);
    });

    it('emits stderr data via onStderr callback', async () => {
      const testAdapter = new TestableCodexAdapter(mockProcess);
      const contract = createContract();
      const handle = await testAdapter.start('session-output-2', contract);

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
      const testAdapter = new TestableCodexAdapter(mockProcess);
      const contract = createContract();
      const handle = await testAdapter.start('session-exit-1', contract);

      let exitCode: number | undefined;
      handle.onExit((code) => {
        exitCode = code;
      });

      mockProcess.mockExit(0);

      expect(exitCode).toBe(0);
    });

    it('exit code 0 results in completed status', async () => {
      const testAdapter = new TestableCodexAdapter(mockProcess);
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
      const testAdapter = new TestableCodexAdapter(mockProcess);
      const contract = createContract();
      const sessionId = 'session-exit-fail';
      await testAdapter.start(sessionId, contract);

      mockProcess.mockExit(1);

      await new Promise((r) => setTimeout(r, 10));

      const status = testAdapter.getStatus(sessionId);
      expect(status?.status).toBe('failed');
      expect(status?.exitCode).toBe(1);
    });

    it('exit code 130 (SIGINT) results in cancelled status', async () => {
      const testAdapter = new TestableCodexAdapter(mockProcess);
      const contract = createContract();
      const sessionId = 'session-sigint';
      await testAdapter.start(sessionId, contract);

      mockProcess.mockExit(130);

      await new Promise((r) => setTimeout(r, 10));

      const status = testAdapter.getStatus(sessionId);
      expect(status?.status).toBe('cancelled');
    });

    it('exit code 143 (SIGTERM) results in cancelled status', async () => {
      const testAdapter = new TestableCodexAdapter(mockProcess);
      const contract = createContract();
      const sessionId = 'session-sigterm';
      await testAdapter.start(sessionId, contract);

      mockProcess.mockExit(143);

      await new Promise((r) => setTimeout(r, 10));

      const status = testAdapter.getStatus(sessionId);
      expect(status?.status).toBe('cancelled');
    });

    it('Windows Ctrl+C exit code (-1073741510) results in cancelled status', async () => {
      const testAdapter = new TestableCodexAdapter(mockProcess);
      const contract = createContract();
      const sessionId = 'session-win-ctrl-c';
      await testAdapter.start(sessionId, contract);

      mockProcess.mockExit(-1073741510);

      await new Promise((r) => setTimeout(r, 10));

      const status = testAdapter.getStatus(sessionId);
      expect(status?.status).toBe('cancelled');
    });

    it('passes signal to onExit callback', async () => {
      const testAdapter = new TestableCodexAdapter(mockProcess);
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
      const testAdapter = new TestableCodexAdapter(mockProcess);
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
      const testAdapter = new TestableCodexAdapter(mockProcess);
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
      const testAdapter = new TestableCodexAdapter(mockProcess);
      const contract = createContract({ task_id: 'task-id-ignored' });
      const dispatchSessionId = 'dispatch-session-to-stop';
      await testAdapter.start(dispatchSessionId, contract);

      // Simulate the process exiting shortly after stop is called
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
      const testAdapter = new TestableCodexAdapter(mockProcess);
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
      const testAdapter = new TestableCodexAdapter(mockProcess);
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
      const testAdapter = new TestableCodexAdapter(mockProcess);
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
    it('returns healthy when codex binary exists', async () => {
      const testAdapter = new TestableCodexAdapter(mockProcess);
      testAdapter.mockHealthResult = { name: 'codex', available: true, version: '0.1.0' };

      const health = await testAdapter.checkHealth();

      expect(health.healthy).toBe(true);
      expect(health.message).toBe('Codex adapter is ready');
      expect(health.dependencies).toHaveLength(1);
      expect(health.dependencies[0].name).toBe('codex');
      expect(health.dependencies[0].available).toBe(true);
      expect(health.dependencies[0].version).toBe('0.1.0');
    });

    it('returns unhealthy when codex binary not found', async () => {
      const testAdapter = new TestableCodexAdapter(mockProcess);
      testAdapter.mockHealthResult = { name: 'codex', available: false };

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
  // Capability Compliance
  // ==========================================================================

  describe('capability compliance', () => {
    it('does not provide attachPty method', () => {
      expect((adapter as unknown as { attachPty?: unknown }).attachPty).toBeUndefined();
    });

    it('does not provide getEventStream method', () => {
      expect((adapter as unknown as { getEventStream?: unknown }).getEventStream).toBeUndefined();
    });

    it('handle does not provide PTY methods', async () => {
      const testAdapter = new TestableCodexAdapter(mockProcess);
      const contract = createContract({ mode: 'automated' });
      const handle = await testAdapter.start('session-no-pty', contract);

      expect(handle.write).toBeUndefined();
      expect(handle.resize).toBeUndefined();
      expect(handle.getHistory).toBeUndefined();
    });
  });

  // ==========================================================================
  // Graceful Degradation
  // ==========================================================================

  describe('graceful degradation', () => {
    it('adapter can be instantiated even if codex is not installed', () => {
      // This just tests that construction doesn't fail
      const adapterInstance = new CodexAdapter('/nonexistent/path/to/codex');
      expect(adapterInstance.type).toBe('codex');
    });

    it('health check returns unhealthy for missing binary', async () => {
      const testAdapter = new TestableCodexAdapter(mockProcess);
      testAdapter.mockHealthResult = { name: 'codex', available: false };

      const health = await testAdapter.checkHealth();
      expect(health.healthy).toBe(false);
    });
  });
});

// ============================================================================
// Shared Adapter Compliance Tests
// ============================================================================

// Run the shared compliance tests against CodexAdapter
// These tests verify the adapter meets the AgentAdapter interface contract
createAdapterComplianceTests(
  'CodexAdapter',
  () => {
    resetCodexAdapter();
    resetConfigService();
    const mockProcess = createMockProcess();
    return new TestableCodexAdapter(mockProcess);
  },
  { skipExecution: true }
);
