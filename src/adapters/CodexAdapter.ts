/**
 * Codex CLI adapter for the AgentAdapter interface.
 *
 * Supports automated (headless) mode for Codex CLI execution.
 * Codex CLI is OpenAI's coding assistant that runs in the terminal.
 *
 * Note: Codex CLI must be installed separately. If not installed,
 * the adapter will report unhealthy and gracefully degrade.
 *
 * ============================================================================
 * CODEX CLI COMMAND SIGNATURE (verified against codex-cli v0.101.0)
 * ============================================================================
 *
 * For non-interactive (automated) execution, Codex uses the `exec` subcommand:
 *
 *   codex exec [OPTIONS] [PROMPT]
 *
 * Key options for automated mode:
 *   --full-auto              Enable low-friction sandboxed automatic execution
 *                            (-a on-request, --sandbox workspace-write)
 *   -m, --model <MODEL>      Model the agent should use
 *   -C, --cd <DIR>           Working directory for the agent
 *   -s, --sandbox <MODE>     Sandbox policy: read-only|workspace-write|danger-full-access
 *   --json                   Print events to stdout as JSONL
 *   --ephemeral              Run without persisting session files to disk
 *   -o, --output-last-message <FILE>  Write last agent message to file
 *   --skip-git-repo-check    Allow running outside a Git repository
 *
 * The prompt is a positional argument (or can be read from stdin if omitted or "-").
 *
 * Interactive mode (default command without subcommand):
 *   codex [OPTIONS] [PROMPT]
 *
 * Implementation uses: ['exec', '--full-auto', '--json', prompt]
 * ============================================================================
 */

import { spawn, execSync, type ChildProcess } from 'child_process';
import { EventEmitter } from 'events';
import type { WorkContract } from '../types.js';
import type {
  AgentAdapter,
  AdapterCapability,
  SessionHandle,
  SessionStatus,
  HealthResult,
  DependencyStatus,
} from './types.js';
import { getConfigService } from '../services/ConfigService.js';

/** Exit codes that indicate intentional termination rather than failure. */
export const IGNORED_EXIT_CODES = [130, 143, -1073741510] as const;
const GRACEFUL_STOP_TIMEOUT_MS = 5000;

interface SessionState {
  sessionId: string;
  contract: WorkContract;
  process: ChildProcess;
  worktreePath: string;
  status: SessionStatus;
  emitter: EventEmitter;
  stdout: string;
  stderr: string;
}

/** Adapter for Codex CLI. Supports automated (headless) mode only. */
export class CodexAdapter implements AgentAdapter {
  readonly type = 'codex';
  readonly capabilities = new Set<AdapterCapability>(['automated']);
  readonly dependencies = ['codex'];

  /** Path to codex binary */
  private codexPath: string;

  /** Active sessions by ID */
  private sessions = new Map<string, SessionState>();

  constructor(codexPath?: string) {
    // Resolve codex path from config or environment
    this.codexPath = codexPath ?? this.resolveCodexPath();
  }

  /**
   * Start a session for the given work contract. Codex only supports automated mode.
   *
   * @param sessionId - The Dispatch-generated session UUID (used as internal key)
   * @param contract - The work contract defining what to execute
   */
  async start(sessionId: string, contract: WorkContract): Promise<SessionHandle> {
    const worktreePath = contract.workspace ?? contract.repo;

    if (contract.mode === 'interactive') {
      throw new Error("Codex adapter does not support 'interactive' mode");
    }

    return this.startAutomated(sessionId, worktreePath, contract);
  }

  /**
   * Start an automated (headless) session using child_process.
   */
  private async startAutomated(
    sessionId: string,
    worktreePath: string,
    contract: WorkContract
  ): Promise<SessionHandle> {
    // Build CLI arguments for automated mode
    const args = this.buildArgs(contract);

    // Spawn headless process
    const childProcess = this.spawnHeadless(args, worktreePath);

    // Provide prompt via stdin to avoid shell argument parsing issues on Windows.
    // Codex treats "-" as "read prompt from stdin".
    childProcess.stdin?.write(contract.input.prompt);
    childProcess.stdin?.end();

    // Create session state
    const emitter = new EventEmitter();
    const state: SessionState = {
      sessionId,
      contract,
      process: childProcess,
      worktreePath,
      status: { status: 'running', pid: childProcess.pid },
      emitter,
      stdout: '',
      stderr: '',
    };

    this.sessions.set(sessionId, state);

    // Wire up process events
    this.attachProcessListeners(state);

    return this.createHandle(state);
  }

