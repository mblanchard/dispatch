/**
 * Platform-specific process termination utility.
 *
 * Before worktree cleanup, child processes spawned by agents (vite, tsc --watch,
 * test runners) may hold file locks. This utility terminates processes with
 * working directories inside a given path.
 *
 * Windows: Uses wmic to enumerate processes by working directory, taskkill /T /F to terminate
 * Unix: Uses lsof +D to find processes with open files, kill -9 to terminate
 */

import { execSync, spawnSync } from 'child_process';
import { createLogger } from '../logging/index.js';

const log = createLogger('ProcessKiller');

/**
 * Information about a process found in the target directory.
 */
export interface ProcessInfo {
  /** Process ID */
  pid: number;
  /** Process name/command (if available) */
  name?: string;
}

/**
 * Result of a process termination operation.
 */
export interface KillResult {
  /** Whether the operation completed (even if no processes found) */
  success: boolean;
  /** Number of processes terminated */
  killed: number;
  /** Processes that were found and targeted */
  processes: ProcessInfo[];
  /** Error message if enumeration or kill failed */
  error?: string;
}

/**
 * Kill all processes with working directories or open files inside the given path.
 *
 * This is a best-effort operation:
 * - If enumeration fails, returns success with error logged
 * - If individual process kills fail, continues with remaining processes
 * - Always returns success unless a critical error occurs
 *
 * @param targetPath - Path to search for processes (worktree directory)
 * @returns KillResult with details of terminated processes
 */
export function killProcessesInPath(targetPath: string): KillResult {
  const isWindows = process.platform === 'win32';

  try {
    if (isWindows) {
      return killProcessesWindows(targetPath);
    } else {
      return killProcessesUnix(targetPath);
    }
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    log.warn({ targetPath, error }, 'Process enumeration failed - continuing with cleanup');
    return { success: true, killed: 0, processes: [], error };
  }
}

/**
 * Windows implementation using wmic and taskkill.
 *
 * Uses PowerShell to enumerate processes by working directory because:
 * 1. wmic is deprecated and may not be available on newer Windows
 * 2. PowerShell's Get-CimInstance provides working directory info
 * 3. taskkill /T kills the entire process tree (important for Node processes)
 */
