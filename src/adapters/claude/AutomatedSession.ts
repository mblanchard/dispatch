/**
 * Automated (headless) session management for Claude Code adapter.
 *
 * This module handles headless sessions using child_process with --print flag
 * for non-interactive execution.
 */

import { EventEmitter } from 'events';
import { spawn, type ChildProcess } from 'child_process';
import type { WorkContract } from '../../types.js';
import type { SessionHandle, AgentEvent } from '../types.js';
import { ClaudeEventParser } from './EventParser.js';
import { IGNORED_EXIT_CODES, type AutomatedSessionState } from './types.js';

/**
 * Manages automated (headless) sessions for the Claude Code adapter.
 *
 * Handles child_process spawning, output capture, and event parsing.
 */
export class AutomatedSession {
  private readonly claudePath: string;

  constructor(claudePath: string) {
    this.claudePath = claudePath;
  }

  /**
   * Start an automated (headless) session using child_process.
   */
  start(
    sessionId: string,
    worktreePath: string,
    contract: WorkContract
  ): { state: AutomatedSessionState; handle: SessionHandle } {
    const args = this.buildArgs(contract);
    const childProcess = this.spawnHeadless(args, worktreePath);
    const eventParser = new ClaudeEventParser(sessionId);

    // Close stdin immediately - Claude Code reads from stdin for print mode
    // but in automated mode we provide all input via arguments
    childProcess.stdin?.end();

    const emitter = new EventEmitter();
    const state: AutomatedSessionState = {
      sessionId,
      contract,
      process: childProcess,
      worktreePath,
      status: { status: 'running', pid: childProcess.pid },
      emitter,
      stdout: '',
      stderr: '',
      mode: 'automated',
      eventParser,
      events: [],
    };

    // Wire up event parser to emit AgentEvents
    eventParser.on('event', (event: AgentEvent) => {
      state.events.push(event);
      emitter.emit('agentEvent', event);
    });

    // Attach process listeners
    this.attachListeners(state, sessionId);

    const handle = this.createHandle(state);
    return { state, handle };
  }

  /**
   * Stop an automated session gracefully or forcefully.
   */
  async stop(
    state: AutomatedSessionState,
    graceful: boolean,
    sendTermSignal: (pid: number) => void,
    forceKill: (pid: number) => void,
    timeoutMs: number
  ): Promise<void> {
    const pid = state.process.pid;
    if (!pid) {
      return;
    }

    if (graceful) {
      sendTermSignal(pid);
      const exited = await this.waitForExit(state, timeoutMs);

      if (!exited) {
        forceKill(pid);
      }
    } else {
      forceKill(pid);
    }
  }

  /**
   * Build CLI arguments for automated (headless) mode.
   *
   * Automated mode uses --print flag for non-interactive execution
   * and --dangerously-skip-permissions for autonomous operation.
   */
  private buildArgs(contract: WorkContract): string[] {
    const args: string[] = [];
    args.push('--print');
    args.push('--dangerously-skip-permissions');
    args.push(contract.input.prompt);
    return args;
  }

  /**
   * Spawn headless process using child_process.
   * Protected to allow test mocking via subclass.
   */
  protected spawnHeadless(args: string[], cwd: string): ChildProcess {
    return spawn(this.claudePath, args, {
      cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      windowsHide: true,
    });
  }

  /**
   * Attach event listeners to the child process.
   */
  private attachListeners(
    state: AutomatedSessionState,
    sessionId: string,
    onCleanup?: () => void
  ): void {
    const { process: proc, emitter, eventParser } = state;

    // Stdout
    proc.stdout?.on('data', (data: Buffer) => {
      const text = data.toString();
      state.stdout += text;
      emitter.emit('data', text);
    });

    // Stderr - feed to JSONL event parser
    proc.stderr?.on('data', (data: Buffer) => {
      const text = data.toString();
      state.stderr += text;
      emitter.emit('stderr', text);
      eventParser.push(text);
    });

    // Exit
    proc.on('exit', (code, signal) => {
      const exitCode = code ?? -1;
      const signalStr = signal ?? undefined;

      eventParser.flush();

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
      if (onCleanup) {
        setTimeout(onCleanup, 100);
      }
    });

    // Error (spawn failure)
    proc.on('error', (error) => {
      state.status = {
        status: 'failed',
        error: `Spawn error: ${error.message}`,
      };
      if (emitter.listenerCount('error') > 0) {
        emitter.emit('error', error);
      }
    });
  }

  /**
   * Create a SessionHandle from automated session state.
   */
  private createHandle(state: AutomatedSessionState): SessionHandle {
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

      onAgentEvent(callback: (event: AgentEvent) => void): void {
        emitter.on('agentEvent', callback);
      },

      getEvents(): AgentEvent[] {
        return [...state.events];
      },
    };
  }

  /**
   * Wait for automated process to exit within timeout.
   */
  private waitForExit(state: AutomatedSessionState, timeoutMs: number): Promise<boolean> {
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
