/**
 * Test fixtures for creating and cleaning up throwaway git repositories.
 *
 * These utilities are designed for end-to-end tests that need isolated,
 * reproducible git environments without risking production repositories.
 */

import { execSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import os from 'os';

// ============================================================================
// Types
// ============================================================================

/**
 * Options for creating a test repository.
 */
export interface TestRepoOptions {
  /** Base directory for temp files (default: os.tmpdir()) */
  baseDir?: string;
  /** Initial files to create (path relative to repo root -> content) */
  files?: Record<string, string>;
  /** Repo name prefix (default: 'dispatch-e2e-') */
  prefix?: string;
  /** Git user email for commits (default: 'test@dispatch.local') */
  userEmail?: string;
  /** Git user name for commits (default: 'Dispatch Test') */
  userName?: string;
  /** Initial branch name (default: 'main') */
  initialBranch?: string;
}

/**
 * A test repository with its path and cleanup function.
 */
export interface TestRepo {
  /** Absolute path to the repository */
  path: string;
  /** Cleanup function - removes repo and any associated worktrees */
  cleanup: () => Promise<void>;
}

// ============================================================================
// Test Repository Creation
// ============================================================================

/**
 * Create a throwaway git repository for testing.
 *
 * The repository is created in a unique temp directory with:
 * - git initialized
 * - user.email and user.name configured (prevents git errors)
 * - Initial commit with provided files (or default README.md)
 *
 * @param options Configuration options
 * @returns TestRepo with path and cleanup function
 *
 * @example
 * ```typescript
 * const repo = await createTestRepo({
 *   files: {
 *     'src/index.ts': 'console.log("hello");',
 *     'package.json': JSON.stringify({ name: 'test' }),
 *   }
 * });
 *
 * // Use the repo...
 * console.log('Repo at:', repo.path);
 *
 * // Clean up when done
 * await repo.cleanup();
 * ```
 */
export async function createTestRepo(options?: TestRepoOptions): Promise<TestRepo> {
  const baseDir = options?.baseDir ?? os.tmpdir();
  const prefix = options?.prefix ?? 'dispatch-e2e-';
  const userEmail = options?.userEmail ?? 'test@dispatch.local';
  const userName = options?.userName ?? 'Dispatch Test';
  const initialBranch = options?.initialBranch ?? 'main';

  // Create unique temp directory
  const repoPath = fs.mkdtempSync(path.join(baseDir, prefix));

  try {
    // Initialize git repo with specified initial branch
    execSync(`git init --initial-branch=${initialBranch}`, {
      cwd: repoPath,
      stdio: 'pipe',
      timeout: 30000,
    });

    // Configure git user (prevents errors on commit)
    execSync(`git config user.email "${userEmail}"`, {
      cwd: repoPath,
      stdio: 'pipe',
      timeout: 10000,
    });
    execSync(`git config user.name "${userName}"`, {
      cwd: repoPath,
      stdio: 'pipe',
      timeout: 10000,
    });

    // Create initial files
    const files = options?.files ?? { 'README.md': '# Test Repository\n' };
    for (const [filename, content] of Object.entries(files)) {
      const filePath = path.join(repoPath, filename);
      // Ensure parent directories exist
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, content);
    }

    // Initial commit
    execSync('git add -A', { cwd: repoPath, stdio: 'pipe', timeout: 10000 });
    execSync('git commit -m "Initial commit"', {
      cwd: repoPath,
      stdio: 'pipe',
      timeout: 10000,
    });

    return {
      path: repoPath,
      cleanup: () => cleanupTestRepo(repoPath),
    };
  } catch (error) {
    // If setup fails, clean up partially created repo
    await cleanupTestRepo(repoPath);
    throw error;
  }
}

// ============================================================================
// Test Repository Cleanup
// ============================================================================

/**
 * Clean up a test repository and any associated worktrees.
 *
 * This function is robust and handles:
 * - Missing directories (no-op)
 * - Permission errors (logs warning, doesn't throw)
 * - Windows file locking issues (retries with delay)
 * - Worktrees in sibling directories
 *
 * @param repoPath Absolute path to the repository to clean up
 */
export async function cleanupTestRepo(repoPath: string): Promise<void> {
  // Try to find and remove any worktrees first
  // Worktrees might be in a sibling directory with "-worktrees" suffix
  const worktreesDir = path.join(
    path.dirname(repoPath),
    path.basename(repoPath) + '-worktrees'
  );

  await safeRemoveDir(worktreesDir);
  await safeRemoveDir(repoPath);
}

/**
 * Safely remove a directory with retries for Windows file locking.
 *
 * @param dirPath Directory to remove
 * @param maxRetries Maximum retry attempts
 * @param retryDelayMs Delay between retries in milliseconds
 */
async function safeRemoveDir(
  dirPath: string,
  maxRetries = 3,
  retryDelayMs = 100
): Promise<void> {
  if (!fs.existsSync(dirPath)) {
    return;
  }

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      fs.rmSync(dirPath, { recursive: true, force: true });
      return;
    } catch (error) {
      const isLastAttempt = attempt === maxRetries;
      const isWindowsLockError =
        error instanceof Error &&
        (error.message.includes('EBUSY') ||
          error.message.includes('EPERM') ||
          error.message.includes('ENOTEMPTY'));

      if (isLastAttempt || !isWindowsLockError) {
        // Log warning but don't throw - cleanup should be best-effort
        console.warn(`Failed to cleanup directory ${dirPath}:`, error);
        return;
      }

      // Wait before retry
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
    }
  }
}

// ============================================================================
// Test Utilities
// ============================================================================

