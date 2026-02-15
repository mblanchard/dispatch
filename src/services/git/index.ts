/**
 * Git services module.
 *
 * Re-exports all git-related functionality for convenient imports.
 */

// Main service facade
export { GitService, getGitService, resetGitService } from './GitService.js';

// Specialized modules (for direct access if needed)
export { WorktreeManager } from './WorktreeManager.js';
export { GitOperations } from './GitOperations.js';

// Types
export type {
  WorktreeOptions,
  WorktreeResult,
  CommitResult,
  MergeResult,
  DiffStat,
  OperationResult,
} from './types.js';
