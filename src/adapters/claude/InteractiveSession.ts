/**
 * Interactive (PTY) session management for Claude Code adapter.
 *
 * This module handles PTY-based sessions with full terminal emulation,
 * bidirectional I/O, ANSI escape sequence support, and terminal resize.
 */

import { EventEmitter } from 'events';
import * as pty from 'node-pty';
import type { WorkContract } from '../../types.js';
import type { SessionHandle, AgentEvent } from '../types.js';
import { ClaudeEventParser } from './EventParser.js';
import {
  IGNORED_EXIT_CODES,
  MAX_HISTORY_SIZE,
  DEFAULT_COLS,
  DEFAULT_ROWS,
  type InteractiveSessionState,
} from './types.js';

/**
 * Manages interactive (PTY) sessions for the Claude Code adapter.
 *
 * Handles PTY spawning, output buffering, event parsing, and terminal I/O.
 */
export class InteractiveSession {
  private readonly claudePath: string;

  constructor(claudePath: string) {
    this.claudePath = claudePath;
  }

  /**
   * Start an interactive session using node-pty.
   *
   * PTY sessions provide full terminal emulation with bidirectional I/O,
   * ANSI escape sequence support, and terminal resize capabilities.
   */
  start(
    sessionId: string,
    worktreePath: string,
    contract: WorkContract
  ): { state: InteractiveSessionState; handle: SessionHandle } {
    const args = this.buildArgs(contract);
    const ptyProcess = this.spawnPty(args, worktreePath, sessionId);
    const eventParser = new ClaudeEventParser(sessionId);

    const emitter = new EventEmitter();
    const state: InteractiveSessionState = {
      sessionId,
      contract,
      ptyProcess,
      worktreePath,
      status: { status: 'running', pid: ptyProcess.pid },
      emitter,
      outputHistory: '',
      mode: 'interactive',
      eventParser,
      events: [],
    };

    // Wire up event parser to emit AgentEvents
    eventParser.on('event', (event: AgentEvent) => {
      state.events.push(event);
      emitter.emit('agentEvent', event);
    });

    // Attach PTY listeners
    this.attachListeners(state, sessionId);

    const handle = this.createHandle(state);
    return { state, handle };
  }

  /**
   * Stop an interactive session gracefully or forcefully.
   */
  async stop(
    state: InteractiveSessionState,
    graceful: boolean,
    sendTermSignal: (pid: number) => void,
    forceKill: (pid: number) => void,
    timeoutMs: number
  ): Promise<void> {
    const pid = state.ptyProcess.pid;
    if (!pid) {
      return;
    }

    if (graceful) {
      // Try to kill the PTY process gracefully
      try {
        state.ptyProcess.kill();
      } catch {
        // May fail if already exited
      }

      // Also send SIGTERM
      sendTermSignal(pid);

      // Wait for process to exit
      const exited = await this.waitForExit(state, timeoutMs);

      if (!exited) {
        forceKill(pid);
      }
    } else {
      forceKill(pid);
    }
  }

  /**
   * Build CLI arguments for interactive (PTY) mode.
   *
   * Interactive mode does NOT use --print or --dangerously-skip-permissions
   * because the user will interact directly with the terminal.
   */
  private buildArgs(contract: WorkContract): string[] {
    const args: string[] = [];
    args.push(contract.input.prompt);
    return args;
  }

  /**
   * Spawn a PTY process for interactive mode.
   *
   * Uses node-pty to create a full terminal emulation with:
   * - Bidirectional I/O
   * - ANSI escape sequence support
   * - Terminal resize capabilities
   * - Windows ConPTY support
   *
   * Protected to allow test mocking via subclass.
   */
  protected spawnPty(args: string[], cwd: string, sessionId: string): pty.IPty {
    return pty.spawn(this.claudePath, args, {
      name: 'xterm-256color',
      cols: DEFAULT_COLS,
      rows: DEFAULT_ROWS,
      cwd,
      env: {
        ...(process.env as { [key: string]: string }),
        TERM: 'xterm-256color',
        FORCE_COLOR: '1',
        DISPATCH_SESSION_ID: sessionId,
      },
      useConpty: process.platform === 'win32',
    });
  }

  /**
   * Attach event listeners to a PTY process.
   */
  private attachListeners(
    state: InteractiveSessionState,
    sessionId: string,
    onCleanup?: () => void
  ): void {
    const { ptyProcess, emitter, eventParser } = state;

    // PTY data event (combined stdout/stderr)
    ptyProcess.onData((data) => {
      // Update history with sliding window
      state.outputHistory += data;
      if (state.outputHistory.length > MAX_HISTORY_SIZE) {
        state.outputHistory = state.outputHistory.slice(-MAX_HISTORY_SIZE);
      }

      emitter.emit('data', data);
      eventParser.push(data);
    });

    // PTY exit event
    ptyProcess.onExit(({ exitCode, signal }) => {
      const code = exitCode ?? -1;
      const signalNum = signal ?? undefined;

      eventParser.flush();

      if (code === 0) {
        state.status = { status: 'completed', pid: ptyProcess.pid, exitCode: code };
      } else if (IGNORED_EXIT_CODES.includes(code as (typeof IGNORED_EXIT_CODES)[number])) {
        state.status = { status: 'cancelled', pid: ptyProcess.pid, exitCode: code };
      } else {
        state.status = {
          status: 'failed',
          pid: ptyProcess.pid,
          exitCode: code,
          error: `Process exited with code ${code}`,
        };
      }

      emitter.emit('exit', code, signalNum);

      // Clean up session after a short delay to allow final reads
      if (onCleanup) {
        setTimeout(onCleanup, 100);
      }
    });
  }

  /**
   * Create a SessionHandle from PTY session state.
   *
   * PTY handles include additional methods for write, resize, and history access.
   */
  private createHandle(state: InteractiveSessionState): SessionHandle {
    const { sessionId, ptyProcess, worktreePath, emitter } = state;

    return {
      sessionId,
      pid: ptyProcess.pid,
      worktreePath,

      onExit(callback: (exitCode: number, signal?: string) => void): void {
        emitter.on('exit', callback);
      },

      onData(callback: (data: string) => void): void {
        emitter.on('data', callback);
      },

      // PTY combines stdout/stderr, so onStderr just mirrors onData
      onStderr(callback: (data: string) => void): void {
        emitter.on('data', callback);
      },

      onAgentEvent(callback: (event: AgentEvent) => void): void {
        emitter.on('agentEvent', callback);
      },

      getEvents(): AgentEvent[] {
        return [...state.events];
      },

      // PTY-specific: write input to terminal
      write(data: string): void {
        ptyProcess.write(data);
      },

      // PTY-specific: resize terminal
      resize(cols: number, rows: number): void {
        ptyProcess.resize(cols, rows);
      },

      // PTY-specific: get output history
      getHistory(): string {
        return state.outputHistory;
      },
    };
  }

  /**
   * Wait for PTY process to exit within timeout.
   */
  private waitForExit(state: InteractiveSessionState, timeoutMs: number): Promise<boolean> {
    return new Promise((resolve) => {
      if (state.status.status !== 'running') {
        resolve(true);
        return;
      }

      const timeout = setTimeout(() => {
        resolve(false);
      }, timeoutMs);

      state.emitter.once('exit', () => {
        clearTimeout(timeout);
        resolve(true);
      });
    });
  }
}
