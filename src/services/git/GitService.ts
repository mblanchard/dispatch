/**
 * Git service for worktree management and commit workflows.
 *
 * This is a facade that delegates to specialized modules:
 * - WorktreeManager: worktree lifecycle and branch utilities
 * - GitOperations: commit, push, merge, and diff operations
 *
 * Branch naming conventions:
 * - Session branch: dispatch/{session_id}
 * - Project branch: project/{project_id}
 */

import { getConfigService } from '../ConfigService.js';
import { WorktreeManager } from './WorktreeManager.js';
import { GitOperations } from './GitOperations.js';
import type {
  WorktreeOptions,
  WorktreeResult,
  CommitResult,
  MergeResult,
  DiffStat,
  OperationResult,
} from './types.js';

// Re-export types for backward compatibility
export type { WorktreeOptions, WorktreeResult, CommitResult, MergeResult, DiffStat, OperationResult };

/**
 * Git service for worktree management and commit workflows.
 *
 * Key responsibilities:
 * - Create isolated worktrees for session execution
 * - Commit and push changes from agent work
 * - Merge session branches to project branches
 * - Clean up worktrees after completion
 */
export class GitService {
  private worktrees: WorktreeManager;
  private operations: GitOperations;

  constructor(dataDir?: string) {
    const resolvedDataDir = dataDir ?? getConfigService().load().data_dir ?? './data';
    this.worktrees = new WorktreeManager(resolvedDataDir);
    this.operations = new GitOperations();
  }

  // ==========================================================================
  // Worktree Lifecycle (delegated to WorktreeManager)
  // ==========================================================================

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
    return this.worktrees.createWorktree(repo, sessionId, options);
  }

  /**
   * Validate that a repository path points to a usable git work tree.
   *
   * @param repo - Path to the source git repository
   */
  validateRepository(repo: string): OperationResult {
    return this.worktrees.validateRepository(repo);
  }

  /**
   * Remove a git worktree.
   *
   * Cleans up both the worktree directory and git's internal tracking.
   *
   * @param worktreePath - Path to the worktree to remove
   */
  removeWorktree(worktreePath: string): OperationResult {
    return this.worktrees.removeWorktree(worktreePath);
  }

  /**
   * List all worktrees for a repository.
   *
   * @param repo - Path to the repository
   */
  listWorktrees(repo: string): string[] {
    return this.worktrees.listWorktrees(repo);
  }

  // ==========================================================================
  // Commit Workflow (delegated to GitOperations)
  // ==========================================================================

  /**
   * Commit all changes and push to remote.
   *
   * @param worktreePath - Path to the worktree
   * @param message - Commit message
   */
  commitAndPush(worktreePath: string, message: string): CommitResult {
    return this.operations.commitAndPush(worktreePath, message);
  }

  /**
   * Merge a session branch into the project branch.
   *
   * @param repo - Path to the main repository
   * @param sessionBranch - Name of the session branch to merge
   * @param projectId - Project ID (used to derive project branch name)
   */
  mergeToProjectBranch(repo: string, sessionBranch: string, projectId: string): MergeResult {
    return this.operations.mergeToProjectBranch(repo, sessionBranch, projectId);
  }

  // ==========================================================================
  // Diff Extraction (delegated to GitOperations)
  // ==========================================================================

  /**
   * Get statistics about uncommitted changes in a worktree.
   *
   * @param worktreePath - Path to the worktree
   */
  getDiffStat(worktreePath: string): DiffStat {
    return this.operations.getDiffStat(worktreePath);
  }

  /**
   * Get the full diff content.
   *
   * @param worktreePath - Path to the worktree
   * @param maxLength - Maximum length of the diff output (default: 100000)
   */
  getDiff(worktreePath: string, maxLength: number = 100000): string {
    return this.operations.getDiff(worktreePath, maxLength);
  }

  // ==========================================================================
  // Branch Utilities (delegated to WorktreeManager)
  // ==========================================================================

  /**
   * Check if a branch exists locally.
   *
   * @param repo - Path to the repository
   * @param branch - Branch name to check
   */
  branchExists(repo: string, branch: string): boolean {
    return this.worktrees.branchExists(repo, branch);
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
    return this.worktrees.ensureProjectBranch(repo, projectId);
  }
}

// ============================================================================
// Singleton Export
// ============================================================================

let gitServiceInstance: GitService | null = null;

/**
 * Get the global GitService instance.
 *
 * @param dataDir - Optional data directory path
 */
export function getGitService(dataDir?: string): GitService {
  if (!gitServiceInstance) {
    gitServiceInstance = new GitService(dataDir);
  }
  return gitServiceInstance;
}

/**
 * Reset the global GitService instance.
 * Useful for testing.
 */
export function resetGitService(): void {
  gitServiceInstance = null;
}
