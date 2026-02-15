/**
 * Types for SessionManager and Git service integration.
 */

import type { SessionInfo, WorkStatus } from './types.js';

// ============================================================================
// Session Completion Event
// ============================================================================

/**
 * Event payload for session completion notifications.
 *
 * Contains only the fields needed by session lifecycle event handlers
 * (e.g., WorktreeCleanupService). This is explicitly NOT a SessionRecord
 * to ensure type safety - handlers can only access fields that are
 * guaranteed to be present.
 *
 * This replaces the unsafe `as SessionRecord` cast that was previously
 * used when converting SessionInfo to event payloads.
 */
export interface SessionCompletionEvent {
  /** Session UUID */
  id: string;
  /** Final status of the session */
  status: WorkStatus;
  /** Exit code from the agent process (null if not applicable) */
  exit_code: number | null;
  /** Path to the git worktree (null if session had no worktree) */
  worktree_path: string | null;
}

/** Result of a commit and push operation. */
export interface CommitResult {
  commitSha: string;
  branch: string;
}

/** Result of a merge operation. */
export interface MergeResult {
  branch: string;
  commitSha: string;
}

/** Statistics about file changes in a diff. */
export interface DiffStat {
  filesChanged: number;
  insertions: number;
  deletions: number;
}

/** Git service interface for worktree and commit operations. */
export interface GitServiceInterface {
  commitAndPush(worktreePath: string, message: string): Promise<CommitResult>;
  mergeToProjectBranch(repo: string, sourceBranch: string, projectId: string): Promise<MergeResult>;
  getDiffStat(worktreePath: string): DiffStat;
  getDiff(worktreePath: string): string;
  // Note: removeWorktree is NOT included here - worktree cleanup is solely owned by WorktreeCleanupService
}

/** Events emitted by SessionManager. */
export interface SessionManagerEvents {
  sessionCreated: [session: SessionInfo];
  sessionStarted: [session: SessionInfo];
  sessionCompleted: [session: SessionInfo];
  sessionFailed: [session: SessionInfo];
}

/** Extended session info with git completion details. */
export interface CompletedSessionInfo extends SessionInfo {
  commitSha?: string;
  branch?: string;
  projectBranch?: string;
  filesChanged?: number;
  insertions?: number;
  deletions?: number;
  diff?: string;
}
