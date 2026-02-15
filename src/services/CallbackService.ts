/**
 * Callback notification service for session completion events.
 *
 * POSTs to the client's callback_url when a session completes or fails.
 * Includes retry logic with exponential backoff and git information.
 */

import type { DatabaseService } from './DatabaseService.js';
import type { SessionInfo } from '../types.js';
import type { CompletedSessionInfo } from '../SessionManager.js';
import { createLogger } from '../logging/index.js';

const log = createLogger('CallbackService');

// ============================================================================
// Callback Payload Types
// ============================================================================

/**
 * Diff statistics included in callback payload.
 */
export interface CallbackDiffStat {
  files_changed: number;
  insertions: number;
  deletions: number;
}

/**
 * Callback payload sent to the client's callback URL.
 */
export interface CallbackPayload {
  // Session info
  session_id: string;
  task_id: string;
  status: 'completed' | 'failed';
  exit_code: number | null;
  error?: string;
  completed_at: string;

  // Git info (on success)
  commit_sha?: string;
  branch?: string;
  project_branch?: string;
  diff_stat?: CallbackDiffStat;
  diff?: string;
}

/**
 * Options for configuring the CallbackService.
 */
export interface CallbackServiceOptions {
  /** Maximum number of retry attempts (default: 3) */
  maxAttempts?: number;
  /** Base backoff delay in milliseconds (default: 100) */
  backoffBaseMs?: number;
  /** Request timeout in milliseconds (default: 5000) */
  requestTimeoutMs?: number;
  /** Maximum diff size in bytes (default: 100KB) */
  maxDiffSize?: number;
}

// ============================================================================
// CallbackService
// ============================================================================

/**
 * Handles callback notifications for session completion.
 *
 * Features:
 * - Retry logic with exponential backoff (100ms, 200ms, 400ms)
 * - Request timeout of 5 seconds per attempt
 * - Diff truncation if exceeds max size
 * - Tracks callback attempts in database
 * - Fires asynchronously (doesn't block session completion)
 */
export class CallbackService {
  private db: DatabaseService;
  private maxAttempts: number;
  private backoffBaseMs: number;
  private requestTimeoutMs: number;
  private maxDiffSize: number;

  constructor(db: DatabaseService, options: CallbackServiceOptions = {}) {
    this.db = db;
    this.maxAttempts = options.maxAttempts ?? 3;
    this.backoffBaseMs = options.backoffBaseMs ?? 100;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 5000;
    this.maxDiffSize = options.maxDiffSize ?? 100 * 1024; // 100KB
  }

  /**
   * Send a callback notification for a completed or failed session.
   *
   * This method runs asynchronously and does not block session completion.
   * Failures are logged but do not throw - there's no dead letter queue.
   *
   * @param session - The completed or failed session
   */
  async notify(session: SessionInfo | CompletedSessionInfo): Promise<void> {
    const callbackUrl = session.workContract.callback_url;
    if (!callbackUrl) {
      return; // No callback configured
    }

    const payload = this.buildPayload(session);
    let lastError: Error | null = null;

    for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
      try {
        await this.sendCallback(callbackUrl, payload);

        // Success - update database
        this.updateCallbackStatus(session.id, true, attempt);
        return;
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));
        log.warn({ sessionId: session.id, attempt, error: lastError.message }, 'Callback attempt failed');

        if (attempt < this.maxAttempts) {
          // Wait with exponential backoff before retrying
          const delayMs = this.backoffBaseMs * Math.pow(2, attempt - 1);
          await this.sleep(delayMs);
        }
      }
    }

    // All attempts failed - log and update database
    log.error({ sessionId: session.id, attempts: this.maxAttempts, error: lastError?.message }, 'Callback failed after all attempts');
    this.updateCallbackStatus(session.id, false, this.maxAttempts, lastError?.message);
  }

  /**
   * Build the callback payload from session info.
   */
  private buildPayload(session: SessionInfo | CompletedSessionInfo): CallbackPayload {
    const payload: CallbackPayload = {
      session_id: session.id,
      task_id: session.workContract.task_id,
      status: session.status === 'completed' ? 'completed' : 'failed',
      exit_code: session.exitCode ?? null,
      completed_at: session.completedAt?.toISOString() ?? new Date().toISOString(),
    };

    // Add error message for failed sessions
    if (session.error) {
      payload.error = session.error;
    }

    // Add git info for completed sessions
    if (session.status === 'completed' && this.isCompletedSession(session)) {
      if (session.commitSha) {
        payload.commit_sha = session.commitSha;
      }
      if (session.branch) {
        payload.branch = session.branch;
      }
      if (session.projectBranch) {
        payload.project_branch = session.projectBranch;
      }

      // Add diff stats if available
      if (
        session.filesChanged !== undefined ||
        session.insertions !== undefined ||
        session.deletions !== undefined
      ) {
        payload.diff_stat = {
          files_changed: session.filesChanged ?? 0,
          insertions: session.insertions ?? 0,
          deletions: session.deletions ?? 0,
        };
      }

      // Add truncated diff if available
      if (session.diff) {
        payload.diff = this.truncateDiff(session.diff);
      }
    }

    return payload;
  }

  /**
   * Type guard to check if session has git completion info.
   */
  private isCompletedSession(session: SessionInfo | CompletedSessionInfo): session is CompletedSessionInfo {
    return 'commitSha' in session || 'branch' in session || 'projectBranch' in session;
  }

  /**
   * Truncate diff to max size if necessary.
   */
  private truncateDiff(diff: string): string {
    if (diff.length <= this.maxDiffSize) {
      return diff;
    }
    return diff.substring(0, this.maxDiffSize) + '\n... (truncated)';
  }

  /**
   * Send a callback request with timeout.
   */
  private async sendCallback(url: string, payload: CallbackPayload): Promise<void> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.requestTimeoutMs);

    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });

      if (!response.ok) {
        throw new Error(`HTTP ${response.status}: ${response.statusText}`);
      }
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') {
        throw new Error(`Request timed out after ${this.requestTimeoutMs}ms`);
      }
      throw error;
    } finally {
      clearTimeout(timeout);
    }
  }

  /**
   * Update callback status in the database.
   */
  private updateCallbackStatus(
    sessionId: string,
    success: boolean,
    attempts: number,
    _errorMessage?: string
  ): void {
    try {
      this.db.updateCallbackStatus(sessionId, success, attempts);
    } catch (error) {
      // Don't fail the callback notification if database update fails
      log.error({ err: error, sessionId }, 'Failed to update callback status in database');
    }
  }

  /**
   * Sleep for a specified duration.
   */
  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
