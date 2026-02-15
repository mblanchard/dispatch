/**
 * Claude Code adapter for the AgentAdapter interface.
 *
 * Supports both automated (headless) and interactive (PTY) modes.
 * - Automated mode: Uses child_process with --print flag for headless execution
 * - Interactive mode: Uses node-pty for full terminal emulation with bidirectional I/O
 *
 * This adapter delegates to specialized session modules:
 * - InteractiveSession: PTY session management
 * - AutomatedSession: Headless session management
 */

import { execSync } from 'child_process';
import type { WorkContract } from '../types.js';
import type {
  AgentAdapter,
  AgentEvent,
  AdapterCapability,
  SessionHandle,
  SessionStatus,
  HealthResult,
  DependencyStatus,
  PtyStream,
} from './types.js';
import { getConfigService } from '../services/ConfigService.js';
import { InteractiveSession } from './claude/InteractiveSession.js';
import { AutomatedSession } from './claude/AutomatedSession.js';
import {
  IGNORED_EXIT_CODES,
  GRACEFUL_STOP_TIMEOUT_MS,
  type AnySessionState,
  type InteractiveSessionState,
  isInteractiveState,
} from './claude/types.js';

// Re-export IGNORED_EXIT_CODES for backward compatibility
export { IGNORED_EXIT_CODES };

/**
 * Adapter for Claude Code CLI.
 *
 * Supports both automated (headless via `--print`) and interactive (PTY) modes.
 * Detects completion via exit code: 0 = success, non-zero = failure.
 */
export class ClaudeCodeAdapter implements AgentAdapter {
  readonly type = 'claude-code';
  readonly capabilities = new Set<AdapterCapability>([
    'interactive',
    'automated',
    'jsonl_events',
  ]);
  readonly dependencies = ['claude'];

  /** Path to claude binary */
  private claudePath: string;

  /** Active sessions by ID (both automated and interactive) */
  private sessions = new Map<string, AnySessionState>();

  /** Session modules */
  private interactiveSession: InteractiveSession;
  private automatedSession: AutomatedSession;

  constructor(claudePath?: string) {
    this.claudePath = claudePath ?? this.resolveClaudePath();
    this.interactiveSession = new InteractiveSession(this.claudePath);
    this.automatedSession = new AutomatedSession(this.claudePath);
  }

  /**
   * Start a session for the given work contract.
   *
   * Routes to interactive (PTY) or automated (child_process) mode based on contract.mode.
   *
   * @param sessionId - The Dispatch-generated session UUID (used as internal key)
   * @param contract - The work contract defining what to execute
   */
  async start(sessionId: string, contract: WorkContract): Promise<SessionHandle> {
    const worktreePath = contract.workspace ?? contract.repo;

    if (contract.mode === 'interactive') {
      return this.startInteractive(sessionId, worktreePath, contract);
    }

    return this.startAutomated(sessionId, worktreePath, contract);
  }

  /**
   * Start an automated (headless) session.
   */
  private async startAutomated(
    sessionId: string,
    worktreePath: string,
    contract: WorkContract
  ): Promise<SessionHandle> {
    const { state, handle } = this.automatedSession.start(sessionId, worktreePath, contract);

    // Register cleanup on exit
    state.emitter.once('exit', () => {
      setTimeout(() => this.sessions.delete(sessionId), 100);
    });

    this.sessions.set(sessionId, state);
    return handle;
  }

  /**
   * Start an interactive session using node-pty.
   */
  private async startInteractive(
    sessionId: string,
    worktreePath: string,
    contract: WorkContract
  ): Promise<SessionHandle> {
    const { state, handle } = this.interactiveSession.start(sessionId, worktreePath, contract);

    // Register cleanup on exit
    state.emitter.once('exit', () => {
      setTimeout(() => this.sessions.delete(sessionId), 100);
    });

    this.sessions.set(sessionId, state);
    return handle;
  }

  /**
   * Stop a running session (works for both automated and PTY sessions).
   */
  async stop(sessionId: string, graceful = true): Promise<void> {
    const state = this.sessions.get(sessionId);
    if (!state) {
      return;
    }

    if (isInteractiveState(state)) {
      await this.interactiveSession.stop(
        state,
        graceful,
        (pid) => this.sendTermSignal(pid),
        (pid) => this.forceKill(pid),
        GRACEFUL_STOP_TIMEOUT_MS
      );
    } else {
      await this.automatedSession.stop(
        state,
        graceful,
        (pid) => this.sendTermSignal(pid),
        (pid) => this.forceKill(pid),
        GRACEFUL_STOP_TIMEOUT_MS
      );
    }
  }

  /**
   * Get current status of a session.
   */
  getStatus(sessionId: string): SessionStatus | undefined {
    const state = this.sessions.get(sessionId);
    return state?.status;
  }

  /**
   * Check if claude binary is available.
   */
  async checkHealth(): Promise<HealthResult> {
    const deps: DependencyStatus[] = [];
    const claudeStatus = await this.checkClaudeBinary();
    deps.push(claudeStatus);

    const healthy = deps.every((d) => d.available);

    return {
      healthy,
      message: healthy ? 'Claude Code adapter is ready' : 'Claude binary not found',
      dependencies: deps,
    };
  }

