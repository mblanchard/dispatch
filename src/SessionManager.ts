/**
 * Session manager for tracking agent session lifecycle.
 */

import { EventEmitter } from 'events';
import { v4 as uuidv4 } from 'uuid';
import type { DatabaseService } from './services/DatabaseService.js';
import type { SessionInfo, SessionRecord, WorkContract } from './types.js';

// Re-export types for backward compatibility
export type {
  CommitResult,
  MergeResult,
  DiffStat,
  SessionManagerEvents,
  CompletedSessionInfo,
  SessionCompletionEvent,
} from './session-types.js';
export type { GitServiceInterface as GitService } from './session-types.js';
import type {
  GitServiceInterface as GitService,
  CompletedSessionInfo,
} from './session-types.js';

/** Session manager for lifecycle tracking and git workflow orchestration. */
export class SessionManager extends EventEmitter {
  private sessions: Map<string, SessionInfo> = new Map();
  private db: DatabaseService;
  private gitService: GitService | null;

  constructor(db: DatabaseService, gitService: GitService | null = null) {
    super();
    this.db = db;
    this.gitService = gitService;
  }

  /** Create a new session from a work contract. */
  createSession(contract: WorkContract): SessionInfo {
    const id = uuidv4();
    const now = new Date();

    const session: SessionInfo = {
      id,
      workContract: contract,
      status: 'queued',
      createdAt: now,
    };

    // Persist to database
    const record = this.sessionInfoToRecord(session);
    this.db.createSession(record);

    // Track in memory
    this.sessions.set(id, session);

    // Emit event
    this.emit('sessionCreated', session);

    return session;
  }

  /**
   * Mark a session as started with process information.
   *
   * @param id - Session UUID
   * @param pid - Process ID of the agent
   * @param worktreePath - Path to the git worktree
   * @throws {Error} If session not found
   */
  startSession(id: string, pid: number, worktreePath: string): void {
    const session = this.sessions.get(id);
    if (!session) {
      throw new Error(`Session not found: ${id}`);
    }

    // Update session state
    session.status = 'running';
    session.pid = pid;
    session.worktreePath = worktreePath;
    session.startedAt = new Date();

    // Persist to database
    this.db.updateSessionStatus(id, 'running', {
      pid,
      worktree_path: worktreePath,
    });

    // Emit event
    this.emit('sessionStarted', session);
  }

  /**
   * Complete a session after agent exit.
   *
   * On successful exit (code 0):
   * - Commits and pushes changes
   * - Merges to project branch if project_id exists
   * - Captures diff info for callback
   * - Cleans up worktree
   *
   * On failed exit (code != 0):
   * - Preserves worktree for debugging
   * - Marks session as failed
   *
   * @param id - Session UUID
   * @param exitCode - Exit code from the agent process
   */
  async completeSession(id: string, exitCode: number, failureDetail?: string): Promise<void> {
    const session = this.sessions.get(id);
    if (!session) {
      throw new Error(`Session not found: ${id}`);
    }

    session.completedAt = new Date();
    session.exitCode = exitCode;

    if (exitCode === 0) {
      await this.handleSuccessfulCompletion(session);
    } else {
      await this.handleFailedCompletion(session, exitCode, failureDetail);
    }

    // Remove from active tracking
    this.sessions.delete(id);
  }

  /**
   * Mark a session as failed with an error message.
   *
   * Use this for failures that aren't caused by agent exit code,
   * such as spawn failures or timeout.
   *
   * @param id - Session UUID
   * @param error - Error message
   */
  failSession(id: string, error: string): void {
    const session = this.sessions.get(id);
    if (!session) {
      throw new Error(`Session not found: ${id}`);
    }

    session.status = 'failed';
    session.error = error;
    session.completedAt = new Date();

    // Persist to database
    this.db.updateSessionStatus(id, 'failed', {
      error_message: error,
    });

    // Emit event
    this.emit('sessionFailed', session);

    // Remove from active tracking
    this.sessions.delete(id);
  }

