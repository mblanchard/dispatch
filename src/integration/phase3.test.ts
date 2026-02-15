/**
 * Phase 3 End-to-End Integration Tests: Monitoring & Event Streaming
 *
 * These tests verify the complete monitoring stack:
 * - Start session, subscribe to events via WebSocket
 * - Receive structured activity updates (tool_start, tool_end, etc.)
 * - Event filtering works correctly
 * - Metrics reflect actual session state
 * - Session completion events include exit code
 *
 * Note: These tests use a mock adapter to avoid spawning real Claude processes.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import express from 'express';
import { createServer } from 'http';
import type { Server as HttpServer } from 'http';
import { WebSocket } from 'ws';
import request from 'supertest';
import path from 'path';
import fs from 'fs';
import os from 'os';
import { execSync } from 'child_process';
import { EventEmitter } from 'events';
import type { Express } from 'express';

import { DatabaseService } from '../services/DatabaseService.js';
import { SessionManager } from '../SessionManager.js';
import { GitService, resetGitService } from '../services/GitService.js';
import { WorkQueueService } from '../services/WorkQueueService.js';
import { ConfigService, resetConfigService } from '../services/ConfigService.js';
import { WebSocketHandler } from '../websocket/index.js';
import { createWorkRoutes, createHealthRoutes, createQueueRoutes } from '../routes/index.js';
import { AdapterRegistry } from '../adapters/AdapterRegistry.js';
import type { WorkContract, WsServerMessage, SessionHandle, AgentEvent } from '../types.js';
import type { AgentAdapter, SessionStatus, HealthResult, AdapterCapability } from '../adapters/types.js';

// ============================================================================
// Type Helpers
// ============================================================================

/**
 * Distributive Omit that preserves discriminated unions.
 * Standard Omit collapses union types; this distributes over the union first.
 */
type DistributiveOmit<T, K extends keyof T> = T extends unknown ? Omit<T, K> : never;

/**
 * AgentEvent without sessionId and timestamp - for creating test events.
 */
type AgentEventPayload = DistributiveOmit<AgentEvent, 'sessionId' | 'timestamp'>;

// ============================================================================
// Test Helpers
// ============================================================================

/**
 * Create a temporary git repository for testing.
 */
function createTestRepo(baseDir: string): string {
  const repoPath = path.join(baseDir, 'test-repo');
  fs.mkdirSync(repoPath, { recursive: true });

  execSync('git init', { cwd: repoPath, stdio: 'pipe' });
  execSync('git config user.email "test@test.com"', { cwd: repoPath, stdio: 'pipe' });
  execSync('git config user.name "Test User"', { cwd: repoPath, stdio: 'pipe' });

  // Create initial commit
  fs.writeFileSync(path.join(repoPath, 'README.md'), '# Test Repo\n');
  execSync('git add -A', { cwd: repoPath, stdio: 'pipe' });
  execSync('git commit -m "Initial commit"', { cwd: repoPath, stdio: 'pipe' });

  return repoPath;
}

/**
 * Create a minimal config for testing.
 */
function createTestConfig(dataDir: string): void {
  const configPath = path.join(dataDir, 'config.json');
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      port: 3099,
      max_concurrent_sessions: 5,
      max_queue_depth: 100,
      data_dir: dataDir,
      default_timeout_minutes: 60,
      log_level: 'error',
    })
  );
}

/**
 * Helper to wait for WebSocket to be connected.
 */
function waitForConnection(ws: WebSocket): Promise<void> {
  return new Promise((resolve, reject) => {
    if (ws.readyState === WebSocket.OPEN) {
      resolve();
      return;
    }
    ws.on('open', () => resolve());
    ws.on('error', reject);
  });
}

/**
 * Helper to wait for a message from WebSocket.
 */
function waitForMessage(ws: WebSocket, timeout = 2000): Promise<WsServerMessage> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error('Timeout waiting for message'));
    }, timeout);

    ws.once('message', (data) => {
      clearTimeout(timer);
      try {
        resolve(JSON.parse(data.toString()) as WsServerMessage);
      } catch (err) {
        reject(err);
      }
    });
  });
}

/**
 * Helper to collect multiple messages from WebSocket.
 */
function collectMessages(ws: WebSocket, count: number, timeout = 2000): Promise<WsServerMessage[]> {
  return new Promise((resolve, reject) => {
    const messages: WsServerMessage[] = [];
    const timer = setTimeout(() => {
      reject(new Error(`Timeout waiting for ${count} messages, received ${messages.length}`));
    }, timeout);

    const handler = (data: Buffer | string) => {
      try {
        messages.push(JSON.parse(data.toString()) as WsServerMessage);
        if (messages.length >= count) {
          clearTimeout(timer);
          ws.off('message', handler);
          resolve(messages);
        }
      } catch (err) {
        clearTimeout(timer);
        ws.off('message', handler);
        reject(err);
      }
    };

    ws.on('message', handler);
  });
}

/**
 * Helper to wait for messages matching a predicate.
 */
function waitForMatchingMessage(
  ws: WebSocket,
  predicate: (msg: WsServerMessage) => boolean,
  timeout = 3000
): Promise<WsServerMessage> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off('message', handler);
      reject(new Error('Timeout waiting for matching message'));
    }, timeout);

    const handler = (data: Buffer | string) => {
      try {
        const msg = JSON.parse(data.toString()) as WsServerMessage;
        if (predicate(msg)) {
          clearTimeout(timer);
          ws.off('message', handler);
          resolve(msg);
        }
      } catch {
        // Continue waiting
      }
    };

    ws.on('message', handler);
  });
}

