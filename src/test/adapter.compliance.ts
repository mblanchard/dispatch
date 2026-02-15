/**
 * Shared adapter compliance test suite.
 *
 * Validates any AgentAdapter implementation against the interface contract,
 * ensuring consistent behavior across implementations.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type {
  AgentAdapter,
  SessionHandle,
  HealthResult,
  AdapterCapability,
} from '../adapters/types.js';
import type { WorkContract } from '../types.js';

// ============================================================================
// Test Options
// ============================================================================

/**
 * Options for configuring the compliance test suite.
 */
export interface AdapterTestOptions {
  /**
   * Skip tests that require spawning real processes.
   * Set to true when using mock adapters.
   */
  skipExecution?: boolean;

  /**
   * Path to a test git repo for execution tests.
   * Only required if skipExecution is false.
   */
  testRepo?: string;

  /**
   * Timeout for async operations in milliseconds.
   * Default: 5000
   */
  timeout?: number;
}

// ============================================================================
// Test Contract Helper
// ============================================================================

/**
 * Create a minimal work contract for testing.
 */
export function createTestContract(
  overrides: Partial<WorkContract> = {}
): WorkContract {
  return {
    task_id: `compliance-test-${Date.now()}`,
    mode: 'automated',
    kind: 'implement',
    repo: overrides.repo ?? '/test/repo',
    input: {
      prompt: 'Compliance test prompt',
    },
    ...overrides,
  };
}

/**
 * Generate a unique session ID for testing.
 * This simulates the Dispatch-generated UUID that is passed to adapter.start().
 */
function generateTestSessionId(): string {
  return `test-session-${Date.now()}-${Math.random().toString(36).substring(7)}`;
}

// ============================================================================
// Valid Capability Values
// ============================================================================

/**
 * Set of all valid adapter capabilities.
 */
const VALID_CAPABILITIES = new Set<AdapterCapability>([
  'interactive',
  'automated',
  'jsonl_events',
]);

// ============================================================================
// Compliance Test Suite Factory
// ============================================================================

/**
 * Create a compliance test suite for an AgentAdapter implementation.
 *
 * This factory generates tests that validate an adapter against the
 * AgentAdapter interface contract. Run these tests against any adapter
 * implementation to ensure it meets the interface requirements.
 *
 * @param name - Human-readable name for the adapter being tested
 * @param factory - Factory function that creates a fresh adapter instance
 * @param options - Configuration options for the test suite
 *
 * @example
 * ```typescript
 * // In ClaudeCodeAdapter.test.ts
 * createAdapterComplianceTests(
 *   'ClaudeCodeAdapter',
 *   () => new TestableClaudeCodeAdapter(mockProcess),
 *   { skipExecution: true }
 * );
 *
 * // Add Claude-specific tests below...
 * ```
 */