  /**
   * Stop a running session.
   *
   * Marks the session as cancelled. The caller is responsible
   * for actually terminating the agent process.
   *
   * @param id - Session UUID
   */
  async stopSession(id: string): Promise<void> {
    const session = this.sessions.get(id);
    if (!session) {
      throw new Error(`Session not found: ${id}`);
    }

    session.status = 'cancelled';
    session.completedAt = new Date();

    // Persist to database
    this.db.updateSessionStatus(id, 'cancelled');

    // Remove from active tracking
    this.sessions.delete(id);
  }

  /**
   * Kill all active sessions.
   *
   * Used for graceful shutdown. Marks all sessions as cancelled
   * but does not terminate processes (caller's responsibility).
   */
  async killAll(): Promise<void> {
    const sessionIds = Array.from(this.sessions.keys());
    for (const id of sessionIds) {
      try {
        await this.stopSession(id);
      } catch {
        // Session may have already been removed
      }
    }
  }

  // ==========================================================================
  // Query Methods
  // ==========================================================================

  /**
   * Get a session by ID.
   *
   * @param id - Session UUID
   * @returns The session info, or undefined if not found
   */
  getSession(id: string): SessionInfo | undefined {
    return this.sessions.get(id);
  }

  /**
   * List all tracked sessions.
   *
   * @returns Array of session info objects
   */
  listSessions(): SessionInfo[] {
    return Array.from(this.sessions.values());
  }

  /**
   * Get all active (non-terminal) sessions.
   *
   * @returns Array of sessions in queued or running status
   */
  getActiveSessions(): SessionInfo[] {
    return this.listSessions().filter(
      (s) => s.status === 'queued' || s.status === 'running'
    );
  }

  /**
   * Restore a session from a database record to in-memory state.
   *
   * Used by RecoveryService to re-hydrate sessions after a crash/restart.
   * Does NOT create a new database record - the session must already exist in DB.
   *
   * @param record - The session record from the database
   * @throws {Error} If session is already tracked in memory
   */
  restoreSession(record: SessionRecord): void {
    if (this.sessions.has(record.id)) {
      throw new Error(`Session already tracked: ${record.id}`);
    }

    // Convert SessionRecord back to SessionInfo
    const session = this.sessionRecordToInfo(record);

    // Track in memory (no DB write - it already exists)
    this.sessions.set(record.id, session);
  }

  /**
   * Get project IDs of all active sessions.
   *
   * Used for queue serialization - ensures only one session
   * per project runs at a time.
   *
   * @returns Array of unique project IDs
   */
  getActiveProjectIds(): string[] {
    const projectIds = new Set<string>();
    for (const session of this.sessions.values()) {
      if (
        session.workContract.project_id &&
        (session.status === 'queued' || session.status === 'running')
      ) {
        projectIds.add(session.workContract.project_id);
      }
    }
    return Array.from(projectIds);
  }

  /**
   * Get count of running sessions.
   */
  getRunningCount(): number {
    return this.listSessions().filter((s) => s.status === 'running').length;
  }

  // ==========================================================================
  // Private Helpers
  // ==========================================================================

  /**
   * Handle successful session completion (exit code 0).
   */
  private async handleSuccessfulCompletion(session: SessionInfo): Promise<void> {
    const completedSession = session as CompletedSessionInfo;

    if (this.gitService && session.worktreePath) {
      try {
        // 1. Commit and push agent's changes
        const commit = await this.gitService.commitAndPush(
          session.worktreePath,
          `[dispatch] Session ${session.id} complete`
        );
        completedSession.commitSha = commit.commitSha;
        completedSession.branch = commit.branch;

        // 2. Merge to project branch if project work
        if (session.workContract.project_id) {
          const merge = await this.gitService.mergeToProjectBranch(
            session.workContract.repo,
            commit.branch,
            session.workContract.project_id
          );
          completedSession.projectBranch = merge.branch;
        }

        // 3. Capture diff info for callback payload
        const diffStat = this.gitService.getDiffStat(session.worktreePath);
        completedSession.filesChanged = diffStat.filesChanged;
        completedSession.insertions = diffStat.insertions;
        completedSession.deletions = diffStat.deletions;
        completedSession.diff = this.gitService.getDiff(session.worktreePath);

        // Note: Worktree cleanup is handled by WorktreeCleanupService via sessionCompleted event
      } catch (error) {
        // Git operations failed - still mark as completed but log error
        completedSession.error = `Git operation failed: ${error instanceof Error ? error.message : String(error)}`;
      }
    }

    completedSession.status = 'completed';

    // Persist to database
    this.db.updateSessionStatus(session.id, 'completed', {
      exit_code: session.exitCode,
    });

    // Persist git info to database if available
    if (completedSession.commitSha || completedSession.branch) {
      this.db.updateSessionGitInfo(session.id, {
        commit_sha: completedSession.commitSha,
        branch: completedSession.branch,
        project_branch: completedSession.projectBranch,
        files_changed: completedSession.filesChanged,
        insertions: completedSession.insertions,
        deletions: completedSession.deletions,
        diff: completedSession.diff,
      });
    }

    // Emit event
    this.emit('sessionCompleted', completedSession);
  }