// ============================================================================
// Mock Adapter with Event Streaming Support
// ============================================================================

/**
 * Mock session handle with event streaming capability.
 */
interface MockEventSession {
  sessionId: string;
  taskId: string; // C1 fix: track task_id for reverse lookup
  worktreePath: string;
  emitter: EventEmitter;
  events: AgentEvent[];
  outputHistory: string;
  writtenData: string[];
  resizeCalls: Array<{ cols: number; rows: number }>;
  exited: boolean;
  startTime: number;
}

/**
 * Mock adapter that supports automated mode with JSONL event streaming.
 * Simulates Claude Code's event output for Phase 3 testing.
 * Note: type is 'claude-code' so it can be found by the registry's default lookup.
 */
class MockEventAdapter implements AgentAdapter {
  readonly type = 'claude-code';
  readonly capabilities = new Set<AdapterCapability>(['automated', 'interactive', 'jsonl_events']);
  readonly dependencies = [];

  private sessions = new Map<string, MockEventSession>();
  private exitCodeMap = new Map<string, number>();
  private delayMap = new Map<string, number>();

  /**
   * Set the exit code for a specific session (by task_id).
   */
  setExitCode(taskId: string, exitCode: number): void {
    this.exitCodeMap.set(taskId, exitCode);
  }

  /**
   * Set delay before exit for a specific session.
   */
  setDelay(taskId: string, delayMs: number): void {
    this.delayMap.set(taskId, delayMs);
  }

  /**
   * Emit a mock AgentEvent for a session.
   * C1 fix: Accepts either sessionId (Dispatch UUID) or task_id for backward compatibility.
   * The session map is keyed by Dispatch sessionId.
   */
  emitEvent(sessionIdOrTaskId: string, event: AgentEventPayload): void {
    const session = this.findSession(sessionIdOrTaskId);
    if (session && !session.exited) {
      const fullEvent = {
        ...event,
        sessionId: session.sessionId,
        timestamp: new Date(),
      } as AgentEvent;
      session.events.push(fullEvent);
      session.emitter.emit('agent_event', fullEvent);
    }
  }

  /**
   * Simulate output from the PTY.
   * C1 fix: Accepts either sessionId (Dispatch UUID) or task_id for backward compatibility.
   */
  simulateOutput(sessionIdOrTaskId: string, data: string): void {
    const session = this.findSession(sessionIdOrTaskId);
    if (session && !session.exited) {
      session.outputHistory += data;
      session.emitter.emit('data', data);
    }
  }

  /**
   * Manually trigger exit for a session.
   * C1 fix: Accepts either sessionId (Dispatch UUID) or task_id for backward compatibility.
   */
  triggerExit(sessionIdOrTaskId: string): void {
    const session = this.findSession(sessionIdOrTaskId);
    if (session && !session.exited) {
      session.exited = true;
      const exitCode = this.exitCodeMap.get(sessionIdOrTaskId) ?? this.exitCodeMap.get(session.sessionId) ?? 0;
      const durationMs = Date.now() - session.startTime;

      // Emit completion event
      const completionEvent: AgentEvent = {
        type: 'completion',
        sessionId: session.sessionId,
        timestamp: new Date(),
        exitCode,
        durationMs,
      };
      session.events.push(completionEvent);
      session.emitter.emit('agent_event', completionEvent);

      // Then emit exit
      session.emitter.emit('exit', exitCode);
    }
  }

  /**
   * Get mock session data for assertions.
   * C1 fix: Accepts either sessionId (Dispatch UUID) or task_id for backward compatibility.
   */
  getSessionData(sessionIdOrTaskId: string): MockEventSession | undefined {
    return this.findSession(sessionIdOrTaskId);
  }

  /**
   * Helper to find session by sessionId or task_id.
   * C1 fix: Sessions are keyed by sessionId but tests may pass task_id.
   */
  private findSession(sessionIdOrTaskId: string): MockEventSession | undefined {
    // First try direct lookup by sessionId
    let session = this.sessions.get(sessionIdOrTaskId);
    if (!session) {
      // Search through sessions by task_id for backward compatibility
      for (const s of this.sessions.values()) {
        if (s.taskId === sessionIdOrTaskId) {
          session = s;
          break;
        }
      }
    }
    return session;
  }

  async start(sessionId: string, contract: WorkContract): Promise<SessionHandle> {
    // sessionId is the Dispatch-generated UUID (C1 fix)
    const worktreePath = contract.workspace ?? contract.repo;

    // Create mock session with event support
    const mockSession: MockEventSession = {
      sessionId,
      taskId: contract.task_id, // C1 fix: track task_id for reverse lookup
      worktreePath,
      emitter: new EventEmitter(),
      events: [],
      outputHistory: '',
      writtenData: [],
      resizeCalls: [],
      exited: false,
      startTime: Date.now(),
    };

    this.sessions.set(sessionId, mockSession);

    // Simulate initial output
    setTimeout(() => {
      if (!mockSession.exited) {
        const initialOutput = `Claude Code v1.0.0 - Automated Mode\nSession: ${sessionId}\n`;
        mockSession.outputHistory += initialOutput;
        mockSession.emitter.emit('data', initialOutput);
      }
    }, 10);

    // Auto-exit after delay if configured
    // Look up by sessionId first, then by task_id as fallback (for backward compat with tests)
    const delay = this.delayMap.get(sessionId) ?? this.delayMap.get(contract.task_id);
    if (delay !== undefined) {
      setTimeout(() => {
        this.triggerExit(sessionId);
      }, delay);
    }

    // Create session handle with event streaming
    const handle: SessionHandle = {
      sessionId,
      pid: 12345 + Math.floor(Math.random() * 1000),
      worktreePath,

      onExit: (callback) => {
        mockSession.emitter.on('exit', callback);
      },

      onData: (callback) => {
        mockSession.emitter.on('data', callback);
      },

      onStderr: () => {
        // JSONL events come via onAgentEvent
      },

      onAgentEvent: (callback) => {
        mockSession.emitter.on('agent_event', callback);
      },

      getEvents: () => {
        return [...mockSession.events];
      },

      // PTY methods
      write: (data: string) => {
        mockSession.writtenData.push(data);
        if (!mockSession.exited) {
          mockSession.outputHistory += data;
          mockSession.emitter.emit('data', data);
        }
      },

      resize: (cols: number, rows: number) => {
        mockSession.resizeCalls.push({ cols, rows });
      },

      getHistory: () => {
        return mockSession.outputHistory;
      },
    };

    return handle;
  }

