/**
 * Worktree management operations.
 *
 * Handles creating, removing, and listing git worktrees for isolated session execution.
 */

import { execSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import type { WorktreeOptions, WorktreeResult, OperationResult } from './types.js';
import { retryWithBackoffSync } from '../../utils/retry.js';
import { createLogger } from '../../logging/index.js';

const log = createLogger('WorktreeManager');

/**
 * Manages git worktrees for session isolation.
 *
 * Key responsibilities:
 * - Create isolated worktrees for session execution
 * - Clean up worktrees after completion
 * - List and query existing worktrees
 */
export class WorktreeManager {
  constructor(private dataDir: string) {}

  /**
   * Validate that a repository path points to a usable git work tree.
   */
  validateRepository(repo: string): OperationResult {
    if (!this.isGitRepo(repo)) {
      return { success: false, error: `Not a git repository: ${repo}` };
    }

    return { success: true };
  }

  /**
   * Create an isolated git worktree for a session.
   *
   * Workflow:
   * 1. Determine base branch (project branch if projectId, else main/master)
   * 2. Create session branch from base
   * 3. Create worktree at data_dir/worktrees/{sessionId}
   *
   * @param repo - Path to the source git repository
   * @param sessionId - UUID of the session
   * @param options - Optional settings for branch handling
   */
  createWorktree(repo: string, sessionId: string, options?: WorktreeOptions): WorktreeResult {
    // Validate repo exists and is a git repo
    const repoValidation = this.validateRepository(repo);
    if (!repoValidation.success) {
      return { success: false, error: repoValidation.error };
    }

    const sessionBranch = `dispatch/${sessionId}`;
    const worktreePath = path.join(this.dataDir, 'worktrees', sessionId);

    try {
      // Ensure worktrees directory exists
      const worktreesDir = path.dirname(worktreePath);
      if (!fs.existsSync(worktreesDir)) {
        fs.mkdirSync(worktreesDir, { recursive: true });
      }

      // Determine base branch
      let baseBranch: string;
      if (options?.projectId) {
        // For project work, ensure project branch exists and use it as base
        const projectBranch = this.ensureProjectBranch(repo, options.projectId);
        if (!projectBranch) {
          return { success: false, error: `Failed to create project branch for: ${options.projectId}` };
        }
        baseBranch = projectBranch;
      } else if (options?.baseBranch) {
        baseBranch = options.baseBranch;
      } else {
        // Default to main, fallback to master
        baseBranch = this.getDefaultBranch(repo);
      }

      // Create worktree with new branch
      execSync(`git worktree add "${worktreePath}" -b ${sessionBranch} ${baseBranch}`, {
        cwd: repo,
        encoding: 'utf-8',
        stdio: 'pipe',
      });

      return {
        success: true,
        worktreePath,
        branch: sessionBranch,
      };
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      return { success: false, error };
    }
  }

  /**
   * Remove a git worktree.
   *
   * Cleans up both the worktree directory and git's internal tracking.
   * Uses retry-with-backoff for transient errors (EBUSY, EPERM, ENOTEMPTY)
   * which commonly occur on Windows when file handles are not yet released.
   *
   * Retry schedule: 100ms, 300ms, 900ms, 2700ms (exponential backoff with factor 3)
   *
   * @param worktreePath - Path to the worktree to remove
   */
  removeWorktree(worktreePath: string): OperationResult {
    try {
      // Find the main repo by checking git's worktree list
      const gitDir = this.getGitDir(worktreePath);
      if (!gitDir) {
        // Not a git worktree, just delete the directory if it exists
        return this.removeDirectoryWithRetry(worktreePath);
      }

      // Get the main repo path
      const mainRepo = this.getMainRepoFromWorktree(worktreePath);

      if (mainRepo) {
        // Try git worktree remove first
        try {
          execSync(`git worktree remove "${worktreePath}" --force`, {
            cwd: mainRepo,
            encoding: 'utf-8',
            stdio: 'pipe',
          });
          log.debug({ worktreePath }, 'Worktree removed via git worktree remove');
          return { success: true };
        } catch (gitErr) {
          // If git worktree remove fails, manually clean up with retry
          log.debug(
            { worktreePath, error: gitErr instanceof Error ? gitErr.message : String(gitErr) },
            'git worktree remove failed, falling back to manual removal'
          );

          const result = this.removeDirectoryWithRetry(worktreePath);

          // Prune stale worktree entries regardless of removal success
          try {
            execSync('git worktree prune', {
              cwd: mainRepo,
              encoding: 'utf-8',
              stdio: 'pipe',
            });
          } catch {
            // Prune failure is non-fatal
          }

          return result;
        }
      } else {
        // No main repo found, just delete the directory with retry
        return this.removeDirectoryWithRetry(worktreePath);
      }
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      return { success: false, error };
    }
  }

  /**
   * Remove a directory with retry-on-transient-error behavior.
   *
   * Retries on EBUSY, EPERM, ENOTEMPTY errors with exponential backoff.
   * This is particularly important on Windows where file handles may
   * take time to release after processes exit.
   *
   * @param dirPath - Path to the directory to remove
   */
  private removeDirectoryWithRetry(dirPath: string): OperationResult {
    if (!fs.existsSync(dirPath)) {
      return { success: true };
    }

    const result = retryWithBackoffSync(
      () => {
        fs.rmSync(dirPath, { recursive: true, force: true });
      },
      {
        maxRetries: 4,
        initialDelayMs: 100,
        backoffMultiplier: 3,
        maxDelayMs: 5000,
        context: `removing directory ${dirPath}`,
      }
    );

    if (result.success) {
      if (result.attempts > 1) {
        log.info(
          { dirPath, attempts: result.attempts },
          `Directory removed after ${result.attempts} attempts`
        );
      }
      return { success: true };
    }

    log.error(
      {
        dirPath,
        attempts: result.attempts,
        error: result.finalError?.message,
        allErrors: result.errors.map((e) => e.message),
      },
      `Failed to remove directory after ${result.attempts} attempts`
    );

    return {
      success: false,
      error: result.finalError?.message || 'Unknown error during directory removal',
    };
  }

  /**
   * List all worktrees for a repository.
   *
   * @param repo - Path to the repository
   */
  listWorktrees(repo: string): string[] {
    try {
      const output = execSync('git worktree list --porcelain', {
        cwd: repo,
        encoding: 'utf-8',
        stdio: 'pipe',
      });

      const paths: string[] = [];
      for (const line of output.split('\n')) {
        if (line.startsWith('worktree ')) {
          paths.push(line.substring(9));
        }
      }
      return paths;
    } catch {
      return [];
    }
  }

  /**
   * Get the worktree path for a session.
   *
   * @param sessionId - UUID of the session
   */
  getWorktreePath(sessionId: string): string {
    return path.join(this.dataDir, 'worktrees', sessionId);
  }

  // ==========================================================================
  // Branch Utilities
  // ==========================================================================

  /**
   * Check if a branch exists locally.
   *
   * @param repo - Path to the repository
   * @param branch - Branch name to check
   */
  branchExists(repo: string, branch: string): boolean {
    try {
      execSync(`git rev-parse --verify ${branch}`, {
        cwd: repo,
        encoding: 'utf-8',
        stdio: 'pipe',
      });
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Ensure a project branch exists.
   *
   * Creates the branch from main/master if it doesn't exist.
   *
   * @param repo - Path to the repository
   * @param projectId - Project ID
   * @returns The project branch name, or null on failure
   */
  ensureProjectBranch(repo: string, projectId: string): string | null {
    const projectBranch = `project/${projectId}`;

    if (this.branchExists(repo, projectBranch)) {
      return projectBranch;
    }

    try {
      const baseBranch = this.getDefaultBranch(repo);
      execSync(`git branch ${projectBranch} ${baseBranch}`, {
        cwd: repo,
        encoding: 'utf-8',
        stdio: 'pipe',
      });
      return projectBranch;
    } catch {
      return null;
    }
  }

  // ==========================================================================
  // Private Helpers
  // ==========================================================================

  /**
   * Check if a path is a git repository.
   */
  private isGitRepo(targetPath: string): boolean {
    try {
      const result = execSync('git rev-parse --is-inside-work-tree', {
        cwd: targetPath,
        encoding: 'utf-8',
        stdio: 'pipe',
      }).trim();
      return result === 'true';
    } catch {
      return false;
    }
  }

  /**
   * Get the default branch (main or master).
   */
  private getDefaultBranch(repo: string): string {
    // Try main first
    if (this.branchExists(repo, 'main')) {
      return 'main';
    }
    // Fallback to master
    if (this.branchExists(repo, 'master')) {
      return 'master';
    }
    // Last resort: current branch
    return this.getCurrentBranch(repo) || 'main';
  }

  /**
   * Get the current branch name.
   */
  private getCurrentBranch(repo: string): string | null {
    try {
      return execSync('git rev-parse --abbrev-ref HEAD', {
        cwd: repo,
        encoding: 'utf-8',
        stdio: 'pipe',
      }).trim();
    } catch {
      return null;
    }
  }

  /**
   * Get the .git directory for a path.
   */
  private getGitDir(targetPath: string): string | null {
    try {
      return execSync('git rev-parse --git-dir', {
        cwd: targetPath,
        encoding: 'utf-8',
        stdio: 'pipe',
      }).trim();
    } catch {
      return null;
    }
  }

  /**
   * Get the main repository path from a worktree.
   */
  private getMainRepoFromWorktree(worktreePath: string): string | null {
    try {
      // For worktrees, .git is a file pointing to the main repo's worktrees dir
      const dotGitPath = path.join(worktreePath, '.git');
      if (!fs.existsSync(dotGitPath)) {
        return null;
      }

      const stat = fs.statSync(dotGitPath);
      if (stat.isDirectory()) {
        // This is a regular repo, not a worktree
        return worktreePath;
      }

      // Read the .git file to find the main repo
      const content = fs.readFileSync(dotGitPath, 'utf-8').trim();
      // Format: "gitdir: /path/to/main/.git/worktrees/name"
      if (content.startsWith('gitdir: ')) {
        const gitDir = content.substring(8);
        // Go up from .git/worktrees/name to get the main repo
        const mainGitDir = path.dirname(path.dirname(gitDir));
        if (mainGitDir.endsWith('.git')) {
          return path.dirname(mainGitDir);
        }
      }
      return null;
    } catch {
      return null;
    }
  }
}
