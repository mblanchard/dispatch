/**
 * Tests for MockAdapter.
 *
 * Validates the mock adapter implementation for testing purposes.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { WorkContract } from '../types.js';
import type { AgentEvent, ThinkingEvent, CompletionEvent } from './types.js';
import {
  MockAdapter,
  getMockAdapter,
  resetMockAdapter,
  type MockBehavior,
} from './MockAdapter.js';
import { createAdapterComplianceTests } from '../test/adapter.compliance.js';

// ============================================================================
// Test Helpers
// ============================================================================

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
 * Wait for a specified number of milliseconds.
 */
function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ============================================================================
// Tests
// ============================================================================

describe('MockAdapter', () => {
  let adapter: MockAdapter;

  beforeEach(() => {
    resetMockAdapter();
    adapter = new MockAdapter();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // ==========================================================================
  // Interface Properties
  // ==========================================================================

  describe('interface properties', () => {
    it('has correct type identifier', () => {
      expect(adapter.type).toBe('mock');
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

    it('has no dependencies', () => {
      expect(adapter.dependencies).toHaveLength(0);
    });
  });

  // ==========================================================================
  // start() Tests
  // ==========================================================================

  describe('start()', () => {
    it('returns session handle with correct sessionId', async () => {
      const contract = createContract();
      const handle = await adapter.start('test-session-123', contract);

      expect(handle.sessionId).toBe('test-session-123');
    });

    it('returns handle with worktree path from contract', async () => {
      const contract = createContract({ workspace: '/custom/worktree' });
      const handle = await adapter.start('session-1', contract);

      expect(handle.worktreePath).toBe('/custom/worktree');
    });

    it('uses repo path when workspace not provided', async () => {
      const contract = createContract({ repo: '/path/to/repo', workspace: undefined });
      const handle = await adapter.start('session-2', contract);

      expect(handle.worktreePath).toBe('/path/to/repo');
    });

    it('returns handle with mock pid', async () => {
      const contract = createContract();
      const handle = await adapter.start('session-3', contract);

      expect(handle.pid).toBe(99999);
    });

    it('throws for interactive mode', async () => {
      const contract = createContract({ mode: 'interactive' });

      await expect(adapter.start('session-4', contract)).rejects.toThrow(
        "Mock adapter does not support 'interactive' mode"
      );
    });

    it('keys session by sessionId parameter', async () => {
      const contract = createContract({ task_id: 'task-id-from-contract' });
      const dispatchSessionId = 'dispatch-generated-uuid';
      await adapter.start(dispatchSessionId, contract);

      expect(adapter.getStatus(dispatchSessionId)).toBeDefined();
      expect(adapter.getStatus(dispatchSessionId)?.status).toBe('running');
      expect(adapter.getStatus('task-id-from-contract')).toBeUndefined();
    });

    it('throws spawn error when configured', async () => {
      const adapterWithError = new MockAdapter({
        defaultBehavior: {
          spawnError: new Error('Simulated spawn failure'),
        },
      });
      const contract = createContract();

      await expect(adapterWithError.start('session-5', contract)).rejects.toThrow(
        'Simulated spawn failure'
      );
    });
  });

  // ==========================================================================
  // Exit Code Handling
  // ==========================================================================

  describe('exit code handling', () => {
    it('calls onExit callback with exit code', async () => {
      const contract = createContract();
      const handle = await adapter.start('session-exit-1', contract);

      let exitCode: number | undefined;
      handle.onExit((code) => {
        exitCode = code;
      });

      await delay(50);
      expect(exitCode).toBe(0);
    });

    it('exit code 0 results in completed status', async () => {
      const adapterWithExit = new MockAdapter({
        defaultBehavior: { exitCode: 0, delayMs: 10 },
      });
      const contract = createContract();
      const sessionId = 'session-exit-0';
      await adapterWithExit.start(sessionId, contract);

      await delay(50);

      const status = adapterWithExit.getStatus(sessionId);
      expect(status?.status).toBe('completed');
      expect(status?.exitCode).toBe(0);
    });

    it('non-zero exit code results in failed status', async () => {
      const adapterWithExit = new MockAdapter({
        defaultBehavior: { exitCode: 1, delayMs: 10 },
      });
      const contract = createContract();
      const sessionId = 'session-exit-fail';
      await adapterWithExit.start(sessionId, contract);

      await delay(50);

      const status = adapterWithExit.getStatus(sessionId);
      expect(status?.status).toBe('failed');
      expect(status?.exitCode).toBe(1);
    });

    it('exit code 130 (SIGINT) results in cancelled status', async () => {
      const adapterWithExit = new MockAdapter({
        defaultBehavior: { exitCode: 130, delayMs: 10 },
      });
      const contract = createContract();
      const sessionId = 'session-sigint';
      await adapterWithExit.start(sessionId, contract);

      await delay(50);

      const status = adapterWithExit.getStatus(sessionId);
      expect(status?.status).toBe('cancelled');
    });

    it('exit code 143 (SIGTERM) results in cancelled status', async () => {
      const adapterWithExit = new MockAdapter({
        defaultBehavior: { exitCode: 143, delayMs: 10 },
      });
      const contract = createContract();
      const sessionId = 'session-sigterm';
      await adapterWithExit.start(sessionId, contract);

      await delay(50);

      const status = adapterWithExit.getStatus(sessionId);
      expect(status?.status).toBe('cancelled');
    });

    it('explicit status overrides exit code derivation', async () => {
      const adapterWithStatus = new MockAdapter({
        defaultBehavior: { exitCode: 0, status: 'failed', delayMs: 10 },
      });
      const contract = createContract();
      const sessionId = 'session-explicit-status';
      await adapterWithStatus.start(sessionId, contract);

      await delay(50);

      const status = adapterWithStatus.getStatus(sessionId);
      expect(status?.status).toBe('failed');
      expect(status?.exitCode).toBe(0);
    });
  });

  // ==========================================================================
  // Output Tests
  // ==========================================================================

  describe('output handling', () => {
    it('emits stdout data via onData callback', async () => {
      const adapterWithOutput = new MockAdapter({
        defaultBehavior: { stdout: 'Hello from Mock', delayMs: 10 },
      });
      const contract = createContract();
      const handle = await adapterWithOutput.start('session-stdout', contract);

      const dataReceived: string[] = [];
      handle.onData((data) => dataReceived.push(data));

      await delay(50);
      expect(dataReceived).toContain('Hello from Mock');
    });

    it('emits stderr data via onStderr callback', async () => {
      const adapterWithOutput = new MockAdapter({
        defaultBehavior: { stderr: 'Error message', delayMs: 10 },
      });
      const contract = createContract();
      const handle = await adapterWithOutput.start('session-stderr', contract);

      const stderrReceived: string[] = [];
      handle.onStderr!((data) => stderrReceived.push(data));

      await delay(50);
      expect(stderrReceived).toContain('Error message');
    });
  });

  // ==========================================================================
  // Event Emission Tests
  // ==========================================================================

  describe('event emission', () => {
    it('emits AgentEvents via onAgentEvent callback', async () => {
      const thinkingEvent: ThinkingEvent = {
        type: 'thinking',
        sessionId: '',
        timestamp: new Date(),
        message: 'Processing...',
      };
      const completionEvent: CompletionEvent = {
        type: 'completion',
        sessionId: '',
        timestamp: new Date(),
        exitCode: 0,
        durationMs: 100,
      };

      const adapterWithEvents = new MockAdapter({
        defaultBehavior: {
          delayMs: 10,
          events: [thinkingEvent, completionEvent],
        },
      });
      const contract = createContract();
      const handle = await adapterWithEvents.start('session-events', contract);

      const eventsReceived: AgentEvent[] = [];
      handle.onAgentEvent!((event) => eventsReceived.push(event));

      await delay(50);

      expect(eventsReceived).toHaveLength(2);
      expect(eventsReceived[0].type).toBe('thinking');
      expect(eventsReceived[1].type).toBe('completion');
    });

    it('populates sessionId in events if not set', async () => {
      const thinkingEvent: ThinkingEvent = {
        type: 'thinking',
        sessionId: '', // Empty, should be populated
        timestamp: new Date(),
      };

      const adapterWithEvents = new MockAdapter({
        defaultBehavior: {
          delayMs: 10,
          events: [thinkingEvent],
        },
      });
      const contract = createContract();
      const handle = await adapterWithEvents.start('session-event-id', contract);

      const eventsReceived: AgentEvent[] = [];
      handle.onAgentEvent!((event) => eventsReceived.push(event));

      await delay(50);

      expect(eventsReceived[0].sessionId).toBe('session-event-id');
    });

    it('returns collected events via getEvents()', async () => {
      const thinkingEvent: ThinkingEvent = {
        type: 'thinking',
        sessionId: '',
        timestamp: new Date(),
      };

      const adapterWithEvents = new MockAdapter({
        defaultBehavior: {
          delayMs: 10,
          events: [thinkingEvent],
        },
      });
      const contract = createContract();
      const handle = await adapterWithEvents.start('session-get-events', contract);

      await delay(50);

      const events = handle.getEvents!();
      expect(events).toHaveLength(1);
      expect(events[0].type).toBe('thinking');
    });
  });

  // ==========================================================================
  // Delay Behavior Tests
  // ==========================================================================

  describe('delay behavior', () => {
    it('completes after configured delay', async () => {
      const adapterWithDelay = new MockAdapter({
        defaultBehavior: { delayMs: 100 },
      });
      const contract = createContract();
      const sessionId = 'session-delay';
      await adapterWithDelay.start(sessionId, contract);

      // Should still be running after 20ms
      await delay(20);
      expect(adapterWithDelay.getStatus(sessionId)?.status).toBe('running');

      // Should be completed after 150ms
      await delay(150);
      const status = adapterWithDelay.getStatus(sessionId);
      // Session may be cleaned up, but if present should be completed
      if (status) {
        expect(status.status).toBe('completed');
      }
    });

    it('uses default delay when not specified', async () => {
      const contract = createContract();
      const sessionId = 'session-default-delay';
      await adapter.start(sessionId, contract);

      // Default delay is 10ms, so should complete quickly
      await delay(50);
      const status = adapter.getStatus(sessionId);
      // Session may be cleaned up
      if (status) {
        expect(status.status).toBe('completed');
      }
    });
  });

  // ==========================================================================
  // Behavior Resolution Tests
  // ==========================================================================

  describe('behavior resolution', () => {
    it('uses exact sessionId match first', async () => {
      const adapterWithBehaviors = new MockAdapter({
        defaultBehavior: { exitCode: 0, delayMs: 10 },
        behaviors: {
          'exact-session-id': { exitCode: 42 },
        },
      });
      const contract = createContract();
      await adapterWithBehaviors.start('exact-session-id', contract);

      await delay(50);

      const status = adapterWithBehaviors.getStatus('exact-session-id');
      expect(status?.exitCode).toBe(42);
    });

    it('uses prompt substring match', async () => {
      const adapterWithBehaviors = new MockAdapter({
        defaultBehavior: { exitCode: 0, delayMs: 10 },
        behaviors: {
          'special-prompt': { exitCode: 99 },
        },
      });
      const contract = createContract({
        input: { prompt: 'This contains special-prompt keyword' },
      });
      await adapterWithBehaviors.start('session-prompt-match', contract);

      await delay(50);

      const status = adapterWithBehaviors.getStatus('session-prompt-match');
      expect(status?.exitCode).toBe(99);
    });

    it('falls back to default behavior', async () => {
      const adapterWithBehaviors = new MockAdapter({
        defaultBehavior: { exitCode: 7, delayMs: 10 },
        behaviors: {
          'specific-key': { exitCode: 1 },
        },
      });
      const contract = createContract();
      await adapterWithBehaviors.start('unmatched-session', contract);

      await delay(50);

      const status = adapterWithBehaviors.getStatus('unmatched-session');
      expect(status?.exitCode).toBe(7);
    });

    it('accepts Map for behaviors', async () => {
      const behaviors = new Map<string, MockBehavior>();
      behaviors.set('map-session', { exitCode: 55, delayMs: 10 });

      const adapterWithMap = new MockAdapter({
        defaultBehavior: { exitCode: 0, delayMs: 10 },
        behaviors,
      });
      const contract = createContract();
      await adapterWithMap.start('map-session', contract);

      await delay(50);

      const status = adapterWithMap.getStatus('map-session');
      expect(status?.exitCode).toBe(55);
    });
  });

  // ==========================================================================
  // getStatus() Tests
  // ==========================================================================

  describe('getStatus()', () => {
    it('returns running status after start', async () => {
      const contract = createContract();
      const sessionId = 'session-status-running';
      await adapter.start(sessionId, contract);

      const status = adapter.getStatus(sessionId);

      expect(status?.status).toBe('running');
      expect(status?.pid).toBe(99999);
    });

    it('returns undefined for unknown session', () => {
      const status = adapter.getStatus('nonexistent-session');
      expect(status).toBeUndefined();
    });

    it('session is cleaned up after exit', async () => {
      const contract = createContract();
      const sessionId = 'session-cleanup';
      await adapter.start(sessionId, contract);

      // Wait for completion and cleanup
      await delay(150);

      const status = adapter.getStatus(sessionId);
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

    it('terminates session and sets cancelled status', async () => {
      const adapterWithDelay = new MockAdapter({
        defaultBehavior: { delayMs: 1000 },
      });
      const contract = createContract();
      const sessionId = 'session-to-stop';
      await adapterWithDelay.start(sessionId, contract);

      await adapterWithDelay.stop(sessionId);

      const status = adapterWithDelay.getStatus(sessionId);
      expect(status?.status).toBe('cancelled');
      expect(status?.exitCode).toBe(143);
    });

    it('emits exit event when stopped', async () => {
      const adapterWithDelay = new MockAdapter({
        defaultBehavior: { delayMs: 1000 },
      });
      const contract = createContract();
      const handle = await adapterWithDelay.start('session-stop-exit', contract);

      let exitCode: number | undefined;
      let exitSignal: string | undefined;
      handle.onExit((code, signal) => {
        exitCode = code;
        exitSignal = signal;
      });

      await adapterWithDelay.stop('session-stop-exit');

      expect(exitCode).toBe(143);
      expect(exitSignal).toBe('SIGTERM');
    });

    it('session is cleaned up after stop', async () => {
      const adapterWithDelay = new MockAdapter({
        defaultBehavior: { delayMs: 1000 },
      });
      const contract = createContract();
      await adapterWithDelay.start('session-stop-cleanup', contract);

      await adapterWithDelay.stop('session-stop-cleanup');

      // Wait for cleanup
      await delay(150);

      expect(adapterWithDelay.getStatus('session-stop-cleanup')).toBeUndefined();
    });
  });

  // ==========================================================================
  // checkHealth() Tests
  // ==========================================================================

  describe('checkHealth()', () => {
    it('always returns healthy', async () => {
      const health = await adapter.checkHealth();

      expect(health.healthy).toBe(true);
      expect(health.message).toBe('Mock adapter is ready');
      expect(health.dependencies).toHaveLength(0);
    });
  });

  // ==========================================================================
  // Configuration Methods
  // ==========================================================================

  describe('configuration methods', () => {
    it('setDefaultBehavior updates default', async () => {
      adapter.setDefaultBehavior({ exitCode: 123, delayMs: 10 });

      const contract = createContract();
      await adapter.start('session-new-default', contract);

      await delay(50);

      const status = adapter.getStatus('session-new-default');
      expect(status?.exitCode).toBe(123);
    });

    it('setBehavior adds per-session behavior', async () => {
      adapter.setBehavior('custom-session', { exitCode: 456, delayMs: 10 });

      const contract = createContract();
      await adapter.start('custom-session', contract);

      await delay(50);

      const status = adapter.getStatus('custom-session');
      expect(status?.exitCode).toBe(456);
    });

    it('clearBehaviors resets all behaviors', async () => {
      adapter.setDefaultBehavior({ exitCode: 999 });
      adapter.setBehavior('custom', { exitCode: 888 });

      adapter.clearBehaviors();

      const contract = createContract();
      await adapter.start('after-clear', contract);

      await delay(50);

      // Should use DEFAULT_BEHAVIOR (exitCode: 0)
      const status = adapter.getStatus('after-clear');
      expect(status?.exitCode).toBe(0);
    });

    it('getActiveSessions returns active session IDs', async () => {
      const adapterWithDelay = new MockAdapter({
        defaultBehavior: { delayMs: 1000 },
      });

      const contract = createContract();
      await adapterWithDelay.start('active-1', contract);
      await adapterWithDelay.start('active-2', contract);

      const activeSessions = adapterWithDelay.getActiveSessions();

      expect(activeSessions).toContain('active-1');
      expect(activeSessions).toContain('active-2');
      expect(activeSessions).toHaveLength(2);

      // Cleanup
      await adapterWithDelay.stop('active-1');
      await adapterWithDelay.stop('active-2');
    });
  });

  // ==========================================================================
  // Singleton Functions
  // ==========================================================================

  describe('singleton functions', () => {
    it('getMockAdapter returns global instance', () => {
      const adapter1 = getMockAdapter();
      const adapter2 = getMockAdapter();

      expect(adapter1).toBe(adapter2);
    });

    it('resetMockAdapter clears global instance', () => {
      const adapter1 = getMockAdapter();
      resetMockAdapter();
      const adapter2 = getMockAdapter();

      expect(adapter1).not.toBe(adapter2);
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

    it('handle provides event methods despite no jsonl_events capability', async () => {
      // MockAdapter provides event methods for testing convenience
      // even though it doesn't declare jsonl_events capability
      const contract = createContract();
      const handle = await adapter.start('session-event-methods', contract);

      expect(typeof handle.onAgentEvent).toBe('function');
      expect(typeof handle.getEvents).toBe('function');
    });

    it('handle does not provide PTY methods', async () => {
      const contract = createContract();
      const handle = await adapter.start('session-no-pty', contract);

      expect(handle.write).toBeUndefined();
      expect(handle.resize).toBeUndefined();
      expect(handle.getHistory).toBeUndefined();
    });
  });
});

// ============================================================================
// Shared Adapter Compliance Tests
// ============================================================================

// Run the shared compliance tests against MockAdapter
createAdapterComplianceTests(
  'MockAdapter',
  () => {
    resetMockAdapter();
    return new MockAdapter();
  },
  { skipExecution: true }
);
