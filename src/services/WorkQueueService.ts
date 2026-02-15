/**
 * Work queue service for managing task submission and processing.
 */

import { EventEmitter } from 'events';
import type { WorkContract, SessionInfo, AgentType } from '../types.js';
import type { SessionHandle } from '../adapters/types.js';
import type { AdapterRegistry } from '../adapters/AdapterRegistry.js';
import type { SessionManager } from '../SessionManager.js';
import type { DatabaseService } from './DatabaseService.js';
import type { ConfigService } from './ConfigService.js';
import type { GitService } from './GitService.js';
import { safeParseWorkContract } from '../schemas.js';

export class QueueFullError extends Error {
  constructor(message: string) { super(message); this.name = 'QueueFullError'; }
}

export class ValidationError extends Error {
  readonly issues: string[];
  constructor(message: string, issues: string[]) {
    super(message); this.name = 'ValidationError'; this.issues = issues;
  }
}

export class AdapterError extends Error {
  constructor(message: string) { super(message); this.name = 'AdapterError'; }
}

export interface QueueStatus {
  depth: number;
  activeCount: number;
  maxConcurrent: number;
  pending: SessionInfo[];
  paused: boolean;
}

export interface WorkQueueEvents {
  workSubmitted: [sessionInfo: SessionInfo];
  workStarted: [sessionInfo: SessionInfo];
  workCancelled: [sessionId: string];
  queueFull: [depth: number];
  processingError: [sessionId: string, error: Error];
}

/** Work queue service with persistence and concurrency control. */
export class WorkQueueService extends EventEmitter {
  private paused = false;
  private processing = false;
  private activeHandles = new Map<string, SessionHandle>();
  /** Track which adapter type was used for each session (for stop operations) */
  private sessionAdapterTypes = new Map<string, AgentType>();
  private static readonly STDERR_TAIL_LIMIT = 4000;

  constructor(
    private sessionManager: SessionManager,
    private registry: AdapterRegistry,
    private gitService: GitService,
    private db: DatabaseService,
    private config: ConfigService
  ) {
    super();

    // Auto-process queue when a session completes
    this.sessionManager.on('sessionCompleted', () => {
      this.processQueue();
    });

    this.sessionManager.on('sessionFailed', () => {
      this.processQueue();
    });
  }

  /** Submit a work contract to the queue. Validates, creates session, enqueues. */
  async submit(contract: WorkContract): Promise<{ sessionId: string }> {
    // Validate the contract
    const result = safeParseWorkContract(contract);
    if (!result.success) {
      const issues = result.error.issues.map((i) => i.message);
      throw new ValidationError('Invalid work contract', issues);
    }
    const validatedContract = result.data;

    // Validate repo path early so POST /work fails fast for invalid repositories
    const repoValidation = this.gitService.validateRepository(validatedContract.repo);
    if (!repoValidation.success) {
      throw new ValidationError('Invalid work contract', [repoValidation.error ?? 'Invalid repository']);
    }

    // Validate adapter exists and has required capability (fail fast)
    const agentType: AgentType = validatedContract.agent_type ?? 'claude-code';
    const adapter = this.registry.get(agentType);

    if (!adapter) {
      throw new AdapterError(`Unknown agent type: ${agentType}`);
    }

    const validation = this.registry.validateCapability(agentType, contract.mode);
    if (!validation.valid) {
      throw new AdapterError(validation.error!);
    }

    // Check queue depth
    const { max_queue_depth } = this.config.load();
    const currentDepth = this.db.getQueueDepth();

    if (currentDepth >= max_queue_depth) {
      this.emit('queueFull', currentDepth);
      throw new QueueFullError(`Queue at capacity (${max_queue_depth})`);
    }

    // Create session via SessionManager
    const session = this.sessionManager.createSession(validatedContract);

    // Enqueue for processing
    this.db.enqueue(session.id);

    // Emit event
    this.emit('workSubmitted', session);

    // Trigger processing (non-blocking)
    setImmediate(() => this.processQueue());

    return { sessionId: session.id };
  }