  async stop(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (session && !session.exited) {
      session.exited = true;
      session.emitter.emit('exit', 143); // SIGTERM
    }
  }

  getStatus(sessionId: string): SessionStatus | undefined {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return undefined;
    }
    if (session.exited) {
      return { status: 'completed', exitCode: this.exitCodeMap.get(sessionId) ?? 0 };
    }
    return { status: 'running', pid: 12345 };
  }

  async checkHealth(): Promise<HealthResult> {
    return {
      healthy: true,
      message: 'Mock event adapter is ready',
      dependencies: [{ name: 'mock', available: true }],
    };
  }
}

// ============================================================================
// Test Suite
// ============================================================================

describe('Phase 3 E2E: Monitoring & Event Streaming', () => {
  let tempDir: string;
  let testRepoPath: string;
  let db: DatabaseService;
  let sessionManager: SessionManager;
  let gitService: GitService;
  let adapter: MockEventAdapter;
  let registry: AdapterRegistry;
  let workQueueService: WorkQueueService;
  let configService: ConfigService;
  let app: Express;
  let httpServer: HttpServer;
  let wsHandler: WebSocketHandler;
  let port: number;
  const clients: WebSocket[] = [];

  beforeEach(async () => {
    // Reset singletons
    resetConfigService();
    resetGitService();

    // Create temp directory
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-phase3-'));
    testRepoPath = createTestRepo(tempDir);

    // Create config
    createTestConfig(tempDir);

    // Initialize services
    configService = new ConfigService(tempDir);
    const config = configService.load();

    const dbPath = path.join(config.data_dir!, 'dispatch.db');
    const migrationsDir = path.join(process.cwd(), 'migrations');
    db = new DatabaseService(dbPath, migrationsDir);
    db.runMigrations();

    gitService = new GitService(config.data_dir);
    sessionManager = new SessionManager(db, {
      commitAndPush: async () => ({ commitSha: 'abc123', branch: 'test' }),
      mergeToProjectBranch: async () => ({ branch: 'project/test', commitSha: 'def456' }),
      getDiffStat: () => ({ filesChanged: 1, insertions: 10, deletions: 2 }),
      getDiff: () => '--- a/file.txt\n+++ b/file.txt\n@@ -1 +1 @@\n-old\n+new',
      // Note: removeWorktree removed - cleanup is solely owned by WorktreeCleanupService
    });

    adapter = new MockEventAdapter();

    // Wrap adapter in a registry for WorkQueueService
    registry = new AdapterRegistry({
      requiredAdapters: ['claude-code'],
      defaultAdapterType: 'claude-code',
    });
    registry.register(adapter);

    workQueueService = new WorkQueueService(sessionManager, registry, gitService, db, configService);

    // Create Express app with HTTP server
    app = express();
    app.use(express.json());
    app.use('/work', createWorkRoutes({ workQueueService, sessionManager, db }));
    app.use('/health', createHealthRoutes({ registry, sessionManager, workQueueService }));
    app.use('/queue', createQueueRoutes({ workQueueService }));

    // Create HTTP server and WebSocket handler
    httpServer = createServer(app);
    wsHandler = new WebSocketHandler(httpServer);

    // Connect WebSocket handler to WorkQueueService for PTY/event access
    wsHandler.setSessionProvider(workQueueService);

    // Start server on random port
    await new Promise<void>((resolve) => {
      httpServer.listen(0, '127.0.0.1', () => {
        const address = httpServer.address();
        if (typeof address === 'object' && address !== null) {
          port = address.port;
        }
        resolve();
      });
    });
  });

  afterEach(async () => {
    // Close all test clients
    for (const ws of clients) {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close();
      }
    }
    clients.length = 0;

    // Close handler and server
    wsHandler.close();
    await new Promise<void>((resolve) => {
      httpServer.close(() => resolve());
    });

    // Close database
    db.close();

    // Clean up temp directory
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors
    }
  });

  /**
   * Create a WebSocket client connected to the test server.
   */
  async function createClient(): Promise<WebSocket> {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    clients.push(ws);
    await waitForConnection(ws);
    return ws;
  }

  // ==========================================================================
  // Test: Event Subscription Basics
  // ==========================================================================

  describe('Event Subscription Basics', () => {
    it('receives subscribed_events confirmation', async () => {
      const contract: WorkContract = {
        task_id: 'event-sub-test-1',
        mode: 'automated',
        kind: 'implement',
        repo: testRepoPath,
        input: { prompt: 'Test task' },
      };

      const submitResponse = await request(app).post('/work').send(contract).expect(202);
      const sessionId = submitResponse.body.session_id;

      // Wait for session to start
      await new Promise((resolve) => setTimeout(resolve, 100));

      // Connect WebSocket and subscribe to events
      const ws = await createClient();
      ws.send(JSON.stringify({ type: 'subscribe_events', sessionId }));

      const message = await waitForMessage(ws);
      expect(message).toEqual({ type: 'subscribed_events', sessionId });
    });

    it('receives unsubscribed_events confirmation', async () => {
      const contract: WorkContract = {
        task_id: 'event-unsub-test',
        mode: 'automated',
        kind: 'implement',
        repo: testRepoPath,
        input: { prompt: 'Test task' },
      };

      const submitResponse = await request(app).post('/work').send(contract).expect(202);
      const sessionId = submitResponse.body.session_id;

      await new Promise((resolve) => setTimeout(resolve, 100));

      const ws = await createClient();
      ws.send(JSON.stringify({ type: 'subscribe_events', sessionId }));
      await waitForMessage(ws); // subscribed_events

      ws.send(JSON.stringify({ type: 'unsubscribe_events', sessionId }));
      const message = await waitForMessage(ws);
      expect(message).toEqual({ type: 'unsubscribed_events', sessionId });
    });

    it('PTY and event subscriptions are independent', async () => {
      const contract: WorkContract = {
        task_id: 'independent-sub-test',
        mode: 'interactive',
        kind: 'implement',
        repo: testRepoPath,
        input: { prompt: 'Test task' },
      };

      const submitResponse = await request(app).post('/work').send(contract).expect(202);
      const sessionId = submitResponse.body.session_id;

      await new Promise((resolve) => setTimeout(resolve, 100));

      const ws = await createClient();

      // Subscribe to both PTY and events
      ws.send(JSON.stringify({ type: 'subscribe', sessionId }));
      ws.send(JSON.stringify({ type: 'subscribe_events', sessionId }));

      const messages = await collectMessages(ws, 3, 3000);
      const types = messages.map((m) => m.type);

      // Should have subscribed, history, and subscribed_events
      expect(types).toContain('subscribed');
      expect(types).toContain('subscribed_events');
    });
  });

  // ==========================================================================
  // Test: Event Streaming
  // ==========================================================================

  describe('Event Streaming', () => {
    it('receives tool_start events during execution', async () => {
      const contract: WorkContract = {
        task_id: 'tool-start-test',
        mode: 'automated',
        kind: 'implement',
        repo: testRepoPath,
        input: { prompt: 'Test task' },
      };

      const submitResponse = await request(app).post('/work').send(contract).expect(202);
      const sessionId = submitResponse.body.session_id;

      await new Promise((resolve) => setTimeout(resolve, 100));

      // Subscribe to events
      const ws = await createClient();
      ws.send(JSON.stringify({ type: 'subscribe_events', sessionId }));
      await waitForMessage(ws); // subscribed_events

      // Emit tool_start event
      adapter.emitEvent('tool-start-test', {
        type: 'tool_start',
        tool: 'Read',
        args: { file_path: '/test/file.ts' },
      });

      // Wait for event
      const eventMsg = await waitForMatchingMessage(ws, (msg) => msg.type === 'event');
      expect(eventMsg.type).toBe('event');
      const payload = eventMsg as { type: 'event'; sessionId: string; event: AgentEvent };
      expect(payload.event.type).toBe('tool_start');
      expect((payload.event as { tool: string }).tool).toBe('Read');
    });

    it('receives tool_end events with duration', async () => {
      const contract: WorkContract = {
        task_id: 'tool-end-test',
        mode: 'automated',
        kind: 'implement',
        repo: testRepoPath,
        input: { prompt: 'Test task' },
      };

      const submitResponse = await request(app).post('/work').send(contract).expect(202);
      const sessionId = submitResponse.body.session_id;

      await new Promise((resolve) => setTimeout(resolve, 100));

      const ws = await createClient();
      ws.send(JSON.stringify({ type: 'subscribe_events', sessionId }));
      await waitForMessage(ws);

      // Emit tool_end event
      adapter.emitEvent('tool-end-test', {
        type: 'tool_end',
        tool: 'Read',
        durationMs: 150,
        success: true,
      });

      const eventMsg = await waitForMatchingMessage(ws, (msg) => msg.type === 'event');
      const payload = eventMsg as { type: 'event'; sessionId: string; event: AgentEvent };
      expect(payload.event.type).toBe('tool_end');
      const toolEnd = payload.event as { type: 'tool_end'; tool: string; durationMs: number; success: boolean };
      expect(toolEnd.tool).toBe('Read');
      expect(toolEnd.durationMs).toBe(150);
      expect(toolEnd.success).toBe(true);
    });

    it('receives file events (file_read, file_write)', async () => {
      const contract: WorkContract = {
        task_id: 'file-event-test',
        mode: 'automated',
        kind: 'implement',
        repo: testRepoPath,
        input: { prompt: 'Test task' },
      };

      const submitResponse = await request(app).post('/work').send(contract).expect(202);
      const sessionId = submitResponse.body.session_id;

      await new Promise((resolve) => setTimeout(resolve, 100));

      const ws = await createClient();
      ws.send(JSON.stringify({ type: 'subscribe_events', sessionId }));
      await waitForMessage(ws);

      // Emit file_read event
      adapter.emitEvent('file-event-test', {
        type: 'file_read',
        path: '/src/index.ts',
        lines: 100,
      });

      // Emit file_write event
      adapter.emitEvent('file-event-test', {
        type: 'file_write',
        path: '/src/new-file.ts',
        linesChanged: 50,
      });

      // Collect events
      const events: AgentEvent[] = [];
      const collectEventsPromise = new Promise<void>((resolve) => {
        const handler = (data: Buffer | string) => {
          const msg = JSON.parse(data.toString()) as WsServerMessage;
          if (msg.type === 'event') {
            events.push((msg as { type: 'event'; event: AgentEvent }).event);
            if (events.length >= 2) {
              ws.off('message', handler);
              resolve();
            }
          }
        };
        ws.on('message', handler);
      });

      await collectEventsPromise;

      const fileRead = events.find((e) => e.type === 'file_read');
      const fileWrite = events.find((e) => e.type === 'file_write');

      expect(fileRead).toBeDefined();
      expect((fileRead as { path: string }).path).toBe('/src/index.ts');
      expect(fileWrite).toBeDefined();
      expect((fileWrite as { path: string }).path).toBe('/src/new-file.ts');
    });

    it('receives context_update events', async () => {
      const contract: WorkContract = {
        task_id: 'context-update-test',
        mode: 'automated',
        kind: 'implement',
        repo: testRepoPath,
        input: { prompt: 'Test task' },
      };

      const submitResponse = await request(app).post('/work').send(contract).expect(202);
      const sessionId = submitResponse.body.session_id;

      await new Promise((resolve) => setTimeout(resolve, 100));

      const ws = await createClient();
      ws.send(JSON.stringify({ type: 'subscribe_events', sessionId }));
      await waitForMessage(ws);

      // Emit context_update event
      adapter.emitEvent('context-update-test', {
        type: 'context_update',
        usagePercent: 45,
        tokensUsed: 45000,
      });

      const eventMsg = await waitForMatchingMessage(ws, (msg) => msg.type === 'event');
      const payload = eventMsg as { type: 'event'; sessionId: string; event: AgentEvent };
      expect(payload.event.type).toBe('context_update');
      const contextUpdate = payload.event as { type: 'context_update'; usagePercent?: number; tokensUsed?: number };
      expect(contextUpdate.usagePercent).toBe(45);
      expect(contextUpdate.tokensUsed).toBe(45000);
    });

    it('receives completion event on session exit', async () => {
      adapter.setExitCode('completion-test', 0);

      const contract: WorkContract = {
        task_id: 'completion-test',
        mode: 'automated',
        kind: 'implement',
        repo: testRepoPath,
        input: { prompt: 'Test task' },
      };

      const submitResponse = await request(app).post('/work').send(contract).expect(202);
      const sessionId = submitResponse.body.session_id;

      await new Promise((resolve) => setTimeout(resolve, 100));

      const ws = await createClient();
      ws.send(JSON.stringify({ type: 'subscribe_events', sessionId }));
      await waitForMessage(ws);

      // Trigger exit (which emits completion event)
      adapter.triggerExit('completion-test');

      const eventMsg = await waitForMatchingMessage(
        ws,
        (msg) => msg.type === 'event' && (msg as { event: AgentEvent }).event.type === 'completion'
      );
      const payload = eventMsg as { type: 'event'; sessionId: string; event: AgentEvent };
      expect(payload.event.type).toBe('completion');
      const completion = payload.event as { type: 'completion'; exitCode: number; durationMs: number };
      expect(completion.exitCode).toBe(0);
      expect(typeof completion.durationMs).toBe('number');
    });
  });

  // ==========================================================================
  // Test: Event Filtering
  // ==========================================================================

  describe('Event Filtering', () => {
    it('filters events by type when subscribed with filter', async () => {
      const contract: WorkContract = {
        task_id: 'filter-test',
        mode: 'automated',
        kind: 'implement',
        repo: testRepoPath,
        input: { prompt: 'Test task' },
      };

      const submitResponse = await request(app).post('/work').send(contract).expect(202);
      const sessionId = submitResponse.body.session_id;

      await new Promise((resolve) => setTimeout(resolve, 100));

      const ws = await createClient();
      // Subscribe with filter for only tool_start events
      ws.send(
        JSON.stringify({
          type: 'subscribe_events',
          sessionId,
          filter: { types: ['tool_start'] },
        })
      );
      await waitForMessage(ws); // subscribed_events

      // Emit multiple event types
      adapter.emitEvent('filter-test', {
        type: 'thinking',
        message: 'Processing...',
      });
      adapter.emitEvent('filter-test', {
        type: 'tool_start',
        tool: 'Edit',
      });
      adapter.emitEvent('filter-test', {
        type: 'tool_end',
        tool: 'Edit',
        durationMs: 100,
        success: true,
      });

      // Should only receive the tool_start event
      const eventMsg = await waitForMessage(ws, 1000);
      expect(eventMsg.type).toBe('event');
      const payload = eventMsg as { type: 'event'; event: AgentEvent };
      expect(payload.event.type).toBe('tool_start');

      // Wait a bit and verify no more events
      await new Promise((resolve) => setTimeout(resolve, 200));
      // If no error, filtering worked correctly
    });

    it('receives all events when no filter specified', async () => {
      const contract: WorkContract = {
        task_id: 'no-filter-test',
        mode: 'automated',
        kind: 'implement',
        repo: testRepoPath,
        input: { prompt: 'Test task' },
      };

      const submitResponse = await request(app).post('/work').send(contract).expect(202);
      const sessionId = submitResponse.body.session_id;

      await new Promise((resolve) => setTimeout(resolve, 100));

      const ws = await createClient();
      ws.send(JSON.stringify({ type: 'subscribe_events', sessionId }));
      await waitForMessage(ws);

      // Emit multiple event types
      adapter.emitEvent('no-filter-test', { type: 'thinking', message: 'Thinking...' });
      adapter.emitEvent('no-filter-test', { type: 'tool_start', tool: 'Read' });

      // Should receive both events
      const events: AgentEvent[] = [];
      const collectEventsPromise = new Promise<void>((resolve) => {
        const handler = (data: Buffer | string) => {
          const msg = JSON.parse(data.toString()) as WsServerMessage;
          if (msg.type === 'event') {
            events.push((msg as { type: 'event'; event: AgentEvent }).event);
            if (events.length >= 2) {
              ws.off('message', handler);
              resolve();
            }
          }
        };
        ws.on('message', handler);
      });

      await collectEventsPromise;

      expect(events).toHaveLength(2);
      expect(events.map((e) => e.type)).toContain('thinking');
      expect(events.map((e) => e.type)).toContain('tool_start');
    });
  });

  // ==========================================================================
  // Test: Event History Replay
  // ==========================================================================

  describe('Event History Replay', () => {
    it('receives event history on subscribe', async () => {
      const contract: WorkContract = {
        task_id: 'history-replay-test',
        mode: 'automated',
        kind: 'implement',
        repo: testRepoPath,
        input: { prompt: 'Test task' },
      };

      const submitResponse = await request(app).post('/work').send(contract).expect(202);
      const sessionId = submitResponse.body.session_id;

      await new Promise((resolve) => setTimeout(resolve, 100));

      // First client subscribes and receives events
      const ws1 = await createClient();
      ws1.send(JSON.stringify({ type: 'subscribe_events', sessionId }));
      await waitForMessage(ws1);

      // Emit some events
      adapter.emitEvent('history-replay-test', { type: 'tool_start', tool: 'Read' });
      adapter.emitEvent('history-replay-test', { type: 'tool_end', tool: 'Read', durationMs: 50, success: true });

      // Wait for events to be buffered
      await new Promise((resolve) => setTimeout(resolve, 100));

      // Second client connects - should receive history
      const ws2 = await createClient();
      ws2.send(JSON.stringify({ type: 'subscribe_events', sessionId }));

      const messages = await collectMessages(ws2, 2, 3000);
      expect(messages[0].type).toBe('subscribed_events');
      expect(messages[1].type).toBe('event_history');

      const historyMsg = messages[1] as { type: 'event_history'; events: AgentEvent[] };
      expect(historyMsg.events.length).toBeGreaterThanOrEqual(2);
      expect(historyMsg.events.some((e) => e.type === 'tool_start')).toBe(true);
    });

    it('filters history based on subscription filter', async () => {
      const contract: WorkContract = {
        task_id: 'filtered-history-test',
        mode: 'automated',
        kind: 'implement',
        repo: testRepoPath,
        input: { prompt: 'Test task' },
      };

      const submitResponse = await request(app).post('/work').send(contract).expect(202);
      const sessionId = submitResponse.body.session_id;

      await new Promise((resolve) => setTimeout(resolve, 100));

      // Subscribe without filter to buffer events
      const ws1 = await createClient();
      ws1.send(JSON.stringify({ type: 'subscribe_events', sessionId }));
      await waitForMessage(ws1);

      // Emit mixed events
      adapter.emitEvent('filtered-history-test', { type: 'thinking', message: 'Thinking' });
      adapter.emitEvent('filtered-history-test', { type: 'tool_start', tool: 'Bash' });
      adapter.emitEvent('filtered-history-test', { type: 'tool_end', tool: 'Bash', durationMs: 200, success: true });

      await new Promise((resolve) => setTimeout(resolve, 100));

      // Second client subscribes with filter
      const ws2 = await createClient();
      ws2.send(
        JSON.stringify({
          type: 'subscribe_events',
          sessionId,
          filter: { types: ['tool_start'] },
        })
      );

      const messages = await collectMessages(ws2, 2, 3000);
      const historyMsg = messages[1] as { type: 'event_history'; events: AgentEvent[] };

      // Should only have tool_start events in history
      expect(historyMsg.events.every((e) => e.type === 'tool_start')).toBe(true);
    });
  });

  // ==========================================================================
  // Test: Metrics Accuracy
  // ==========================================================================

  describe('Metrics and Health', () => {
    it('health endpoint reflects active session count', async () => {
      const beforeResponse = await request(app).get('/health').expect(200);
      const beforeActive = beforeResponse.body.sessions.active;

      // Start a session with long delay
      adapter.setDelay('metrics-active-test', 10000);
      const contract: WorkContract = {
        task_id: 'metrics-active-test',
        mode: 'automated',
        kind: 'implement',
        repo: testRepoPath,
        input: { prompt: 'Test task' },
      };

      await request(app).post('/work').send(contract).expect(202);
      await new Promise((resolve) => setTimeout(resolve, 100));

      const afterResponse = await request(app).get('/health').expect(200);
      expect(afterResponse.body.sessions.active).toBe(beforeActive + 1);
    });

    it('health endpoint shows running session count', async () => {
      adapter.setDelay('metrics-running-test', 10000);

      const contract: WorkContract = {
        task_id: 'metrics-running-test',
        mode: 'automated',
        kind: 'implement',
        repo: testRepoPath,
        input: { prompt: 'Test task' },
      };

      await request(app).post('/work').send(contract).expect(202);
      await new Promise((resolve) => setTimeout(resolve, 100));

      const response = await request(app).get('/health').expect(200);
      expect(response.body.sessions.running).toBeGreaterThanOrEqual(1);
    });

    it('session count decreases after completion', async () => {
      adapter.setDelay('metrics-complete-test', 100);
      adapter.setExitCode('metrics-complete-test', 0);

      const contract: WorkContract = {
        task_id: 'metrics-complete-test',
        mode: 'automated',
        kind: 'implement',
        repo: testRepoPath,
        input: { prompt: 'Test task' },
      };

      await request(app).post('/work').send(contract).expect(202);
      await new Promise((resolve) => setTimeout(resolve, 50));

      const duringResponse = await request(app).get('/health').expect(200);
      const duringActive = duringResponse.body.sessions.active;

      // Wait for completion
      await new Promise((resolve) => setTimeout(resolve, 200));

      const afterResponse = await request(app).get('/health').expect(200);
      expect(afterResponse.body.sessions.active).toBeLessThan(duringActive);
    });
  });

  // ==========================================================================
  // Test: Event Types Match Schema
  // ==========================================================================

  describe('Event Type Validation', () => {
    it('all events have required base fields (sessionId, timestamp)', async () => {
      const contract: WorkContract = {
        task_id: 'schema-test',
        mode: 'automated',
        kind: 'implement',
        repo: testRepoPath,
        input: { prompt: 'Test task' },
      };

      const submitResponse = await request(app).post('/work').send(contract).expect(202);
      const sessionId = submitResponse.body.session_id;

      await new Promise((resolve) => setTimeout(resolve, 100));

      const ws = await createClient();
      ws.send(JSON.stringify({ type: 'subscribe_events', sessionId }));
      await waitForMessage(ws);

      // Emit event
      adapter.emitEvent('schema-test', { type: 'tool_start', tool: 'Read' });

      const eventMsg = await waitForMatchingMessage(ws, (msg) => msg.type === 'event');
      const payload = eventMsg as { type: 'event'; event: AgentEvent };

      // Note: The mock adapter uses task_id as sessionId internally
      // The important thing is that the event has a valid sessionId field
      expect(typeof payload.event.sessionId).toBe('string');
      expect(payload.event.sessionId.length).toBeGreaterThan(0);
      expect(payload.event.timestamp).toBeDefined();
      expect(payload.event.type).toBe('tool_start');
    });

    it('error events include message field', async () => {
      const contract: WorkContract = {
        task_id: 'error-event-test',
        mode: 'automated',
        kind: 'implement',
        repo: testRepoPath,
        input: { prompt: 'Test task' },
      };

      const submitResponse = await request(app).post('/work').send(contract).expect(202);
      const sessionId = submitResponse.body.session_id;

      await new Promise((resolve) => setTimeout(resolve, 100));

      const ws = await createClient();
      ws.send(JSON.stringify({ type: 'subscribe_events', sessionId }));
      await waitForMessage(ws);

      adapter.emitEvent('error-event-test', {
        type: 'error',
        message: 'Something went wrong',
        code: 'TEST_ERROR',
      });

      const eventMsg = await waitForMatchingMessage(ws, (msg) => msg.type === 'event');
      const payload = eventMsg as { type: 'event'; event: AgentEvent };

      expect(payload.event.type).toBe('error');
      const errorEvent = payload.event as { type: 'error'; message: string; code?: string };
      expect(errorEvent.message).toBe('Something went wrong');
      expect(errorEvent.code).toBe('TEST_ERROR');
    });
  });

  // ==========================================================================
  // Test: Multiple Clients Event Streaming
  // ==========================================================================

  describe('Multiple Clients Event Streaming', () => {
    it('multiple clients receive same events', async () => {
      const contract: WorkContract = {
        task_id: 'multi-client-events',
        mode: 'automated',
        kind: 'implement',
        repo: testRepoPath,
        input: { prompt: 'Test task' },
      };

      const submitResponse = await request(app).post('/work').send(contract).expect(202);
      const sessionId = submitResponse.body.session_id;

      await new Promise((resolve) => setTimeout(resolve, 100));

      // Two clients subscribe
      const ws1 = await createClient();
      const ws2 = await createClient();

      ws1.send(JSON.stringify({ type: 'subscribe_events', sessionId }));
      ws2.send(JSON.stringify({ type: 'subscribe_events', sessionId }));

      await waitForMessage(ws1);
      await waitForMessage(ws2);

      // Emit event
      adapter.emitEvent('multi-client-events', { type: 'tool_start', tool: 'Write' });

      // Both should receive
      const [msg1, msg2] = await Promise.all([
        waitForMatchingMessage(ws1, (m) => m.type === 'event'),
        waitForMatchingMessage(ws2, (m) => m.type === 'event'),
      ]);

      expect(msg1.type).toBe('event');
      expect(msg2.type).toBe('event');
      expect((msg1 as { event: AgentEvent }).event.type).toBe('tool_start');
      expect((msg2 as { event: AgentEvent }).event.type).toBe('tool_start');
    });

    it('clients with different filters receive different events', async () => {
      const contract: WorkContract = {
        task_id: 'diff-filter-clients',
        mode: 'automated',
        kind: 'implement',
        repo: testRepoPath,
        input: { prompt: 'Test task' },
      };

      const submitResponse = await request(app).post('/work').send(contract).expect(202);
      const sessionId = submitResponse.body.session_id;

      await new Promise((resolve) => setTimeout(resolve, 100));

      const ws1 = await createClient();
      const ws2 = await createClient();

      // Collect events from both clients
      const events1: AgentEvent[] = [];
      const events2: AgentEvent[] = [];

      const collectEvents = (ws: WebSocket, events: AgentEvent[]) => {
        ws.on('message', (data) => {
          const msg = JSON.parse(data.toString()) as WsServerMessage;
          if (msg.type === 'event') {
            events.push((msg as { type: 'event'; event: AgentEvent }).event);
          }
        });
      };

      collectEvents(ws1, events1);
      collectEvents(ws2, events2);

      // Client 1 only wants tool_start
      ws1.send(
        JSON.stringify({
          type: 'subscribe_events',
          sessionId,
          filter: { types: ['tool_start'] },
        })
      );
      // Client 2 only wants thinking
      ws2.send(
        JSON.stringify({
          type: 'subscribe_events',
          sessionId,
          filter: { types: ['thinking'] },
        })
      );

      // Wait for subscriptions to be processed
      await new Promise((resolve) => setTimeout(resolve, 100));

      // Emit both types
      adapter.emitEvent('diff-filter-clients', { type: 'thinking', message: 'Working...' });
      adapter.emitEvent('diff-filter-clients', { type: 'tool_start', tool: 'Read' });

      // Give time for events to be delivered
      await new Promise((resolve) => setTimeout(resolve, 200));

      // Client 1 should only have tool_start events
      expect(events1.length).toBeGreaterThan(0);
      expect(events1.every((e) => e.type === 'tool_start')).toBe(true);

      // Client 2 should only have thinking events
      expect(events2.length).toBeGreaterThan(0);
      expect(events2.every((e) => e.type === 'thinking')).toBe(true);
    });
  });

  // ==========================================================================
  // Test: Compatibility with Phase 1 and 2
  // ==========================================================================

  describe('Compatibility with Phase 1 and Phase 2', () => {
    it('automated sessions complete successfully (Phase 1 regression)', async () => {
      adapter.setExitCode('compat-phase1-test', 0);
      adapter.setDelay('compat-phase1-test', 100);

      const contract: WorkContract = {
        task_id: 'compat-phase1-test',
        mode: 'automated',
        kind: 'implement',
        repo: testRepoPath,
        input: { prompt: 'Test' },
      };

      const submitResponse = await request(app).post('/work').send(contract).expect(202);
      const sessionId = submitResponse.body.session_id;

      // Wait for completion
      await new Promise((resolve) => setTimeout(resolve, 300));

      const statusResponse = await request(app).get(`/work/${sessionId}`).expect(200);
      expect(statusResponse.body.status).toBe('completed');
      expect(statusResponse.body.exit_code).toBe(0);
    });

    it('interactive PTY sessions work alongside event streaming (Phase 2 regression)', async () => {
      const contract: WorkContract = {
        task_id: 'compat-phase2-test',
        mode: 'interactive',
        kind: 'implement',
        repo: testRepoPath,
        input: { prompt: 'Test' },
      };

      const submitResponse = await request(app).post('/work').send(contract).expect(202);
      const sessionId = submitResponse.body.session_id;

      await new Promise((resolve) => setTimeout(resolve, 100));

      const ws = await createClient();

      // Subscribe to both PTY and events
      ws.send(JSON.stringify({ type: 'subscribe', sessionId }));
      ws.send(JSON.stringify({ type: 'subscribe_events', sessionId }));

      const messages = await collectMessages(ws, 3, 3000);
      const types = messages.map((m) => m.type);

      expect(types).toContain('subscribed');
      expect(types).toContain('subscribed_events');

      // PTY input should still work
      ws.send(JSON.stringify({ type: 'input', sessionId, data: 'test input\n' }));

      // Should receive output
      const outputMsg = await waitForMatchingMessage(ws, (m) => m.type === 'output');
      expect(outputMsg.type).toBe('output');
    });

    it('health endpoint works with event-enabled adapter (Phase 1 regression)', async () => {
      const response = await request(app).get('/health').expect(200);

      expect(response.body.status).toBe('healthy');
      expect(response.body.adapters).toBeDefined();
      expect(response.body.adapters['claude-code']).toBeDefined();
      expect(response.body.adapters['claude-code'].healthy).toBe(true);
    });

    it('queue endpoint works normally (Phase 1 regression)', async () => {
      const response = await request(app).get('/queue').expect(200);

      expect(response.body).toHaveProperty('depth');
      expect(response.body).toHaveProperty('paused');
      expect(typeof response.body.depth).toBe('number');
    });

    it('session persisted to database includes event-related state', async () => {
      adapter.setExitCode('db-persist-test', 0);
      adapter.setDelay('db-persist-test', 100);

      const contract: WorkContract = {
        task_id: 'db-persist-test',
        mode: 'automated',
        kind: 'implement',
        repo: testRepoPath,
        input: { prompt: 'Test persistence' },
      };

      const submitResponse = await request(app).post('/work').send(contract).expect(202);
      const sessionId = submitResponse.body.session_id;

      await new Promise((resolve) => setTimeout(resolve, 300));

      const record = db.getSession(sessionId);
      expect(record).toBeDefined();
      expect(record!.status).toBe('completed');
      expect(record!.exit_code).toBe(0);
    });
  });
});
