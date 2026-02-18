/**
 * Mock adapter for testing purposes.
 *
 * Provides a configurable mock implementation of the AgentAdapter interface
 * for integration testing without real agent dependencies.
 *
 * Supports automated mode only (per design requirements).
 */

import { EventEmitter } from 'events';
import type { WorkContract } from '../types.js';
import type {
  AgentAdapter,
  AdapterCapability,
  SessionHandle,
  SessionStatus,
  HealthResult,
  AgentEvent,
} from './types.js';

// ============================================================================
// Types
// ============================================================================

/**
 * Behavior configuration for a mock session.
 */
export interface MockBehavior {
  /** Delay in ms before completing (default: 10) */
  delayMs?: number;
  /** Exit code to return (default: 0) */
  exitCode?: number;
  /** Status to set: 'completed' | 'failed' | 'cancelled' (derived from exitCode if not set) */
  status?: 'completed' | 'failed' | 'cancelled';
  /** Stdout output to emit */
  stdout?: string;
  /** Stderr output to emit */
  stderr?: string;
  /** AgentEvents to emit during session */
  events?: AgentEvent[];
  /** Error to simulate on spawn (for testing error paths) */
  spawnError?: Error;
}

/**
 * Configuration for the MockAdapter.
 */
export interface MockAdapterConfig {
  /** Default behavior for all sessions */
  defaultBehavior?: MockBehavior;
  /** Per-session behaviors keyed by sessionId or prompt substring match */
  behaviors?: Map<string, MockBehavior> | Record<string, MockBehavior>;
}

// ============================================================================
// Session State
// ============================================================================

interface MockSessionState {
  sessionId: string;
  contract: WorkContract;
  worktreePath: string;
  status: SessionStatus;
  emitter: EventEmitter;
  stdout: string;
  stderr: string;
  events: AgentEvent[];
  timeoutId?: ReturnType<typeof setTimeout>;
}

// ============================================================================
// Default Behavior
// ============================================================================

const DEFAULT_BEHAVIOR: Required<Omit<MockBehavior, 'spawnError' | 'events' | 'stdout' | 'stderr' | 'status'>> = {
  delayMs: 10,
  exitCode: 0,
};

/** Fake PID for mock sessions */
const MOCK_PID = 99999;

// ============================================================================
// MockAdapter Implementation
// ============================================================================

/**
 * Mock adapter for testing Dispatch without real agent dependencies.
 *
 * Supports automated mode only with configurable behavior for:
 * - Exit codes (success/failure scenarios)
 * - Delays (for timeout testing)
 * - Event emission
 * - Output (stdout/stderr)
 *
 * @example
 * ```typescript
 * const mockAdapter = new MockAdapter({
 *   defaultBehavior: {
 *     exitCode: 0,
 *     delayMs: 50,
 *     stdout: 'Task completed successfully',
 *   },
 * });
 *
 * const { services } = createApp({
 *   configService,
 *   adapters: [mockAdapter],
 * });
 * ```
 */
export class MockAdapter implements AgentAdapter {
  readonly type = 'mock';
  readonly capabilities = new Set<AdapterCapability>(['automated']);
  readonly dependencies: string[] = [];

  /** Active sessions by ID */
  private sessions = new Map<string, MockSessionState>();

  /** Default behavior for all sessions */
  private defaultBehavior: MockBehavior;

  /** Per-session behaviors */
  private behaviors: Map<string, MockBehavior>;

  constructor(config: MockAdapterConfig = {}) {
    this.defaultBehavior = config.defaultBehavior ?? {};

    // Convert Record to Map if needed
    if (config.behaviors instanceof Map) {
      this.behaviors = config.behaviors;
    } else if (config.behaviors) {
      this.behaviors = new Map(Object.entries(config.behaviors));
    } else {
      this.behaviors = new Map();
    }
  }

  /**
   * Start a mock session for the given work contract.
   *
   * @param sessionId - The Dispatch-generated session UUID
   * @param contract - The work contract defining what to execute
   */
  async start(sessionId: string, contract: WorkContract): Promise<SessionHandle> {
    const worktreePath = contract.workspace ?? contract.repo;

    if (contract.mode === 'interactive') {
      throw new Error("Mock adapter does not support 'interactive' mode");
    }

    // Resolve behavior for this session
    const behavior = this.resolveBehavior(sessionId, contract);

    // Check for spawn error simulation
    if (behavior.spawnError) {
      throw behavior.spawnError;
    }

    // Create session state
    const emitter = new EventEmitter();
    const state: MockSessionState = {
      sessionId,
      contract,
      worktreePath,
      status: { status: 'running', pid: MOCK_PID },
      emitter,
      stdout: '',
      stderr: '',
      events: [],
    };

    this.sessions.set(sessionId, state);

    // Schedule async completion
    this.scheduleCompletion(state, behavior);

    return this.createHandle(state);
  }

  /**
   * Stop a running mock session.
   */
  async stop(sessionId: string, _graceful = true): Promise<void> {
    const state = this.sessions.get(sessionId);
    if (!state) {
      return;
    }

    // Clear any pending timeout
    if (state.timeoutId) {
      clearTimeout(state.timeoutId);
    }

    // Set cancelled status
    state.status = { status: 'cancelled', pid: MOCK_PID, exitCode: 143 };
    state.emitter.emit('exit', 143, 'SIGTERM');

    // Clean up after short delay
    setTimeout(() => {
      this.sessions.delete(sessionId);
    }, 100);
  }

