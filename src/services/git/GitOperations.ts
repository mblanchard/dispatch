/**
 * Git commit, push, merge, and diff operations.
 *
 * Handles all git operations related to committing changes, pushing to remotes,
 * merging branches, and extracting diff information.
 */

import { execSync } from 'child_process';
import type { CommitResult, MergeResult, DiffStat } from './types.js';

/**
 * Git operations for commits, pushes, merges, and diffs.
 *
 * Key responsibilities:
 * - Commit and push changes from agent work
 * - Merge session branches to project branches
 * - Extract diff statistics and content
 */
export class GitOperations {
  /**
   * Commit all changes and push to remote.
   *
   * @param worktreePath - Path to the worktree
   * @param message - Commit message
   */
  commitAndPush(worktreePath: string, message: string): CommitResult {
    try {
      // Check for changes
      if (!this.hasUncommittedChanges(worktreePath)) {
        return { success: true, noChanges: true };
      }

      // Stage all changes
      execSync('git add -A', {
        cwd: worktreePath,
        encoding: 'utf-8',
        stdio: 'pipe',
      });

      // Commit
      const escapedMessage = message.replace(/"/g, '\\"');
      execSync(`git commit -m "${escapedMessage}"`, {
        cwd: worktreePath,
        encoding: 'utf-8',
        stdio: 'pipe',
      });

      // Get commit SHA
      const commitSha = execSync('git rev-parse HEAD', {
        cwd: worktreePath,
        encoding: 'utf-8',
        stdio: 'pipe',
      }).trim();

      // Get branch name
      const branch = execSync('git branch --show-current', {
        cwd: worktreePath,
        encoding: 'utf-8',
        stdio: 'pipe',
      }).trim();

      // Push with upstream tracking
      execSync('git push -u origin HEAD', {
        cwd: worktreePath,
        encoding: 'utf-8',
        stdio: 'pipe',
      });

      return {
        success: true,
        commitSha,
        branch,
      };
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      return { success: false, error };
    }
  }

  /**
   * Merge a session branch into the project branch.
   *
   * @param repo - Path to the main repository
   * @param sessionBranch - Name of the session branch to merge
   * @param projectId - Project ID (used to derive project branch name)
   */
  mergeToProjectBranch(repo: string, sessionBranch: string, projectId: string): MergeResult {
    const projectBranch = `project/${projectId}`;

    try {
      // Ensure we're on the project branch
      const currentBranch = this.getCurrentBranch(repo);
      if (currentBranch !== projectBranch) {
        execSync(`git checkout ${projectBranch}`, {
          cwd: repo,
          encoding: 'utf-8',
          stdio: 'pipe',
        });
      }

      // Merge session branch with no-ff for clear history
      execSync(`git merge ${sessionBranch} --no-ff -m "Merge ${sessionBranch}"`, {
        cwd: repo,
        encoding: 'utf-8',
        stdio: 'pipe',
      });

      // Push the merge (with -u to set upstream if not already set)
      execSync('git push -u origin HEAD', {
        cwd: repo,
        encoding: 'utf-8',
        stdio: 'pipe',
      });

      // Get the merge commit SHA
      const commitSha = execSync('git rev-parse HEAD', {
        cwd: repo,
        encoding: 'utf-8',
        stdio: 'pipe',
      }).trim();

      return {
        success: true,
        commitSha,
        branch: projectBranch,
      };
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      return { success: false, error };
    }
  }

  // ==========================================================================
  // Diff Extraction
  // ==========================================================================

  /**
   * Get statistics about uncommitted changes in a worktree.
   *
   * @param worktreePath - Path to the worktree
   */
  getDiffStat(worktreePath: string): DiffStat {
    try {
      const output = execSync('git diff --numstat HEAD', {
        cwd: worktreePath,
        encoding: 'utf-8',
        stdio: 'pipe',
      }).trim();

      if (!output) {
        return { filesChanged: 0, insertions: 0, deletions: 0 };
      }

      let filesChanged = 0;
      let insertions = 0;
      let deletions = 0;

      for (const line of output.split('\n')) {
        const parts = line.split('\t');
        if (parts.length < 3) continue;

        filesChanged++;
        // Binary files show '-' for insertions/deletions
        if (parts[0] !== '-') insertions += parseInt(parts[0], 10);
        if (parts[1] !== '-') deletions += parseInt(parts[1], 10);
      }

      return { filesChanged, insertions, deletions };
    } catch {
      return { filesChanged: 0, insertions: 0, deletions: 0 };
    }
  }

  /**
   * Get the full diff content.
   *
   * @param worktreePath - Path to the worktree
   * @param maxLength - Maximum length of the diff output (default: 100000)
   */
  getDiff(worktreePath: string, maxLength: number = 100000): string {
    try {
      const diff = execSync('git diff HEAD', {
        cwd: worktreePath,
        encoding: 'utf-8',
        stdio: 'pipe',
        maxBuffer: 10 * 1024 * 1024, // 10MB buffer
      });

      if (diff.length > maxLength) {
        return diff.substring(0, maxLength) + '\n... (truncated)';
      }

      return diff;
    } catch {
      return '';
    }
  }

  // ==========================================================================
  // Private Helpers
  // ==========================================================================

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
   * Check if there are uncommitted changes.
   */
  private hasUncommittedChanges(targetPath: string): boolean {
    try {
      const result = execSync('git status --porcelain', {
        cwd: targetPath,
        encoding: 'utf-8',
        stdio: 'pipe',
      });
      return result.trim().length > 0;
    } catch {
      return false;
    }
  }
}
