/**
 * AgentAdapter interface definition.
 *
 * Defines the contract for agent runtime adapters that wrap CLI tools
 * (Claude Code, Codex, etc.) behind a common API.
 */

import type { WorkContract } from '../types.js';
import type {
  AdapterCapability,
  SessionHandle,
  SessionStatus,
  HealthResult,
  PtyStream,
  AgentEvent,
} from './types.js';

/**
 * AgentAdapter defines the contract for agent runtime adapters.
 *
 * Implementations wrap specific CLI tools (Claude Code, Codex, etc.) and provide
 * a uniform interface for session management. This abstraction allows Dispatch to
 * support multiple agent runtimes without changes to orchestration logic.
 *
 * ## Implementing an Adapter
 *
 * To implement a new adapter:
 * 1. Implement all required methods (start, stop, getStatus, checkHealth)
 * 2. Declare supported capabilities in the capabilities Set
 * 3. Implement optional methods for declared capabilities:
 *    - 'interactive' capability requires attachPty() method
 *    - 'jsonl_events' capability requires getEventStream() method
 *    - 'automated' capability has no additional method requirements
 *
 * ## Capability Validation
 *
 * Use the validation helpers from './validation.js' to verify adapter compliance:
 * - `validateCapability(adapter, 'interactive')` - throws if not supported
 * - `hasCapability(adapter, 'jsonl_events')` - returns boolean
 * - `assertAdapterCompliance(adapter)` - validates all declared capabilities
 *
 * @example
 * ```typescript
 * // Creating and using an adapter
 * const adapter = new ClaudeCodeAdapter();
 * const health = await adapter.checkHealth();
 *
 * if (health.healthy) {
 *   const handle = await adapter.start(contract);
 *
 *   handle.onExit((code) => {
 *     console.log('Session completed with code:', code);
 *   });
 *
 *   handle.onData((data) => {
 *     console.log('Output:', data);
 *   });
 * }
 * ```
 *
 * @see ClaudeCodeAdapter - Reference implementation for Claude Code CLI
 * @see validateCapability - Capability validation helper
 * @see hasCapability - Capability check helper
 */
export interface AgentAdapter {
  /**
   * Unique adapter type identifier.
   *
   * Must match the agent_type values in WorkContract for routing.
   * By convention, use lowercase with hyphens (e.g., 'claude-code', 'codex').
   *
   * @example 'claude-code'
   */
  readonly type: string;

  /**
   * Set of capabilities this adapter supports.
   *
   * Capabilities determine which optional methods are available:
   * - 'interactive': PTY-based sessions with attachPty() method
   * - 'automated': Headless execution (no additional methods required)
   * - 'jsonl_events': Event streaming with getEventStream() method
   *
   * An adapter may support multiple capabilities simultaneously.
   *
   * @example new Set(['interactive', 'automated', 'jsonl_events'])
   */
  readonly capabilities: Set<AdapterCapability>;

  /**
   * List of required external dependencies (binaries) for this adapter.
   *
   * These are checked during health checks to ensure the adapter can function.
   * Typically includes the CLI tool name (e.g., 'claude', 'codex').
   *
   * @example ['claude']
   */
  readonly dependencies: string[];

  /**
   * Start a new session for the given work contract.
   *
   * Creates a new agent session in either automated or interactive mode
   * based on the contract's mode field. The returned SessionHandle provides
   * callbacks for monitoring the session lifecycle and I/O.
   *
   * IMPORTANT: The sessionId parameter is the Dispatch-generated UUID that
   * identifies this session throughout its lifecycle. Adapters MUST use this
   * ID (not contract.task_id) as the internal key for the session, ensuring
   * that stop(), getStatus(), and other operations can find the session.
   *
   * @param sessionId - The Dispatch-generated session UUID (used as internal key)
   * @param contract - The work contract defining what to execute
   * @returns A session handle for monitoring and control
   * @throws Error if the session cannot be started
   */
  start(sessionId: string, contract: WorkContract): Promise<SessionHandle>;

  /**
   * Stop a running session.
   *
   * Terminates the agent process. With graceful=true, sends SIGTERM first
   * and waits briefly before escalating to SIGKILL. With graceful=false,
   * immediately sends SIGKILL.
   *
   * Safe to call multiple times or on already-stopped sessions.
   *
   * @param sessionId - The session identifier to stop
   * @param graceful - If true (default), attempt graceful shutdown first
   */
  stop(sessionId: string, graceful?: boolean): Promise<void>;

  /**
   * Get the current status of a session.
   *
   * Returns real-time status including process ID, exit code, and any error
   * information. Returns undefined for unknown session IDs.
   *
   * @param sessionId - The session identifier to query
   * @returns Session status, or undefined if not found
   */
  getStatus(sessionId: string): SessionStatus | undefined;

  /**
   * Check if adapter dependencies are available.
   *
   * Verifies that all required binaries are installed and accessible.
   * Returns detailed status for each dependency including version info.
   *
   * @returns Health check result with per-dependency status
   */
  checkHealth(): Promise<HealthResult>;

  // --- Optional methods based on capabilities ---

  /**
   * Attach to an interactive session's PTY stream.
   *
   * **Requires 'interactive' capability.**
   *
   * @param sessionId - The interactive session to attach to
   * @returns PTY stream for terminal I/O
   * @throws Error if session not found or not in interactive mode
   */
  attachPty?(sessionId: string): PtyStream;

  /**
   * Get an async event stream for a session.
   *
   * **Requires 'jsonl_events' capability.**
   *
   * @param sessionId - The session to subscribe to
   * @returns Async iterable of agent events
   * @throws Error if session not found
   */
  getEventStream?(sessionId: string): AsyncIterable<AgentEvent>;
}