  /**
   * Stop a running session.
   */
  async stop(sessionId: string, graceful = true): Promise<void> {
    const state = this.sessions.get(sessionId);
    if (!state) {
      return; // Session not found or already stopped
    }

    const pid = state.process.pid;
    if (!pid) {
      return; // No PID means process never started
    }

    if (graceful) {
      await this.gracefulStop(state, pid);
    } else {
      this.forceKill(pid);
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
   * Check if codex binary is available.
   */
  async checkHealth(): Promise<HealthResult> {
    const deps: DependencyStatus[] = [];

    // Check codex binary
    const codexStatus = await this.checkCodexBinary();
    deps.push(codexStatus);

    const healthy = deps.every((d) => d.available);

    return {
      healthy,
      message: healthy ? 'Codex adapter is ready' : 'Codex CLI not found',
      dependencies: deps,
    };
  }

  /** Spawn headless process. Protected for test mocking. */
  protected spawnHeadless(args: string[], cwd: string): ChildProcess {
    // On Windows, .cmd files require shell: true to execute properly.
    // Without shell, spawn will fail with ENOENT for 'codex' or
    // EINVAL when trying to spawn a .cmd file directly.
    const useShell = process.platform === 'win32';

    return spawn(this.codexPath, args, {
      cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: useShell,
      windowsHide: true,
    });
  }

  /**
   * Build CLI arguments for automated mode.
   *
   * Uses the 'exec' subcommand for headless/non-interactive execution.
   * Without 'exec', Codex runs in interactive TUI mode which will hang.
   *
   * CLI signature (verified against codex-cli v0.101.0):
   *   codex exec [OPTIONS] [PROMPT]
   *
   * Arguments used:
   *   exec            - Subcommand for non-interactive execution (required)
   *   --full-auto     - Enable low-friction sandboxed automatic execution
   *   --json          - Output events as JSONL for machine parsing
   *   -               - Read prompt from stdin (avoids Windows shell arg splitting)
   */
  buildArgs(contract: WorkContract): string[] {
    void contract;
    return ['exec', '--full-auto', '--json', '-'];
  }

  /** Attach event listeners to the child process. */
  private attachProcessListeners(state: SessionState): void {
    const { process: proc, emitter, sessionId } = state;

    // Stdout
    proc.stdout?.on('data', (data: Buffer) => {
      const text = data.toString();
      state.stdout += text;
      emitter.emit('data', text);
    });

    // Stderr
    proc.stderr?.on('data', (data: Buffer) => {
      const text = data.toString();
      state.stderr += text;
      emitter.emit('stderr', text);
    });

    // Exit
    proc.on('exit', (code, signal) => {
      const exitCode = code ?? -1;
      const signalStr = signal ?? undefined;

      // Determine final status
      if (exitCode === 0) {
        state.status = { status: 'completed', pid: proc.pid, exitCode };
      } else if (IGNORED_EXIT_CODES.includes(exitCode as (typeof IGNORED_EXIT_CODES)[number])) {
        state.status = { status: 'cancelled', pid: proc.pid, exitCode };
      } else {
        state.status = {
          status: 'failed',
          pid: proc.pid,
          exitCode,
          error: `Process exited with code ${exitCode}`,
        };
      }

      emitter.emit('exit', exitCode, signalStr);

      // Clean up session after a short delay to allow final reads
      setTimeout(() => {
        this.sessions.delete(sessionId);
      }, 100);
    });

    // Error (spawn failure)
    proc.on('error', (error) => {
      state.status = {
        status: 'failed',
        error: `Spawn error: ${error.message}`,
      };
      // Only emit if there are listeners to avoid uncaught error
      if (emitter.listenerCount('error') > 0) {
        emitter.emit('error', error);
      }
    });
  }

  /**
   * Create a SessionHandle from session state.
   */
  private createHandle(state: SessionState): SessionHandle {
    const { sessionId, process: proc, worktreePath, emitter } = state;

    return {
      sessionId,
      pid: proc.pid ?? 0,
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
    };
  }

  private async gracefulStop(state: SessionState, pid: number): Promise<void> {
    this.sendTermSignal(pid);
    const exited = await this.waitForExit(state, GRACEFUL_STOP_TIMEOUT_MS);
    if (!exited) this.forceKill(pid);
  }

  private sendTermSignal(pid: number): void {
    try {
      if (process.platform === 'win32') {
        execSync(`taskkill /PID ${pid}`, { stdio: 'ignore' });
      } else {
        process.kill(pid, 'SIGTERM');
      }
    } catch { /* Already exited */ }
  }

  private forceKill(pid: number): void {
    try {
      if (process.platform === 'win32') {
        execSync(`taskkill /T /F /PID ${pid}`, { stdio: 'ignore' });
      } else {
        process.kill(pid, 'SIGKILL');
      }
    } catch { /* Already exited */ }
  }

  private waitForExit(state: SessionState, timeoutMs: number): Promise<boolean> {
    return new Promise((resolve) => {
      if (state.status.status !== 'running') { resolve(true); return; }
      const timeout = setTimeout(() => resolve(false), timeoutMs);
      state.emitter.once('exit', () => { clearTimeout(timeout); resolve(true); });
    });
  }

  /** Check if codex binary exists and get version. Protected for test mocking. */
  protected async checkCodexBinary(): Promise<DependencyStatus> {
    try {
      const output = execSync(`"${this.codexPath}" --version`, {
        encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'], timeout: 5000,
      });
      const version = output.match(/(\d+\.\d+\.\d+)/)?.[1] ?? output.trim();
      return { name: 'codex', available: true, version };
    } catch {
      return { name: 'codex', available: false };
    }
  }

  /** Resolve codex binary path from config or environment. */
  private resolveCodexPath(): string {
    try {
      const config = getConfigService().load();
      if (config.codex_path) return config.codex_path;
    } catch { /* Config may not be available */ }

    if (process.env.DISPATCH_CODEX_PATH) return process.env.DISPATCH_CODEX_PATH;
    if (process.env.CODEX_PATH) return process.env.CODEX_PATH;
    return 'codex';
  }
}

let globalAdapter: CodexAdapter | null = null;
export function getCodexAdapter(): CodexAdapter {
  if (!globalAdapter) globalAdapter = new CodexAdapter();
  return globalAdapter;
}
export function resetCodexAdapter(): void { globalAdapter = null; }
