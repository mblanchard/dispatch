/**
 * SQLite database service for Dispatch.
 *
 * Provides persistence for sessions and work queue using better-sqlite3.
 * Includes automatic schema migrations on startup.
 */

import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';
import type { SessionRecord, WorkStatus } from '../types.js';

export class DatabaseError extends Error {
  constructor(message: string) { super(message); this.name = 'DatabaseError'; }
}

interface MigrationRow { id: number; name: string; applied_at: string; }
interface QueueRow { id: number; session_id: string; priority: number; queued_at: string; }

/** SQLite database service with migrations and typed CRUD operations. */
export class DatabaseService {
  private db: Database.Database;
  private migrationsDir: string;

  // Prepared statements (lazy initialized)
  private stmtInsertSession: Database.Statement | null = null;
  private stmtGetSession: Database.Statement | null = null;
  private stmtUpdateStatus: Database.Statement | null = null;
  private stmtListByStatus: Database.Statement | null = null;
  private stmtEnqueue: Database.Statement | null = null;
  private stmtDequeue: Database.Statement | null = null;
  private stmtDeleteQueueItem: Database.Statement | null = null;
  private stmtGetQueueDepth: Database.Statement | null = null;

  constructor(dbPath: string, migrationsDir: string) {
    // Ensure the directory exists
    const dir = path.dirname(dbPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }

    this.db = new Database(dbPath);
    this.migrationsDir = migrationsDir;

    // Configure SQLite for better performance and safety
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('foreign_keys = ON');
  }