  /**
   * Attach to an interactive session's PTY.
   *
   * Returns a PtyStream wrapper that provides write, resize, and data
   * subscription capabilities for real-time terminal interaction.
   */
  attachPty(sessionId: string): PtyStream {
    const state = this.sessions.get(sessionId);

    if (!state) {
      throw new Error(`Session '${sessionId}' not found`);
    }

    if (!isInteractiveState(state)) {
      throw new Error(`Session '${sessionId}' is not interactive (mode: ${state.mode})`);
    }

    const ptyState = state as InteractiveSessionState;
    const { ptyProcess, emitter } = ptyState;

    return {
      write(data: string): void {
        ptyProcess.write(data);
      },

      resize(cols: number, rows: number): void {
        ptyProcess.resize(cols, rows);
      },

      onData(handler: (data: string) => void): void {
        emitter.on('data', handler);
      },

      close(): void {
        try {
          ptyProcess.kill();
        } catch {
          // May already be closed
        }
      },
    };
  }

  /**
   * Get event stream for a session.
   *
   * Returns an async iterable that yields AgentEvents as they are parsed
   * from the session's JSONL output stream.
   */
  async *getEventStream(sessionId: string): AsyncIterable<AgentEvent> {
    const state = this.sessions.get(sessionId);

    if (!state) {
      throw new Error(`Session '${sessionId}' not found`);
    }

    // Yield existing events first
    for (const event of state.events) {
      yield event;
    }

    // Create an event queue for new events
    const eventQueue: AgentEvent[] = [];
    let resolveWait: (() => void) | null = null;
    let sessionEnded = false;

    const eventHandler = (event: AgentEvent) => {
      eventQueue.push(event);
      if (resolveWait) {
        resolveWait();
        resolveWait = null;
      }
    };

    const exitHandler = () => {
      sessionEnded = true;
      if (resolveWait) {
        resolveWait();
        resolveWait = null;
      }
    };

    state.emitter.on('agentEvent', eventHandler);
    state.emitter.on('exit', exitHandler);

    try {
      while (!sessionEnded || eventQueue.length > 0) {
        if (eventQueue.length > 0) {
          yield eventQueue.shift()!;
        } else if (!sessionEnded) {
          await new Promise<void>((resolve) => {
            resolveWait = resolve;
          });
        }
      }
    } finally {
      state.emitter.off('agentEvent', eventHandler);
      state.emitter.off('exit', exitHandler);
    }
  }

  /**
   * Send termination signal to process.
   */
  private sendTermSignal(pid: number): void {
    try {
      if (process.platform === 'win32') {
        execSync(`taskkill /PID ${pid}`, { stdio: 'ignore' });
      } else {
        process.kill(pid, 'SIGTERM');
      }
    } catch {
      // Process may have already exited
    }
  }

  /**
   * Force kill process and all children.
   */
  private forceKill(pid: number): void {
    try {
      if (process.platform === 'win32') {
        execSync(`taskkill /T /F /PID ${pid}`, { stdio: 'ignore' });
      } else {
        process.kill(pid, 'SIGKILL');
      }
    } catch {
      // Process may have already exited
    }
  }

  /**
   * Check if claude binary exists and get version.
   * Protected to allow test mocking via subclass.
   */
  protected async checkClaudeBinary(): Promise<DependencyStatus> {
    try {
      const output = execSync(`"${this.claudePath}" --version`, {
        encoding: 'utf-8',
        stdio: ['pipe', 'pipe', 'pipe'],
        timeout: 5000,
      });

      const versionMatch = output.match(/(\d+\.\d+\.\d+)/);
      const version = versionMatch?.[1] ?? output.trim();

      return {
        name: 'claude',
        available: true,
        version,
      };
    } catch {
      return {
        name: 'claude',
        available: false,
      };
    }
  }

  /**
   * Resolve claude binary path from config or environment.
   */
  private resolveClaudePath(): string {
    try {
      const config = getConfigService().load();
      if (config.claude_path) {
        return config.claude_path;
      }
    } catch {
      // Config may not be available
    }

    if (process.env.DISPATCH_CLAUDE_PATH) {
      return process.env.DISPATCH_CLAUDE_PATH;
    }

    if (process.platform === 'win32') {
      return (
        process.env.CLAUDE_PATH ||
        `${process.env.USERPROFILE}\\.local\\bin\\claude.exe`
      );
    }

    return process.env.CLAUDE_PATH || 'claude';
  }
}

// ============================================================================
// Singleton
// ============================================================================

let globalAdapter: ClaudeCodeAdapter | null = null;

/**
 * Get the global ClaudeCodeAdapter instance.
 */
export function getClaudeCodeAdapter(): ClaudeCodeAdapter {
  if (!globalAdapter) {
    globalAdapter = new ClaudeCodeAdapter();
  }
  return globalAdapter;
}

/**
 * Reset the global adapter instance.
 * Useful for testing.
 */
export function resetClaudeCodeAdapter(): void {
  globalAdapter = null;
}
