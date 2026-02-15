/**
 * Strict mock adapter factory for Phase 1 termination path tests.
 *
 * Creates mock adapters that validate session IDs on all operations.
 * If an unexpected session ID is passed, the mock throws an error,
 * ensuring the session identity fix (C1) and multi-adapter support (C2)
 * are working correctly.
 */

import { vi } from 'vitest';
import type { AgentAdapter, AdapterCapability, SessionHandle, SessionStatus, HealthResult } from '../../adapters/types.js';
import type { WorkContract } from '../../types.js';

/**
 * Configuration for strict mock adapter behavior
 */
export interface StrictMockAdapterConfig {
  /** Expected session IDs that this adapter should accept */
  expectedSessionIds: Set<string>;
  /** Adapter type (e.g., 'claude-code', 'codex') */
  type: string;
  /** Optional capabilities (defaults to ['automated', 'interactive']) */
  capabilities?: AdapterCapability[];
  /** Delay before onExit callback fires (ms) */
  exitDelayMs?: number;
  /** Exit code to return */
  exitCode?: number;
}

/**
 * Strict mock adapter that validates all session IDs.
 *
 * Throws errors if:
 * - start() is called with a session ID not in expectedSessionIds
 * - stop() is called with a session ID not in expectedSessionIds
 * - getStatus() is called with an unknown session ID (returns undefined, as per interface)
 */
export class StrictMockAdapter implements AgentAdapter {
  readonly type: string;
  readonly capabilities: Set<AdapterCapability>;
  readonly dependencies: string[] = [];

  private expectedSessionIds: Set<string>;
  private exitDelayMs: number;
  private exitCode: number;

  /** Track which session IDs have been started */
  private activeSessions = new Map<string, { exitCallback?: (code: number) => void }>();

  /** Spy functions for assertions */
  readonly startSpy = vi.fn<(sessionId: string, contract: WorkContract) => Promise<SessionHandle>>();
  readonly stopSpy = vi.fn<(sessionId: string, graceful?: boolean) => Promise<void>>();
  readonly getStatusSpy = vi.fn<(sessionId: string) => SessionStatus | undefined>();
  readonly checkHealthSpy = vi.fn<() => Promise<HealthResult>>();

  constructor(config: StrictMockAdapterConfig) {
    this.type = config.type;
    this.expectedSessionIds = config.expectedSessionIds;
    this.capabilities = new Set(config.capabilities ?? ['automated', 'interactive']);
    this.exitDelayMs = config.exitDelayMs ?? 10;
    this.exitCode = config.exitCode ?? 0;
  }

  /**
   * Add a session ID to the expected set (useful for dynamic tests)
   */
  expectSession(sessionId: string): void {
    this.expectedSessionIds.add(sessionId);
  }

  /**
   * Remove a session ID from the expected set
   */
  unexpectSession(sessionId: string): void {
    this.expectedSessionIds.delete(sessionId);
  }

  /**
   * Get the set of session IDs that were started
   */
  getStartedSessions(): string[] {
    return Array.from(this.activeSessions.keys());
  }

  /**
   * Get the set of session IDs that were stopped
   */
  getStoppedSessions(): string[] {
    return this.stopSpy.mock.calls.map(call => call[0]);
  }

  /**
   * Manually trigger exit for a session (for testing)
   */
  triggerExit(sessionId: string, code?: number): void {
    const session = this.activeSessions.get(sessionId);
    if (session?.exitCallback) {
      session.exitCallback(code ?? this.exitCode);
      this.activeSessions.delete(sessionId);
    }
  }