  /** Run all pending migrations from the migrations directory. */
  runMigrations(): void {
    // First, ensure the migrations table exists (bootstrap)
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS migrations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL UNIQUE,
        applied_at TEXT NOT NULL
      )
    `);

    // Get list of applied migrations
    const appliedRows = this.db
      .prepare('SELECT name FROM migrations ORDER BY name')
      .all() as MigrationRow[];
    const applied = new Set(appliedRows.map((r) => r.name));

    // Get list of migration files - fail fast if directory is missing
    if (!fs.existsSync(this.migrationsDir)) {
      throw new DatabaseError(
        `Migrations directory not found at ${this.migrationsDir}. ` +
        `Ensure you're running from the project root or set the migrationsDir option. ` +
        `If using environment variables, set DISPATCH_MIGRATIONS_PATH.`
      );
    }

    const files = fs
      .readdirSync(this.migrationsDir)
      .filter((f) => f.endsWith('.sql'))
      .sort();

    // Apply pending migrations
    for (const file of files) {
      if (applied.has(file)) {
        continue; // Already applied
      }

      const sql = fs.readFileSync(path.join(this.migrationsDir, file), 'utf-8');

      // Run migration in a transaction
      const runMigration = this.db.transaction(() => {
        this.db.exec(sql);
        this.db
          .prepare('INSERT INTO migrations (name, applied_at) VALUES (?, ?)')
          .run(file, new Date().toISOString());
      });

      runMigration();
    }
  }

  close(): void { this.db.close(); }

  /** Create a new session record. */
  createSession(session: SessionRecord): void {
    if (!this.stmtInsertSession) {
      this.stmtInsertSession = this.db.prepare(`
        INSERT INTO sessions (
          id, task_id, project_id, agent_type, mode, kind,
          repo, workspace, worktree_path,
          input_json, constraints_json, acceptance_json,
          callback_url, callback_attempts, callback_success,
          status, pid, exit_code, error_message,
          created_at, started_at, completed_at
        ) VALUES (
          @id, @task_id, @project_id, @agent_type, @mode, @kind,
          @repo, @workspace, @worktree_path,
          @input_json, @constraints_json, @acceptance_json,
          @callback_url, @callback_attempts, @callback_success,
          @status, @pid, @exit_code, @error_message,
          @created_at, @started_at, @completed_at
        )
      `);
    }

    try {
      this.stmtInsertSession.run({
        id: session.id,
        task_id: session.task_id,
        project_id: session.project_id,
        agent_type: session.agent_type,
        mode: session.mode,
        kind: session.kind,
        repo: session.repo,
        workspace: session.workspace,
        worktree_path: session.worktree_path,
        input_json: session.input_json,
        constraints_json: session.constraints_json,
        acceptance_json: session.acceptance_json,
        callback_url: session.callback_url,
        callback_attempts: session.callback_attempts,
        callback_success: session.callback_success ? 1 : 0,
        status: session.status,
        pid: session.pid,
        exit_code: session.exit_code,
        error_message: session.error_message,
        created_at: session.created_at,
        started_at: session.started_at,
        completed_at: session.completed_at,
      });
    } catch (err) {
      const error = err as Error;
      if (error.message.includes('UNIQUE constraint failed')) {
        throw new DatabaseError(`Session already exists: ${session.id}`);
      }
      throw new DatabaseError(`Failed to create session: ${error.message}`);
    }
  }

  getSession(id: string): SessionRecord | undefined {
    if (!this.stmtGetSession) {
      this.stmtGetSession = this.db.prepare('SELECT * FROM sessions WHERE id = ?');
    }

    const row = this.stmtGetSession.get(id) as SessionRecord | undefined;
    if (!row) {
      return undefined;
    }

    // Convert SQLite integer to boolean
    return {
      ...row,
      callback_success: Boolean(row.callback_success),
    };
  }

  /** Update session status. Auto-sets started_at/completed_at timestamps. */
  updateSessionStatus(
    id: string,
    status: WorkStatus,
    updates?: Partial<Pick<SessionRecord, 'pid' | 'exit_code' | 'error_message' | 'worktree_path'>>
  ): boolean {
    const now = new Date().toISOString();
    const fields: string[] = ['status = @status'];
    const params: Record<string, unknown> = { id, status };

    // Auto-set timestamps based on status
    if (status === 'running') {
      fields.push('started_at = @started_at');
      params.started_at = now;
    }

    if (status === 'completed' || status === 'failed' || status === 'cancelled') {
      fields.push('completed_at = @completed_at');
      params.completed_at = now;
    }

    // Add optional updates
    if (updates?.pid !== undefined) {
      fields.push('pid = @pid');
      params.pid = updates.pid;
    }
    if (updates?.exit_code !== undefined) {
      fields.push('exit_code = @exit_code');
      params.exit_code = updates.exit_code;
    }
    if (updates?.error_message !== undefined) {
      fields.push('error_message = @error_message');
      params.error_message = updates.error_message;
    }
    if (updates?.worktree_path !== undefined) {
      fields.push('worktree_path = @worktree_path');
      params.worktree_path = updates.worktree_path;
    }

    const sql = `UPDATE sessions SET ${fields.join(', ')} WHERE id = @id`;
    const result = this.db.prepare(sql).run(params);
    return result.changes > 0;
  }

  listSessionsByStatus(status: WorkStatus): SessionRecord[] {
    if (!this.stmtListByStatus) {
      this.stmtListByStatus = this.db.prepare(
        'SELECT * FROM sessions WHERE status = ? ORDER BY created_at DESC'
      );
    }

    const rows = this.stmtListByStatus.all(status) as SessionRecord[];
    return rows.map((row) => ({
      ...row,
      callback_success: Boolean(row.callback_success),
    }));
  }

  enqueue(sessionId: string, priority: number = 0): void {
    if (!this.stmtEnqueue) {
      this.stmtEnqueue = this.db.prepare(`
        INSERT INTO work_queue (session_id, priority, queued_at)
        VALUES (?, ?, ?)
      `);
    }

    try {
      this.stmtEnqueue.run(sessionId, priority, new Date().toISOString());
    } catch (err) {
      const error = err as Error;
      if (error.message.includes('UNIQUE constraint failed')) {
        throw new DatabaseError(`Session already queued: ${sessionId}`);
      }
      if (error.message.includes('FOREIGN KEY constraint failed')) {
        throw new DatabaseError(`Session does not exist: ${sessionId}`);
      }
      throw new DatabaseError(`Failed to enqueue session: ${error.message}`);
    }
  }

  /** Remove and return the next session from the queue (highest priority, FIFO). */
  dequeue(): string | undefined {
    if (!this.stmtDequeue) {
      this.stmtDequeue = this.db.prepare(`
        SELECT session_id FROM work_queue
        ORDER BY priority DESC, queued_at ASC
        LIMIT 1
      `);
    }

    if (!this.stmtDeleteQueueItem) {
      this.stmtDeleteQueueItem = this.db.prepare('DELETE FROM work_queue WHERE session_id = ?');
    }

    // Use a transaction to atomically get and delete
    const dequeueTransaction = this.db.transaction(() => {
      const row = this.stmtDequeue!.get() as QueueRow | undefined;
      if (!row) {
        return undefined;
      }

      this.stmtDeleteQueueItem!.run(row.session_id);
      return row.session_id;
    });

    return dequeueTransaction();
  }

  getQueueDepth(): number {
    if (!this.stmtGetQueueDepth) {
      this.stmtGetQueueDepth = this.db.prepare('SELECT COUNT(*) as count FROM work_queue');
    }

    const row = this.stmtGetQueueDepth.get() as { count: number };
    return row.count;
  }

  isQueued(sessionId: string): boolean {
    return this.db.prepare('SELECT 1 FROM work_queue WHERE session_id = ?').get(sessionId) !== undefined;
  }

  getDatabase(): Database.Database { return this.db; }

  updateCallbackStatus(sessionId: string, success: boolean, attempts: number): boolean {
    const sql = `
      UPDATE sessions
      SET callback_success = @callback_success,
          callback_attempts = @callback_attempts,
          callback_last_attempt = @callback_last_attempt
      WHERE id = @id
    `;

    const result = this.db.prepare(sql).run({
      id: sessionId,
      callback_success: success ? 1 : 0,
      callback_attempts: attempts,
      callback_last_attempt: new Date().toISOString(),
    });

    return result.changes > 0;
  }

  updateSessionGitInfo(
    sessionId: string,
    gitInfo: {
      commit_sha?: string;
      branch?: string;
      project_branch?: string;
      files_changed?: number;
      insertions?: number;
      deletions?: number;
      diff?: string;
    }
  ): boolean {
    const fields: string[] = [];
    const params: Record<string, unknown> = { id: sessionId };

    if (gitInfo.commit_sha !== undefined) {
      fields.push('commit_sha = @commit_sha');
      params.commit_sha = gitInfo.commit_sha;
    }
    if (gitInfo.branch !== undefined) {
      fields.push('branch = @branch');
      params.branch = gitInfo.branch;
    }
    if (gitInfo.project_branch !== undefined) {
      fields.push('project_branch = @project_branch');
      params.project_branch = gitInfo.project_branch;
    }
    if (gitInfo.files_changed !== undefined) {
      fields.push('files_changed = @files_changed');
      params.files_changed = gitInfo.files_changed;
    }
    if (gitInfo.insertions !== undefined) {
      fields.push('insertions = @insertions');
      params.insertions = gitInfo.insertions;
    }
    if (gitInfo.deletions !== undefined) {
      fields.push('deletions = @deletions');
      params.deletions = gitInfo.deletions;
    }
    if (gitInfo.diff !== undefined) {
      fields.push('diff = @diff');
      params.diff = gitInfo.diff;
    }

    if (fields.length === 0) {
      return false; // Nothing to update
    }

    const sql = `UPDATE sessions SET ${fields.join(', ')} WHERE id = @id`;
    const result = this.db.prepare(sql).run(params);
    return result.changes > 0;
  }
}