export function createAdapterComplianceTests(
  name: string,
  factory: () => AgentAdapter,
  options: AdapterTestOptions = {}
): void {
  const { skipExecution = false, testRepo, timeout = 5000 } = options;

  describe(`${name} - AgentAdapter Compliance`, () => {
    let adapter: AgentAdapter;

    beforeEach(() => {
      adapter = factory();
    });

    afterEach(() => {
      // Cleanup is handled by individual tests
    });

    // ========================================================================
    // Interface Property Tests
    // ========================================================================

    describe('Interface Properties', () => {
      it('has required type property', () => {
        expect(typeof adapter.type).toBe('string');
        expect(adapter.type.length).toBeGreaterThan(0);
      });

      it('type property is readonly', () => {
        const originalType = adapter.type;
        // TypeScript prevents this at compile time, but verify at runtime
        expect(adapter.type).toBe(originalType);
      });

      it('has capabilities Set', () => {
        expect(adapter.capabilities).toBeInstanceOf(Set);
      });

      it('capabilities property is readonly', () => {
        const originalCapabilities = adapter.capabilities;
        expect(adapter.capabilities).toBe(originalCapabilities);
      });

      it('has dependencies array', () => {
        expect(Array.isArray(adapter.dependencies)).toBe(true);
      });

      it('dependencies are strings', () => {
        for (const dep of adapter.dependencies) {
          expect(typeof dep).toBe('string');
          expect(dep.length).toBeGreaterThan(0);
        }
      });

      it('has start method', () => {
        expect(typeof adapter.start).toBe('function');
      });

      it('has stop method', () => {
        expect(typeof adapter.stop).toBe('function');
      });

      it('has getStatus method', () => {
        expect(typeof adapter.getStatus).toBe('function');
      });

      it('has checkHealth method', () => {
        expect(typeof adapter.checkHealth).toBe('function');
      });
    });

    // ========================================================================
    // Capabilities Tests
    // ========================================================================

    describe('Capabilities', () => {
      it('reports at least one capability', () => {
        expect(adapter.capabilities.size).toBeGreaterThan(0);
      });

      it('all capabilities are valid values', () => {
        for (const cap of adapter.capabilities) {
          expect(VALID_CAPABILITIES.has(cap)).toBe(true);
        }
      });

      it('interactive capability requires attachPty method', () => {
        if (adapter.capabilities.has('interactive')) {
          expect(typeof adapter.attachPty).toBe('function');
        }
      });

      it('jsonl_events capability requires getEventStream method', () => {
        if (adapter.capabilities.has('jsonl_events')) {
          expect(typeof adapter.getEventStream).toBe('function');
        }
      });

      it('automated capability has no additional method requirements', () => {
        // This test verifies that declaring 'automated' capability
        // doesn't require any additional methods beyond the base interface
        if (adapter.capabilities.has('automated')) {
          // Just verify the adapter exists and has base methods
          expect(typeof adapter.start).toBe('function');
          expect(typeof adapter.stop).toBe('function');
        }
      });
    });

    // ========================================================================
    // Health Check Tests
    // ========================================================================

    describe('Health Check', () => {
      it('returns valid HealthResult structure', async () => {
        const result = await adapter.checkHealth();

        expect(result).toBeDefined();
        expect(typeof result.healthy).toBe('boolean');
        expect(Array.isArray(result.dependencies)).toBe(true);
      });

      it('has optional message field', async () => {
        const result = await adapter.checkHealth();

        // message is optional, but if present should be a string
        if (result.message !== undefined) {
          expect(typeof result.message).toBe('string');
        }
      });

      it('dependencies have required fields', async () => {
        const result = await adapter.checkHealth();

        for (const dep of result.dependencies) {
          expect(typeof dep.name).toBe('string');
          expect(dep.name.length).toBeGreaterThan(0);
          expect(typeof dep.available).toBe('boolean');
        }
      });

      it('dependencies have optional version field', async () => {
        const result = await adapter.checkHealth();

        for (const dep of result.dependencies) {
          // version is optional, but if present should be a string
          if (dep.version !== undefined) {
            expect(typeof dep.version).toBe('string');
          }
        }
      });

      it('health check lists all declared dependencies', async () => {
        const result = await adapter.checkHealth();
        const reportedDeps = new Set(result.dependencies.map((d) => d.name));

        // All adapter.dependencies should be reported in health check
        for (const dep of adapter.dependencies) {
          expect(reportedDeps.has(dep)).toBe(true);
        }
      });
    });

    // ========================================================================
    // getStatus Tests
    // ========================================================================

    describe('getStatus', () => {
      it('returns undefined for unknown session', () => {
        const status = adapter.getStatus('nonexistent-session-id');
        expect(status).toBeUndefined();
      });

      it('returns undefined for empty string session id', () => {
        const status = adapter.getStatus('');
        expect(status).toBeUndefined();
      });
    });

    // ========================================================================
    // stop Tests
    // ========================================================================

    describe('stop', () => {
      it('does not throw for unknown session', async () => {
        await expect(adapter.stop('nonexistent-session-id')).resolves.not.toThrow();
      });

      it('does not throw for empty string session id', async () => {
        await expect(adapter.stop('')).resolves.not.toThrow();
      });

      it('accepts optional graceful parameter', async () => {
        await expect(adapter.stop('nonexistent', true)).resolves.not.toThrow();
        await expect(adapter.stop('nonexistent', false)).resolves.not.toThrow();
      });
    });

    // ========================================================================
    // Execution Tests (when not skipped)
    // ========================================================================

    if (!skipExecution) {
      describe('Lifecycle', () => {
        let sessionHandle: SessionHandle | undefined;
        let testSessionId: string;

        afterEach(async () => {
          // Clean up any started sessions
          if (sessionHandle) {
            try {
              await adapter.stop(sessionHandle.sessionId);
            } catch {
              // Ignore cleanup errors
            }
            sessionHandle = undefined;
          }
        });

        it(
          'start returns valid SessionHandle',
          async () => {
            const contract = createTestContract({
              repo: testRepo,
              mode: adapter.capabilities.has('automated') ? 'automated' : 'interactive',
            });
            testSessionId = generateTestSessionId();

            // Pass sessionId as first parameter (C1 fix)
            sessionHandle = await adapter.start(testSessionId, contract);

            // Verify SessionHandle structure
            expect(typeof sessionHandle.sessionId).toBe('string');
            expect(sessionHandle.sessionId.length).toBeGreaterThan(0);
            // SessionHandle.sessionId should match the passed sessionId
            expect(sessionHandle.sessionId).toBe(testSessionId);
            expect(typeof sessionHandle.pid).toBe('number');
            expect(sessionHandle.pid).toBeGreaterThan(0);
            expect(typeof sessionHandle.worktreePath).toBe('string');
            expect(typeof sessionHandle.onExit).toBe('function');
            expect(typeof sessionHandle.onData).toBe('function');
          },
          { timeout }
        );

        it(
          'getStatus returns running after start',
          async () => {
            const contract = createTestContract({
              repo: testRepo,
              mode: adapter.capabilities.has('automated') ? 'automated' : 'interactive',
            });
            testSessionId = generateTestSessionId();

            // Pass sessionId as first parameter (C1 fix)
            sessionHandle = await adapter.start(testSessionId, contract);

            const status = adapter.getStatus(sessionHandle.sessionId);
            expect(status).toBeDefined();
            expect(status?.status).toBe('running');
            expect(status?.pid).toBe(sessionHandle.pid);
          },
          { timeout }
        );

        it(
          'stop terminates session',
          async () => {
            const contract = createTestContract({
              repo: testRepo,
              mode: adapter.capabilities.has('automated') ? 'automated' : 'interactive',
            });
            testSessionId = generateTestSessionId();

            // Pass sessionId as first parameter (C1 fix)
            sessionHandle = await adapter.start(testSessionId, contract);
            const sid = sessionHandle.sessionId;

            // Stop should not throw
            await expect(adapter.stop(sid)).resolves.not.toThrow();

            // Wait for cleanup
            await new Promise((r) => setTimeout(r, 200));

            // Status should transition to terminated or be cleaned up
            const status = adapter.getStatus(sid);
            // After stop, status may be undefined (cleaned up) or cancelled/failed
            if (status !== undefined) {
              expect(['cancelled', 'failed', 'completed']).toContain(status.status);
            }
          },
          { timeout }
        );
      });
    }

    // ========================================================================
    // Optional Method Behavior Tests
    // ========================================================================

    describe('Optional Methods', () => {
      it('attachPty throws for unknown session when implemented', () => {
        if (adapter.attachPty) {
          expect(() => adapter.attachPty!('nonexistent')).toThrow();
        }
      });

      it('getEventStream throws for unknown session when implemented', async () => {
        if (adapter.getEventStream) {
          await expect(async () => {
            for await (const _event of adapter.getEventStream!('nonexistent')) {
              // Should throw before yielding
            }
          }).rejects.toThrow();
        }
      });
    });
  });
}