  /**
   * Handle failed session completion (exit code != 0).
   */
  private async handleFailedCompletion(
    session: SessionInfo,
    exitCode: number,
    failureDetail?: string
  ): Promise<void> {
    session.status = 'failed';
    const detail = failureDetail?.trim();
    session.error = detail
      ? `Agent exited with code ${exitCode}: ${detail}`
      : `Agent exited with code ${exitCode}`;

    // Persist to database - preserve worktree for debugging
    this.db.updateSessionStatus(session.id, 'failed', {
      exit_code: exitCode,
      error_message: session.error,
    });

    // Emit event
    this.emit('sessionFailed', session);
  }

  /**
   * Convert SessionRecord from database back to SessionInfo.
   * Used for restoring sessions after crash recovery.
   */
  private sessionRecordToInfo(record: SessionRecord): SessionInfo {
    // Parse JSON fields back to objects
    const input = JSON.parse(record.input_json);
    const constraints = record.constraints_json ? JSON.parse(record.constraints_json) : undefined;
    const acceptance = record.acceptance_json ? JSON.parse(record.acceptance_json) : undefined;

    const session: SessionInfo = {
      id: record.id,
      workContract: {
        task_id: record.task_id,
        project_id: record.project_id ?? undefined,
        agent_type: record.agent_type,
        mode: record.mode,
        kind: record.kind,
        repo: record.repo,
        workspace: record.workspace ?? undefined,
        input,
        constraints,
        acceptance,
        callback_url: record.callback_url ?? undefined,
      },
      status: record.status,
      pid: record.pid ?? undefined,
      worktreePath: record.worktree_path ?? undefined,
      createdAt: new Date(record.created_at),
      startedAt: record.started_at ? new Date(record.started_at) : undefined,
      completedAt: record.completed_at ? new Date(record.completed_at) : undefined,
      exitCode: record.exit_code ?? undefined,
      error: record.error_message ?? undefined,
    };

    return session;
  }

  /**
   * Convert SessionInfo to SessionRecord for database storage.
   */
  private sessionInfoToRecord(session: SessionInfo): SessionRecord {
    const contract = session.workContract;
    return {
      id: session.id,
      task_id: contract.task_id,
      project_id: contract.project_id ?? null,
      agent_type: contract.agent_type ?? 'claude-code',
      mode: contract.mode,
      kind: contract.kind,
      repo: contract.repo,
      workspace: contract.workspace ?? null,
      worktree_path: session.worktreePath ?? null,
      input_json: JSON.stringify(contract.input),
      constraints_json: contract.constraints ? JSON.stringify(contract.constraints) : null,
      acceptance_json: contract.acceptance ? JSON.stringify(contract.acceptance) : null,
      callback_url: contract.callback_url ?? null,
      callback_attempts: 0,
      callback_success: false,
      callback_last_attempt: null,
      // Git info (populated on completion)
      commit_sha: null,
      branch: null,
      project_branch: null,
      files_changed: null,
      insertions: null,
      deletions: null,
      diff: null,
      // Session state
      status: session.status,
      pid: session.pid ?? null,
      exit_code: session.exitCode ?? null,
      error_message: session.error ?? null,
      created_at: session.createdAt.toISOString(),
      started_at: session.startedAt?.toISOString() ?? null,
      completed_at: session.completedAt?.toISOString() ?? null,
    };
  }
}