function killProcessesWindows(targetPath: string): KillResult {
  const processes: ProcessInfo[] = [];
  let killed = 0;

  // Normalize path for comparison (Windows paths use backslashes)
  const normalizedTarget = targetPath.replace(/\//g, '\\').toLowerCase();

  try {
    // Use PowerShell to get processes with working directories
    // Get-CimInstance provides more reliable process info than wmic
    const psCommand = `
      Get-CimInstance Win32_Process | Where-Object {
        $_.ExecutablePath -like '*${escapeForPowerShell(normalizedTarget)}*' -or
        (Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue).Path -like '*${escapeForPowerShell(normalizedTarget)}*'
      } | Select-Object ProcessId, Name | ConvertTo-Json -Compress
    `.trim().replace(/\n\s*/g, ' ');

    // Alternative approach: Look for Node.js processes and check their cwd
    // This is more reliable for finding dev servers, watchers, etc.
    // Note: PowerShell statements in try block need semicolons when formatted as single line
    const nodeProcessCommand = `
      Get-Process -Name node,npm,npx,vite,tsc,esbuild -ErrorAction SilentlyContinue |
      ForEach-Object {
        try {
          $proc = $_;
          $wmiProc = Get-CimInstance Win32_Process -Filter "ProcessId=$($proc.Id)" -ErrorAction SilentlyContinue;
          if ($wmiProc -and $wmiProc.CommandLine -like '*${escapeForPowerShell(normalizedTarget)}*') {
            [PSCustomObject]@{ ProcessId = $proc.Id; Name = $proc.Name }
          }
        } catch {}
      } | ConvertTo-Json -Compress
    `.trim().replace(/\n\s*/g, ' ');

    let output = '';
    try {
      output = execSync(`powershell -NoProfile -Command "${nodeProcessCommand}"`, {
        encoding: 'utf8',
        timeout: 5000,
        windowsHide: true,
      });
    } catch {
      // Fallback: try simpler approach looking at all processes
      try {
        output = execSync(`powershell -NoProfile -Command "${psCommand}"`, {
          encoding: 'utf8',
          timeout: 5000,
          windowsHide: true,
        });
      } catch {
        // If PowerShell fails, continue without enumeration
        log.debug({ targetPath }, 'PowerShell process enumeration failed');
      }
    }

    if (output && output.trim()) {
      const parsed = JSON.parse(output);
      const procList = Array.isArray(parsed) ? parsed : [parsed];

      for (const proc of procList) {
        if (proc?.ProcessId) {
          processes.push({ pid: proc.ProcessId, name: proc.Name || undefined });
        }
      }
    }
  } catch (err) {
    // Enumeration failed - log and continue
    const error = err instanceof Error ? err.message : String(err);
    log.debug({ targetPath, error }, 'Process enumeration failed');
  }

  // Kill each process with its tree
  for (const proc of processes) {
    try {
      // taskkill /T kills the entire process tree
      // taskkill /F forces termination
      const result = spawnSync('taskkill', ['/T', '/F', '/PID', String(proc.pid)], {
        encoding: 'utf8',
        timeout: 5000,
        windowsHide: true,
      });

      if (result.status === 0) {
        killed++;
        log.info({ pid: proc.pid, name: proc.name }, 'Terminated process');
      } else {
        // Process may have already exited - not an error
        log.debug({ pid: proc.pid, name: proc.name, stderr: result.stderr }, 'Process termination returned non-zero');
      }
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      log.debug({ pid: proc.pid, name: proc.name, error }, 'Failed to terminate process');
    }
  }

  if (processes.length > 0) {
    log.info(
      { targetPath, found: processes.length, killed, pids: processes.map((p) => p.pid) },
      'Process termination complete'
    );
  }

  return { success: true, killed, processes };
}

/**
 * Unix implementation using lsof and kill.
 *
 * lsof +D lists all processes with open files under a directory.
 * kill -9 (SIGKILL) ensures processes are terminated even if they ignore SIGTERM.
 */
function killProcessesUnix(targetPath: string): KillResult {
  const processes: ProcessInfo[] = [];
  let killed = 0;

  try {
    // lsof +D recursively lists all processes with open files under the path
    // -t outputs only PIDs (terse mode)
    // Note: lsof may not be available on all systems, fuser is an alternative
    let pids: number[] = [];

    try {
      const output = execSync(`lsof +D "${targetPath}" -t 2>/dev/null || true`, {
        encoding: 'utf8',
        timeout: 10000,
      });

      if (output.trim()) {
        pids = output
          .trim()
          .split('\n')
          .map((pid) => parseInt(pid, 10))
          .filter((pid) => !isNaN(pid) && pid > 0);

        // Deduplicate PIDs
        pids = [...new Set(pids)];
      }
    } catch {
      // lsof not available, try fuser
      try {
        const output = execSync(`fuser "${targetPath}" 2>/dev/null || true`, {
          encoding: 'utf8',
          timeout: 10000,
        });

        if (output.trim()) {
          pids = output
            .trim()
            .split(/\s+/)
            .map((pid) => parseInt(pid, 10))
            .filter((pid) => !isNaN(pid) && pid > 0);

          pids = [...new Set(pids)];
        }
      } catch {
        log.debug({ targetPath }, 'Neither lsof nor fuser available');
      }
    }

    // Get process names for logging
    for (const pid of pids) {
      let name: string | undefined;
      try {
        // ps -p <pid> -o comm= gives just the command name
        name = execSync(`ps -p ${pid} -o comm= 2>/dev/null || true`, {
          encoding: 'utf8',
          timeout: 1000,
        }).trim() || undefined;
      } catch {
        // Ignore errors getting process name
      }
      processes.push({ pid, name });
    }
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    log.debug({ targetPath, error }, 'Process enumeration failed');
  }

  // Kill each process
  for (const proc of processes) {
    try {
      // Send SIGKILL to ensure termination
      process.kill(proc.pid, 'SIGKILL');
      killed++;
      log.info({ pid: proc.pid, name: proc.name }, 'Terminated process');
    } catch (err) {
      // Process may have already exited (ESRCH) - not an error
      const error = err instanceof Error ? err.message : String(err);
      if (!error.includes('ESRCH')) {
        log.debug({ pid: proc.pid, name: proc.name, error }, 'Failed to terminate process');
      }
    }
  }

  if (processes.length > 0) {
    log.info(
      { targetPath, found: processes.length, killed, pids: processes.map((p) => p.pid) },
      'Process termination complete'
    );
  }

  return { success: true, killed, processes };
}

/**
 * Escape a string for use in a PowerShell command.
 */
function escapeForPowerShell(str: string): string {
  // Escape single quotes by doubling them, and backticks
  return str.replace(/'/g, "''").replace(/`/g, '``');
}