  async start(sessionId: string, contract: WorkContract): Promise<SessionHandle> {
    // Record the call
    this.startSpy(sessionId, contract);

    // Strict validation: session ID must be expected
    if (!this.expectedSessionIds.has(sessionId)) {
      throw new Error(
        `StrictMockAdapter[${this.type}]: Unexpected session ID in start(): "${sessionId}". ` +
        `Expected one of: [${[...this.expectedSessionIds].join(', ')}]`
      );
    }

    const worktreePath = contract.workspace ?? contract.repo;
    const session: { exitCallback?: (code: number) => void } = {};
    this.activeSessions.set(sessionId, session);

    const handle: SessionHandle = {
      sessionId,
      pid: 12345 + Math.floor(Math.random() * 1000),
      worktreePath,
      onExit: (callback) => {
        session.exitCallback = callback;

        // Auto-exit after delay
        setTimeout(() => {
          if (this.activeSessions.has(sessionId)) {
            callback(this.exitCode);
            this.activeSessions.delete(sessionId);
          }
        }, this.exitDelayMs);
      },
      onData: () => {},
      onStderr: () => {},
    };

    return handle;
  }

  async stop(sessionId: string, graceful = true): Promise<void> {
    // Record the call
    this.stopSpy(sessionId, graceful);

    // Strict validation: session ID must be expected
    if (!this.expectedSessionIds.has(sessionId)) {
      throw new Error(
        `StrictMockAdapter[${this.type}]: Unexpected session ID in stop(): "${sessionId}". ` +
        `Expected one of: [${[...this.expectedSessionIds].join(', ')}]`
      );
    }

    // Trigger exit callback if session is active
    const session = this.activeSessions.get(sessionId);
    if (session?.exitCallback) {
      session.exitCallback(graceful ? 143 : 137); // SIGTERM (143) or SIGKILL (137)
      this.activeSessions.delete(sessionId);
    }
  }

  getStatus(sessionId: string): SessionStatus | undefined {
    this.getStatusSpy(sessionId);

    if (this.activeSessions.has(sessionId)) {
      return { status: 'running', pid: 12345 };
    }
    return undefined;
  }

  async checkHealth(): Promise<HealthResult> {
    this.checkHealthSpy();

    return {
      healthy: true,
      message: `StrictMockAdapter[${this.type}] is healthy`,
      dependencies: [{ name: this.type, available: true }],
    };
  }
}

/**
 * Factory function to create a strict mock adapter.
 *
 * @param type - Adapter type identifier
 * @param expectedSessionIds - Set of session IDs this adapter should accept
 * @param options - Additional configuration options
 */
export function createStrictMockAdapter(
  type: string,
  expectedSessionIds: Set<string>,
  options: {
    capabilities?: AdapterCapability[];
    exitDelayMs?: number;
    exitCode?: number;
  } = {}
): StrictMockAdapter {
  return new StrictMockAdapter({
    type,
    expectedSessionIds,
    ...options,
  });
}

/**
 * Factory function to create a strict mock adapter that accepts any session ID.
 * Session IDs are dynamically added to the expected set when start() is called.
 *
 * Useful for tests where the session ID is generated at runtime.
 *
 * @param type - Adapter type identifier
 * @param options - Additional configuration options
 */
export function createPermissiveMockAdapter(
  type: string,
  options: {
    capabilities?: AdapterCapability[];
    exitDelayMs?: number;
    exitCode?: number;
  } = {}
): StrictMockAdapter {
  // Create with empty expected set
  const adapter = new StrictMockAdapter({
    type,
    expectedSessionIds: new Set(),
    ...options,
  });

  // Override start to auto-expect session IDs
  const originalStart = adapter.start.bind(adapter);
  adapter.start = async (sessionId: string, contract: WorkContract) => {
    adapter.expectSession(sessionId);
    return originalStart(sessionId, contract);
  };

  // Override stop to be permissive for sessions that were started
  const originalStop = adapter.stop.bind(adapter);
  adapter.stop = async (sessionId: string, graceful = true) => {
    // Only expect if not already expected
    if (adapter.getStartedSessions().includes(sessionId)) {
      adapter.expectSession(sessionId);
    }
    return originalStop(sessionId, graceful);
  };

  return adapter;
}