  /** Cancel a queued or running session. */
  async cancel(sessionId: string): Promise<void> {
    const session = this.sessionManager.getSession(sessionId);
    if (!session) {
      return; // Session not found
    }

    if (session.status === 'queued') {
      // Remove from queue (if still there) and update session status
      // Database operations are synchronous
      try {
        // We need to manually remove from queue since dequeue gets next item
        // Use raw SQL to delete specific session
        const db = this.db.getDatabase();
        db.prepare('DELETE FROM work_queue WHERE session_id = ?').run(sessionId);
      } catch {
        // May not be in queue anymore
      }

      // Clean up adapter type tracking
      this.sessionAdapterTypes.delete(sessionId);

      await this.sessionManager.stopSession(sessionId);
      this.emit('workCancelled', sessionId);
    } else if (session.status === 'running') {
      // Stop the running session using the correct adapter
      const handle = this.activeHandles.get(sessionId);
      if (handle) {
        // IMPORTANT: Mark the session as cancelled BEFORE stopping the adapter.
        // This prevents the exit callback from marking it as 'failed'.
        // stopSession() is safe to call and will mark it as cancelled.
        await this.sessionManager.stopSession(sessionId);

        // Look up which adapter was used for this session
        const adapterType = this.sessionAdapterTypes.get(sessionId) ?? 'claude-code';
        const adapter = this.registry.get(adapterType);
        if (adapter) {
          // The exit callback will fire but handleSessionExit will fail to find
          // the session (since stopSession removed it) and silently ignore.
          await adapter.stop(sessionId, true);
        }
        this.activeHandles.delete(sessionId);
        this.sessionAdapterTypes.delete(sessionId);
      }
      this.emit('workCancelled', sessionId);
    }
  }

  /** Pause queue processing. Running sessions continue, but no new sessions start. */
  pause(): void { this.paused = true; }

  /** Resume queue processing and trigger immediate processing. */
  resume(): void { this.paused = false; this.processQueue(); }

  isPaused(): boolean { return this.paused; }

  getQueueStatus(): QueueStatus {
    const { max_concurrent_sessions } = this.config.load();
    const activeSessions = this.sessionManager.getActiveSessions();
    const runningCount = activeSessions.filter((s) => s.status === 'running').length;
    const pending = activeSessions.filter((s) => s.status === 'queued');

    return {
      depth: this.db.getQueueDepth(),
      activeCount: runningCount,
      maxConcurrent: max_concurrent_sessions,
      pending,
      paused: this.paused,
    };
  }

  /** Get a session handle for PTY operations. */
  getSessionHandle(sessionId: string): SessionHandle | undefined {
    return this.activeHandles.get(sessionId);
  }

  /** Process the queue, starting sessions up to capacity. */
  async processQueue(): Promise<void> {
    if (this.paused) {
      return;
    }

    // Prevent concurrent processing
    if (this.processing) {
      return;
    }

    this.processing = true;

    try {
      await this.doProcessQueue();
    } finally {
      this.processing = false;
    }
  }

