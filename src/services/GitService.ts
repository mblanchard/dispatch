/**
 * Git service for worktree management and commit workflows.
 *
 * This module re-exports from the refactored git/ directory for backward compatibility.
 * See git/GitService.ts for the implementation.
 */

export {
  GitService,
  getGitService,
  resetGitService,
  type WorktreeOptions,
  type WorktreeResult,
  type CommitResult,
  type MergeResult,
  type DiffStat,
  type OperationResult,
} from './git/index.js';