  /**
   * Get current status of a session.
   */
  getStatus(sessionId: string): SessionStatus | undefined {
    const state = this.sessions.get(sessionId);
    return state?.status;
  }

  /**
   * Mock health check - always returns healthy.
   */
  async checkHealth(): Promise<HealthResult> {
    return {
      healthy: true,
      message: 'Mock adapter is ready',
      dependencies: [],
    };
  }

  /**
   * Update the default behavior for new sessions.
   */
  setDefaultBehavior(behavior: MockBehavior): void {
    this.defaultBehavior = behavior;
  }

  /**
   * Set behavior for a specific sessionId or prompt substring.
   */
  setBehavior(key: string, behavior: MockBehavior): void {
    this.behaviors.set(key, behavior);
  }

  /**
   * Clear all configured behaviors.
   */
  clearBehaviors(): void {
    this.behaviors.clear();
    this.defaultBehavior = {};
  }

  /**
   * Get all active session IDs.
   */
  getActiveSessions(): string[] {
    return Array.from(this.sessions.keys());
  }

  /**
   * Resolve behavior for a session by checking:
   * 1. Exact sessionId match
   * 2. Prompt substring match
   * 3. Default behavior
   */
  private resolveBehavior(sessionId: string, contract: WorkContract): MockBehavior {
    // Check for exact sessionId match
    if (this.behaviors.has(sessionId)) {
      return { ...this.defaultBehavior, ...this.behaviors.get(sessionId) };
    }

    // Check for prompt substring match
    const prompt = contract.input.prompt;
    for (const [key, behavior] of this.behaviors) {
      if (prompt.includes(key)) {
        return { ...this.defaultBehavior, ...behavior };
      }
    }

    // Fall back to default
    return this.defaultBehavior;
  }

  /**
   * Schedule async completion of the session.
   */
  private scheduleCompletion(state: MockSessionState, behavior: MockBehavior): void {
    const delay = behavior.delayMs ?? DEFAULT_BEHAVIOR.delayMs;

    state.timeoutId = setTimeout(() => {
      this.completeSession(state, behavior);
    }, delay);
  }

  /**
   * Complete the session with the configured behavior.
   */
  private completeSession(state: MockSessionState, behavior: MockBehavior): void {
    const { emitter, sessionId } = state;

    // Emit stdout if configured
    if (behavior.stdout) {
      state.stdout += behavior.stdout;
      emitter.emit('data', behavior.stdout);
    }

    // Emit stderr if configured
    if (behavior.stderr) {
      state.stderr += behavior.stderr;
      emitter.emit('stderr', behavior.stderr);
    }

    // Emit events if configured
    if (behavior.events) {
      for (const event of behavior.events) {
        // Populate sessionId if not set
        const eventWithSession: AgentEvent = {
          ...event,
          sessionId: event.sessionId || sessionId,
        };
        state.events.push(eventWithSession);
        emitter.emit('agentEvent', eventWithSession);
      }
    }

    // Determine exit code and status
    const exitCode = behavior.exitCode ?? DEFAULT_BEHAVIOR.exitCode;
    let finalStatus: 'completed' | 'failed' | 'cancelled';

    if (behavior.status) {
      finalStatus = behavior.status;
    } else if (exitCode === 0) {
      finalStatus = 'completed';
    } else if (exitCode === 130 || exitCode === 143) {
      finalStatus = 'cancelled';
    } else {
      finalStatus = 'failed';
    }

    // Update status
    state.status = {
      status: finalStatus,
      pid: MOCK_PID,
      exitCode,
      error: finalStatus === 'failed' ? `Process exited with code ${exitCode}` : undefined,
    };

    // Emit exit event
    emitter.emit('exit', exitCode, undefined);

    // Clean up session after a short delay
    setTimeout(() => {
      this.sessions.delete(sessionId);
    }, 100);
  }

  /**
   * Create a SessionHandle from session state.
   */
  private createHandle(state: MockSessionState): SessionHandle {
    const { sessionId, worktreePath, emitter, events } = state;

    return {
      sessionId,
      pid: MOCK_PID,
      worktreePath,

      onExit(callback: (exitCode: number, signal?: string) => void): void {
        emitter.on('exit', callback);
      },

      onData(callback: (data: string) => void): void {
        emitter.on('data', callback);
      },

      onStderr(callback: (data: string) => void): void {
        emitter.on('stderr', callback);
      },

      onAgentEvent(callback: (event: AgentEvent) => void): void {
        emitter.on('agentEvent', callback);
      },

      getEvents(): AgentEvent[] {
        return [...events];
      },
    };
  }
}

// ============================================================================
// Singleton
// ============================================================================

let globalAdapter: MockAdapter | null = null;

/**
 * Get the global MockAdapter instance.
 */
export function getMockAdapter(): MockAdapter {
  if (!globalAdapter) {
    globalAdapter = new MockAdapter();
  }
  return globalAdapter;
}

/**
 * Reset the global adapter instance.
 * Useful for testing.
 */
export function resetMockAdapter(): void {
  globalAdapter = null;
}