  private async doProcessQueue(): Promise<void> {
    const { max_concurrent_sessions } = this.config.load();

    while (true) {
      if (this.paused) {
        break;
      }

      const runningCount = this.sessionManager.getRunningCount();

      // Check if we have capacity
      if (runningCount >= max_concurrent_sessions) {
        break; // At capacity
      }

      // Get active project IDs to exclude
      const activeProjectIds = this.getActiveProjectIds();

      // Dequeue next eligible item
      const sessionId = this.dequeueExcludingProjects(activeProjectIds);
      if (!sessionId) {
        break; // Queue empty or all items blocked by project
      }

      // Start the session
      try {
        await this.startSession(sessionId);
      } catch (error) {
        // Log error and continue processing
        this.emit(
          'processingError',
          sessionId,
          error instanceof Error ? error : new Error(String(error))
        );
        // Mark session as failed
        this.sessionManager.failSession(
          sessionId,
          `Failed to start: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    }
  }

  private dequeueExcludingProjects(excludeProjects: string[]): string | undefined {
    if (excludeProjects.length === 0) {
      // No exclusions, use standard dequeue
      return this.db.dequeue();
    }

    // Custom query to exclude projects
    const db = this.db.getDatabase();
    const placeholders = excludeProjects.map(() => '?').join(',');

    const row = db
      .prepare(
        `
        SELECT wq.session_id
        FROM work_queue wq
        JOIN sessions s ON wq.session_id = s.id
        WHERE (s.project_id IS NULL OR s.project_id NOT IN (${placeholders}))
        ORDER BY wq.priority DESC, wq.queued_at ASC
        LIMIT 1
      `
      )
      .get(...excludeProjects) as { session_id: string } | undefined;

    if (!row) {
      return undefined;
    }

    // Remove from queue
    db.prepare('DELETE FROM work_queue WHERE session_id = ?').run(row.session_id);

    return row.session_id;
  }

  private getActiveProjectIds(): string[] {
    return this.sessionManager
      .getActiveSessions()
      .filter((s) => s.status === 'running' && s.workContract.project_id)
      .map((s) => s.workContract.project_id!)
      .filter((id, index, arr) => arr.indexOf(id) === index); // Unique
  }

  private async startSession(sessionId: string): Promise<void> {
    const session = this.sessionManager.getSession(sessionId);
    if (!session) {
      throw new Error(`Session not found: ${sessionId}`);
    }

    const contract = session.workContract;

    // Get adapter based on agent_type (default to claude-code)
    const agentType: AgentType = contract.agent_type ?? 'claude-code';
    const adapter = this.registry.get(agentType);

    if (!adapter) {
      throw new AdapterError(`Unknown agent type: ${agentType}`);
    }

    // Validate capability before starting
    const validation = this.registry.validateCapability(agentType, contract.mode);
    if (!validation.valid) {
      throw new AdapterError(validation.error!);
    }

    // Create worktree for isolated execution
    const worktreeResult = this.gitService.createWorktree(contract.repo, sessionId, {
      projectId: contract.project_id,
    });

    if (!worktreeResult.success || !worktreeResult.worktreePath) {
      throw new Error(worktreeResult.error || 'Failed to create worktree');
    }

    // Update contract with worktree path for the adapter
    const contractWithWorkspace: WorkContract = {
      ...contract,
      workspace: worktreeResult.worktreePath,
    };

    // Start the agent with the selected adapter
    // Pass the Dispatch session UUID so the adapter keys by that ID (not task_id)
    const handle = await adapter.start(sessionId, contractWithWorkspace);
    let stderrTail = '';
    if (handle.onStderr) {
      handle.onStderr((data) => {
        stderrTail += data;
        if (stderrTail.length > WorkQueueService.STDERR_TAIL_LIMIT) {
          stderrTail = stderrTail.slice(-WorkQueueService.STDERR_TAIL_LIMIT);
        }
      });
    }

    // Track the handle and adapter type for cancellation
    this.activeHandles.set(sessionId, handle);
    this.sessionAdapterTypes.set(sessionId, agentType);

    // Update session manager with running state
    this.sessionManager.startSession(sessionId, handle.pid, worktreeResult.worktreePath);

    // Emit started event
    const updatedSession = this.sessionManager.getSession(sessionId);
    if (updatedSession) {
      this.emit('workStarted', updatedSession);
    }

    // Set up exit handler
    handle.onExit((exitCode) => {
      const detail = exitCode !== 0 ? this.summarizeStderr(stderrTail) : undefined;
      this.handleSessionExit(sessionId, exitCode, detail);
    });
  }

  private summarizeStderr(stderrTail: string): string | undefined {
    const trimmed = stderrTail.trim();
    if (!trimmed) {
      return undefined;
    }

    const lines = trimmed.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    if (lines.length === 0) {
      return undefined;
    }

    // Keep recent lines and de-noise warning spam from codex path-temp cleanup.
    const useful = lines.filter((line) => !line.startsWith('WARNING:'));
    const target = useful.length > 0 ? useful : lines;
    return target.slice(-4).join(' | ');
  }

  private async handleSessionExit(
    sessionId: string,
    exitCode: number,
    failureDetail?: string
  ): Promise<void> {
    // Remove from active handles and adapter type tracking
    this.activeHandles.delete(sessionId);
    this.sessionAdapterTypes.delete(sessionId);

    // Complete the session (SessionManager handles git workflow)
    try {
      await this.sessionManager.completeSession(sessionId, exitCode, failureDetail);
    } catch {
      // Session may have been cancelled or removed
    }

    // processQueue is triggered by sessionCompleted/sessionFailed events
  }
}
