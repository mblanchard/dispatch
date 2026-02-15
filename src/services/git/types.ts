/**
 * Shared types for git operations.
 */

/**
 * Options for worktree creation.
 */
export interface WorktreeOptions {
  /** If set, branch from project branch instead of main */
  projectId?: string;
  /** Override base branch (default: main) */
  baseBranch?: string;
}

/**
 * Result of a worktree creation operation.
 */
export interface WorktreeResult {
  success: boolean;
  error?: string;
  /** Path to the created worktree */
  worktreePath?: string;
  /** Name of the session branch */
  branch?: string;
}

/**
 * Result of a commit and push operation.
 */
export interface CommitResult {
  success: boolean;
  error?: string;
  /** SHA of the created commit */
  commitSha?: string;
  /** Branch that was committed to */
  branch?: string;
  /** True if there were no changes to commit */
  noChanges?: boolean;
}

/**
 * Result of a merge operation.
 */
export interface MergeResult {
  success: boolean;
  error?: string;
  /** SHA of the merge commit */
  commitSha?: string;
  /** Branch that was merged into */
  branch?: string;
}

/**
 * Statistics about file changes in a diff.
 */
export interface DiffStat {
  filesChanged: number;
  insertions: number;
  deletions: number;
}

/**
 * Result of a simple operation.
 */
export interface OperationResult {
  success: boolean;
  error?: string;
}