/**
 * Generate a simple prompt for agent tests.
 *
 * This creates a deterministic, easy-to-verify prompt that asks
 * the agent to write a specific file with specific content.
 *
 * @param filename File to create (relative to workspace)
 * @param content Content to write
 * @returns Prompt string
 *
 * @example
 * ```typescript
 * const prompt = simpleWritePrompt('hello.txt', 'Hello, World!');
 * // Returns: "Create a file called hello.txt with the following content:\nHello, World!"
 * ```
 */
export function simpleWritePrompt(filename: string, content: string): string {
  return `Create a file called ${filename} with the following content:\n${content}`;
}

/**
 * Wait for a file to exist with timeout.
 *
 * Useful for integration tests that need to wait for agents
 * to create files asynchronously.
 *
 * @param filePath Absolute path to the file
 * @param timeoutMs Maximum time to wait in milliseconds (default: 30000)
 * @param pollIntervalMs How often to check in milliseconds (default: 500)
 * @returns true if file exists before timeout, false otherwise
 *
 * @example
 * ```typescript
 * const exists = await waitForFile('/path/to/output.txt', 10000);
 * if (!exists) {
 *   throw new Error('Agent did not create expected file');
 * }
 * ```
 */
export async function waitForFile(
  filePath: string,
  timeoutMs = 30000,
  pollIntervalMs = 500
): Promise<boolean> {
  const start = Date.now();

  while (Date.now() - start < timeoutMs) {
    if (fs.existsSync(filePath)) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
  }

  return false;
}

/**
 * Wait for a file to contain specific content.
 *
 * @param filePath Absolute path to the file
 * @param expectedContent Content to look for (substring match)
 * @param timeoutMs Maximum time to wait in milliseconds (default: 30000)
 * @param pollIntervalMs How often to check in milliseconds (default: 500)
 * @returns true if file contains content before timeout, false otherwise
 */
export async function waitForFileContent(
  filePath: string,
  expectedContent: string,
  timeoutMs = 30000,
  pollIntervalMs = 500
): Promise<boolean> {
  const start = Date.now();

  while (Date.now() - start < timeoutMs) {
    if (fs.existsSync(filePath)) {
      try {
        const content = fs.readFileSync(filePath, 'utf-8');
        if (content.includes(expectedContent)) {
          return true;
        }
      } catch {
        // File might be locked or in process of being written
      }
    }
    await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
  }

  return false;
}

/**
 * Execute a git command in a repository with timeout.
 *
 * @param repoPath Path to the repository
 * @param command Git command (without 'git' prefix)
 * @param timeoutMs Command timeout (default: 10000)
 * @returns Command output as string
 *
 * @example
 * ```typescript
 * const log = gitCommand(repo.path, 'log --oneline');
 * console.log('Recent commits:', log);
 * ```
 */
export function gitCommand(
  repoPath: string,
  command: string,
  timeoutMs = 10000
): string {
  return execSync(`git ${command}`, {
    cwd: repoPath,
    encoding: 'utf-8',
    stdio: 'pipe',
    timeout: timeoutMs,
  }).trim();
}

/**
 * Check if a branch exists in a repository.
 *
 * @param repoPath Path to the repository
 * @param branch Branch name to check
 * @returns true if branch exists
 */
export function branchExists(repoPath: string, branch: string): boolean {
  try {
    execSync(`git rev-parse --verify ${branch}`, {
      cwd: repoPath,
      stdio: 'pipe',
      timeout: 5000,
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Get the current branch name in a repository.
 *
 * @param repoPath Path to the repository
 * @returns Current branch name
 */
export function getCurrentBranch(repoPath: string): string {
  return gitCommand(repoPath, 'rev-parse --abbrev-ref HEAD');
}

/**
 * Get list of files changed since initial commit.
 *
 * @param repoPath Path to the repository
 * @returns Array of changed file paths
 */
export function getChangedFiles(repoPath: string): string[] {
  try {
    // Get diff stat against HEAD
    const output = gitCommand(repoPath, 'diff HEAD --name-only');
    if (!output) return [];
    return output.split('\n').filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * Get the number of commits in the repository.
 *
 * @param repoPath Path to the repository
 * @returns Number of commits
 */
export function getCommitCount(repoPath: string): number {
  try {
    const output = gitCommand(repoPath, 'rev-list --count HEAD');
    return parseInt(output, 10);
  } catch {
    return 0;
  }
}

// ============================================================================
// CLI Tool Detection
// ============================================================================

/**
 * Check if a CLI tool is available on the system.
 *
 * @param command Command to check (e.g., 'claude', 'codex', 'git')
 * @returns true if command is available
 */
export function isCliAvailable(command: string): boolean {
  try {
    // Use 'where' on Windows, 'which' on Unix
    const checkCommand = process.platform === 'win32' ? 'where' : 'which';
    execSync(`${checkCommand} ${command}`, { stdio: 'pipe', timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

/**
 * Skip test helper for when CLI tools are not available.
 *
 * Use with vitest's skipIf:
 * ```typescript
 * describe.skipIf(shouldSkipAgentTests())('Real Agent Tests', () => {
 *   // tests...
 * });
 * ```
 *
 * @returns true if agent tests should be skipped
 */
export function shouldSkipAgentTests(): boolean {
  return !isCliAvailable('claude') && !isCliAvailable('codex');
}

/**
 * Get reason why agent tests are being skipped.
 *
 * @returns Human-readable reason string
 */
export function getSkipReason(): string {
  const missing: string[] = [];
  if (!isCliAvailable('claude')) missing.push('claude');
  if (!isCliAvailable('codex')) missing.push('codex');

  if (missing.length === 0) {
    return '';
  }

  return `CLI tools not installed: ${missing.join(', ')}`;
}
