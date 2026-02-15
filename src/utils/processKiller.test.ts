/**
 * Tests for processKiller utility.
 *
 * These tests mock child_process to verify behavior without actually terminating processes.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as childProcess from 'child_process';
import { killProcessesInPath } from './processKiller.js';

// Mock child_process module
vi.mock('child_process', () => ({
  execSync: vi.fn(),
  spawnSync: vi.fn(),
}));

// Mock the logger
vi.mock('../logging/index.js', () => ({
  createLogger: () => ({
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
    child: vi.fn(() => ({
      trace: vi.fn(),
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      fatal: vi.fn(),
    })),
  }),
}));

describe('processKiller', () => {
  const originalPlatform = process.platform;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    // Restore platform
    Object.defineProperty(process, 'platform', { value: originalPlatform });
  });

  describe('killProcessesInPath', () => {
    describe('on Windows', () => {
      beforeEach(() => {
        Object.defineProperty(process, 'platform', { value: 'win32' });
      });

      it('returns success with no processes when enumeration returns empty', () => {
        vi.mocked(childProcess.execSync).mockReturnValue('');

        const result = killProcessesInPath('C:\\path\\to\\worktree');

        expect(result.success).toBe(true);
        expect(result.killed).toBe(0);
        expect(result.processes).toHaveLength(0);
      });

      it('finds and terminates processes returned by PowerShell', () => {
        // PowerShell returns JSON with process info
        vi.mocked(childProcess.execSync).mockReturnValue(
          JSON.stringify([
            { ProcessId: 1234, Name: 'node' },
            { ProcessId: 5678, Name: 'vite' },
          ])
        );

        // taskkill succeeds
        vi.mocked(childProcess.spawnSync).mockReturnValue({
          status: 0,
          stdout: '',
          stderr: '',
          pid: 0,
          output: [],
          signal: null,
        });

        const result = killProcessesInPath('C:\\path\\to\\worktree');

        expect(result.success).toBe(true);
        expect(result.processes).toHaveLength(2);
        expect(result.processes[0].pid).toBe(1234);
        expect(result.processes[0].name).toBe('node');
        expect(result.processes[1].pid).toBe(5678);
        expect(result.processes[1].name).toBe('vite');
        expect(result.killed).toBe(2);

        // Verify taskkill was called with /T /F for process tree
        expect(childProcess.spawnSync).toHaveBeenCalledWith(
          'taskkill',
          ['/T', '/F', '/PID', '1234'],
          expect.objectContaining({ timeout: 5000 })
        );
        expect(childProcess.spawnSync).toHaveBeenCalledWith(
          'taskkill',
          ['/T', '/F', '/PID', '5678'],
          expect.objectContaining({ timeout: 5000 })
        );
      });

      it('handles single process returned as object (not array)', () => {
        vi.mocked(childProcess.execSync).mockReturnValue(
          JSON.stringify({ ProcessId: 1234, Name: 'node' })
        );
        vi.mocked(childProcess.spawnSync).mockReturnValue({
          status: 0,
          stdout: '',
          stderr: '',
          pid: 0,
          output: [],
          signal: null,
        });

        const result = killProcessesInPath('C:\\path\\to\\worktree');

        expect(result.success).toBe(true);
        expect(result.processes).toHaveLength(1);
        expect(result.killed).toBe(1);
      });

      it('continues when taskkill returns non-zero (process already exited)', () => {
        vi.mocked(childProcess.execSync).mockReturnValue(
          JSON.stringify({ ProcessId: 1234, Name: 'node' })
        );
        vi.mocked(childProcess.spawnSync).mockReturnValue({
          status: 128,
          stdout: '',
          stderr: 'No process found',
          pid: 0,
          output: [],
          signal: null,
        });

        const result = killProcessesInPath('C:\\path\\to\\worktree');

        expect(result.success).toBe(true);
        expect(result.processes).toHaveLength(1);
        expect(result.killed).toBe(0); // Didn't actually kill anything
      });

      it('returns success when PowerShell enumeration fails', () => {
        vi.mocked(childProcess.execSync).mockImplementation(() => {
          throw new Error('PowerShell not available');
        });

        const result = killProcessesInPath('C:\\path\\to\\worktree');

        expect(result.success).toBe(true);
        expect(result.killed).toBe(0);
        expect(result.processes).toHaveLength(0);
      });
    });

    describe('on Unix', () => {
      beforeEach(() => {
        Object.defineProperty(process, 'platform', { value: 'linux' });
      });

      it('returns success with no processes when lsof returns empty', () => {
        vi.mocked(childProcess.execSync).mockReturnValue('');

        const result = killProcessesInPath('/path/to/worktree');

        expect(result.success).toBe(true);
        expect(result.killed).toBe(0);
        expect(result.processes).toHaveLength(0);
      });

      it('finds and terminates processes returned by lsof', () => {
        // lsof -t returns PIDs one per line
        vi.mocked(childProcess.execSync)
          .mockReturnValueOnce('1234\n5678\n') // lsof output
          .mockReturnValueOnce('node\n') // ps for first PID
          .mockReturnValueOnce('vite\n'); // ps for second PID

        // Mock process.kill
        const originalKill = process.kill;
        process.kill = vi.fn();

        const result = killProcessesInPath('/path/to/worktree');

        expect(result.success).toBe(true);
        expect(result.processes).toHaveLength(2);
        expect(result.processes[0].pid).toBe(1234);
        expect(result.processes[0].name).toBe('node');
        expect(result.processes[1].pid).toBe(5678);
        expect(result.processes[1].name).toBe('vite');
        expect(result.killed).toBe(2);

        expect(process.kill).toHaveBeenCalledWith(1234, 'SIGKILL');
        expect(process.kill).toHaveBeenCalledWith(5678, 'SIGKILL');

        process.kill = originalKill;
      });

      it('deduplicates PIDs from lsof output', () => {
        // lsof may return the same PID multiple times for different files
        vi.mocked(childProcess.execSync)
          .mockReturnValueOnce('1234\n1234\n5678\n')
          .mockReturnValueOnce('node\n')
          .mockReturnValueOnce('vite\n');

        const originalKill = process.kill;
        process.kill = vi.fn();

        const result = killProcessesInPath('/path/to/worktree');

        expect(result.processes).toHaveLength(2);
        expect(process.kill).toHaveBeenCalledTimes(2);

        process.kill = originalKill;
      });

      it('continues when process.kill throws ESRCH (already exited)', () => {
        vi.mocked(childProcess.execSync)
          .mockReturnValueOnce('1234\n')
          .mockReturnValueOnce('node\n');

        const originalKill = process.kill;
        process.kill = vi.fn().mockImplementation(() => {
          const error = new Error('ESRCH - no such process');
          throw error;
        });

        const result = killProcessesInPath('/path/to/worktree');

        expect(result.success).toBe(true);
        expect(result.processes).toHaveLength(1);

        process.kill = originalKill;
      });

      it('falls back to fuser when lsof fails', () => {
        vi.mocked(childProcess.execSync)
          .mockImplementationOnce(() => {
            throw new Error('lsof not found');
          })
          .mockReturnValueOnce('1234 5678') // fuser output (space-separated)
          .mockReturnValueOnce('node\n')
          .mockReturnValueOnce('vite\n');

        const originalKill = process.kill;
        process.kill = vi.fn();

        const result = killProcessesInPath('/path/to/worktree');

        expect(result.success).toBe(true);
        expect(result.processes).toHaveLength(2);

        process.kill = originalKill;
      });

      it('returns success when both lsof and fuser fail', () => {
        vi.mocked(childProcess.execSync).mockImplementation(() => {
          throw new Error('Command not found');
        });

        const result = killProcessesInPath('/path/to/worktree');

        expect(result.success).toBe(true);
        expect(result.killed).toBe(0);
        expect(result.processes).toHaveLength(0);
      });
    });

    describe('error handling', () => {
      it('returns success with error message when enumeration throws', () => {
        Object.defineProperty(process, 'platform', { value: 'win32' });
        vi.mocked(childProcess.execSync).mockImplementation(() => {
          throw new Error('Unexpected error');
        });

        const result = killProcessesInPath('C:\\path\\to\\worktree');

        expect(result.success).toBe(true);
        expect(result.killed).toBe(0);
        expect(result.processes).toHaveLength(0);
        // Error is logged but doesn't fail the operation
      });
    });
  });
});