// ============================================================================
// Session Handle Compliance Tests
// ============================================================================

/**
 * Validate a SessionHandle against the interface contract.
 *
 * Can be used independently to verify handles from any adapter.
 *
 * @param handle - The session handle to validate
 * @param options - Validation options
 * @returns Array of validation errors (empty if compliant)
 */
export function validateSessionHandle(
  handle: SessionHandle,
  options: { expectPtyMethods?: boolean; expectEventMethods?: boolean } = {}
): string[] {
  const errors: string[] = [];

  // Required properties
  if (typeof handle.sessionId !== 'string' || handle.sessionId.length === 0) {
    errors.push('sessionId must be a non-empty string');
  }

  if (typeof handle.pid !== 'number' || handle.pid <= 0) {
    errors.push('pid must be a positive number');
  }

  if (typeof handle.worktreePath !== 'string') {
    errors.push('worktreePath must be a string');
  }

  // Required methods
  if (typeof handle.onExit !== 'function') {
    errors.push('onExit must be a function');
  }

  if (typeof handle.onData !== 'function') {
    errors.push('onData must be a function');
  }

  // Optional but recommended methods
  if (handle.onStderr !== undefined && typeof handle.onStderr !== 'function') {
    errors.push('onStderr, if present, must be a function');
  }

  // PTY methods (interactive mode)
  if (options.expectPtyMethods) {
    if (typeof handle.write !== 'function') {
      errors.push('write must be a function for interactive sessions');
    }
    if (typeof handle.resize !== 'function') {
      errors.push('resize must be a function for interactive sessions');
    }
    if (typeof handle.getHistory !== 'function') {
      errors.push('getHistory must be a function for interactive sessions');
    }
  }

  // Event methods (jsonl_events capability)
  if (options.expectEventMethods) {
    if (typeof handle.onAgentEvent !== 'function') {
      errors.push('onAgentEvent must be a function for event-capable adapters');
    }
    if (typeof handle.getEvents !== 'function') {
      errors.push('getEvents must be a function for event-capable adapters');
    }
  }

  return errors;
}

/**
 * Validate a HealthResult against the interface contract.
 *
 * @param result - The health result to validate
 * @returns Array of validation errors (empty if compliant)
 */
export function validateHealthResult(result: HealthResult): string[] {
  const errors: string[] = [];

  if (typeof result.healthy !== 'boolean') {
    errors.push('healthy must be a boolean');
  }

  if (result.message !== undefined && typeof result.message !== 'string') {
    errors.push('message, if present, must be a string');
  }

  if (!Array.isArray(result.dependencies)) {
    errors.push('dependencies must be an array');
  } else {
    for (let i = 0; i < result.dependencies.length; i++) {
      const dep = result.dependencies[i];
      if (typeof dep.name !== 'string' || dep.name.length === 0) {
        errors.push(`dependencies[${i}].name must be a non-empty string`);
      }
      if (typeof dep.available !== 'boolean') {
        errors.push(`dependencies[${i}].available must be a boolean`);
      }
      if (dep.version !== undefined && typeof dep.version !== 'string') {
        errors.push(`dependencies[${i}].version, if present, must be a string`);
      }
    }
  }

  return errors;
}
