/**
 * Phase 2 End-to-End Integration Tests
 *
 * These tests verify the complete interactive session flow:
 * - Create interactive session via REST
 * - Connect via WebSocket, see terminal output
 * - Send input, receive response
 * - Handle resize
 * - Reconnection receives history
 * - Multiple clients on same session
 * - Session persists after disconnect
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
import type { WorkContract, WsServerMessage, SessionHandle } from '../types.js';
import type { AgentAdapter, SessionStatus, HealthResult, AdapterCapability } from '../adapters/types.js';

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

// ============================================================================
// Mock Interactive Adapter
// ============================================================================

/**
 * Mock PTY-like handle that simulates interactive session behavior.
 */
interface MockPtyHandle {
  sessionId: string;
  taskId: string; // C1 fix: track task_id for reverse lookup
  worktreePath: string;
  emitter: EventEmitter;
  outputHistory: string;
  writtenData: string[];
  resizeCalls: Array<{ cols: number; rows: number }>;
  exited: boolean;
}

/**
 * Mock adapter that supports both automated and interactive modes.
 * Interactive mode simulates PTY behavior with bidirectional I/O.
 * Note: type is 'claude-code' so it can be found by the registry's default lookup.
 */
class MockInteractiveAdapter implements AgentAdapter {
  readonly type = 'claude-code';
  readonly capabilities = new Set<AdapterCapability>(['automated', 'interactive']);
  readonly dependencies = [];

  private sessions = new Map<string, MockPtyHandle>();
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
   * Simulate output from the PTY.
   * C1 fix: Accepts either sessionId or task_id.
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
   * C1 fix: Accepts either sessionId or task_id.
   */
  triggerExit(sessionIdOrTaskId: string): void {
    const session = this.findSession(sessionIdOrTaskId);
    if (session && !session.exited) {
      session.exited = true;
      // Look up exit code by: passed parameter, sessionId, or task_id
      const exitCode =
        this.exitCodeMap.get(sessionIdOrTaskId) ??
        this.exitCodeMap.get(session.sessionId) ??
        this.exitCodeMap.get(session.taskId) ??
        0;
      session.emitter.emit('exit', exitCode);
    }
  }

  /**
   * Get mock session data for assertions.
   * C1 fix: Accepts either sessionId or task_id.
   */
  getSessionData(sessionIdOrTaskId: string): MockPtyHandle | undefined {
    return this.findSession(sessionIdOrTaskId);
  }

  /**
   * Helper to find session by sessionId or task_id.
   * C1 fix: Sessions are keyed by sessionId but tests may pass task_id.
   */
  private findSession(sessionIdOrTaskId: string): MockPtyHandle | undefined {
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

    // Create mock PTY session
    const mockSession: MockPtyHandle = {
      sessionId,
      taskId: contract.task_id, // C1 fix: track task_id for reverse lookup
      worktreePath,
      emitter: new EventEmitter(),
      outputHistory: '',
      writtenData: [],
      resizeCalls: [],
      exited: false,
    };

    this.sessions.set(sessionId, mockSession);

    // Simulate initial output after a short delay
    setTimeout(() => {
      if (!mockSession.exited) {
        const initialOutput = `Claude Code v1.0.0 - Interactive Mode\nSession: ${sessionId}\n> `;
        mockSession.outputHistory += initialOutput;
        mockSession.emitter.emit('data', initialOutput);
      }
    }, 10);

    // Auto-exit after delay if configured (for automated mode compatibility)
    // Look up by sessionId first, then by task_id as fallback (for backward compat with tests)
    const delay = this.delayMap.get(sessionId) ?? this.delayMap.get(contract.task_id);
    if (delay !== undefined) {
      setTimeout(() => {
        this.triggerExit(sessionId);
      }, delay);
    }

    // Create session handle with PTY methods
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
        // PTY combines stdout/stderr
      },

      // PTY-specific methods for interactive mode
      write: (data: string) => {
        mockSession.writtenData.push(data);
        // Echo input back as output (simulating terminal)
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
      message: 'Mock interactive adapter is ready',
      dependencies: [{ name: 'mock', available: true }],
    };
  }
}

// ============================================================================
// Test Suite
// ============================================================================

describe('Phase 2 E2E: Interactive PTY Sessions', () => {
  let tempDir: string;
  let testRepoPath: string;
  let db: DatabaseService;
  let sessionManager: SessionManager;
  let gitService: GitService;
  let adapter: MockInteractiveAdapter;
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
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-phase2-'));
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

    adapter = new MockInteractiveAdapter();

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

    // Connect WebSocket handler to WorkQueueService for PTY access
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
  // Test: Create interactive session via REST
  // ==========================================================================

  describe('Create Interactive Session via REST', () => {
    it('creates interactive session and receives session ID', async () => {
      const contract: WorkContract = {
        task_id: 'interactive-test-1',
        mode: 'interactive',
        kind: 'implement',
        repo: testRepoPath,
        input: { prompt: 'Help me write a function' },
      };

      const response = await request(app).post('/work').send(contract).expect(202);

      expect(response.body).toHaveProperty('session_id');
      expect(typeof response.body.session_id).toBe('string');
      expect(response.body.session_id).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
      );
    });

    it('session transitions to running status', async () => {
      const contract: WorkContract = {
        task_id: 'interactive-test-2',
        mode: 'interactive',
        kind: 'implement',
        repo: testRepoPath,
        input: { prompt: 'Help me' },
      };

      const submitResponse = await request(app).post('/work').send(contract).expect(202);
      const sessionId = submitResponse.body.session_id;

      // Wait for processing
      await new Promise((resolve) => setTimeout(resolve, 100));

      const statusResponse = await request(app).get(`/work/${sessionId}`).expect(200);
      expect(statusResponse.body.status).toBe('running');
    });

    it('interactive session is persisted to database', async () => {
      const contract: WorkContract = {
        task_id: 'interactive-persist-test',
        mode: 'interactive',
        kind: 'implement',
        repo: testRepoPath,
        input: { prompt: 'Test persistence' },
      };

      const submitResponse = await request(app).post('/work').send(contract).expect(202);
      const sessionId = submitResponse.body.session_id;

      // Wait for processing
      await new Promise((resolve) => setTimeout(resolve, 100));

      const record = db.getSession(sessionId);
      expect(record).toBeDefined();
      expect(record!.mode).toBe('interactive');
      expect(record!.status).toBe('running');
    });
  });

  // ==========================================================================
  // Test: WebSocket subscription receives output
  // ==========================================================================

  describe('WebSocket Subscription Receives Output', () => {
    it('receives subscribed confirmation', async () => {
      const contract: WorkContract = {
        task_id: 'ws-output-test-1',
        mode: 'interactive',
        kind: 'implement',
        repo: testRepoPath,
        input: { prompt: 'Test' },
      };

      const submitResponse = await request(app).post('/work').send(contract).expect(202);
      const sessionId = submitResponse.body.session_id;

      // Wait for session to start
      await new Promise((resolve) => setTimeout(resolve, 100));

      // Connect WebSocket and subscribe
      const ws = await createClient();
      ws.send(JSON.stringify({ type: 'subscribe', sessionId }));

      const message = await waitForMessage(ws);
      expect(message).toEqual({ type: 'subscribed', sessionId });
    });

    it('receives output from PTY session', async () => {
      const contract: WorkContract = {
        task_id: 'ws-output-test-2',
        mode: 'interactive',
        kind: 'implement',
        repo: testRepoPath,
        input: { prompt: 'Test' },
      };

      const submitResponse = await request(app).post('/work').send(contract).expect(202);
      const sessionId = submitResponse.body.session_id;

      // Wait for session to start
      await new Promise((resolve) => setTimeout(resolve, 100));

      // Connect and subscribe
      const ws = await createClient();
      ws.send(JSON.stringify({ type: 'subscribe', sessionId }));

      // Collect subscribed + history + initial output messages
      const messages = await collectMessages(ws, 2, 3000);

      expect(messages[0]).toEqual({ type: 'subscribed', sessionId });
      // Second message is history (initial output)
      expect(messages[1].type).toBe('history');

      // Simulate more output
      adapter.simulateOutput('ws-output-test-2', 'Hello from Claude!\n');

      const outputMessage = await waitForMessage(ws);
      expect(outputMessage.type).toBe('output');
      expect((outputMessage as { type: 'output'; data: string }).data).toBe('Hello from Claude!\n');
    });
  });

  // ==========================================================================
  // Test: Input sent via WebSocket reaches session
  // ==========================================================================

  describe('Input via WebSocket Reaches Session', () => {
    it('forwards input to PTY', async () => {
      const contract: WorkContract = {
        task_id: 'ws-input-test',
        mode: 'interactive',
        kind: 'implement',
        repo: testRepoPath,
        input: { prompt: 'Test input' },
      };

      const submitResponse = await request(app).post('/work').send(contract).expect(202);
      const sessionId = submitResponse.body.session_id;

      // Wait for session to start
      await new Promise((resolve) => setTimeout(resolve, 100));

      // Connect and subscribe
      const ws = await createClient();
      ws.send(JSON.stringify({ type: 'subscribe', sessionId }));
      await collectMessages(ws, 2); // subscribed + history

      // Send input
      ws.send(JSON.stringify({ type: 'input', sessionId, data: 'help\n' }));

      // Wait for input to be processed
      await new Promise((resolve) => setTimeout(resolve, 50));

      // Verify input was written to mock adapter
      const sessionData = adapter.getSessionData('ws-input-test');
      expect(sessionData).toBeDefined();
      expect(sessionData!.writtenData).toContain('help\n');
    });

    it('echoes input back as output', async () => {
      const contract: WorkContract = {
        task_id: 'ws-echo-test',
        mode: 'interactive',
        kind: 'implement',
        repo: testRepoPath,
        input: { prompt: 'Test' },
      };

      const submitResponse = await request(app).post('/work').send(contract).expect(202);
      const sessionId = submitResponse.body.session_id;

      // Wait for session to start
      await new Promise((resolve) => setTimeout(resolve, 100));

      // Connect and subscribe
      const ws = await createClient();
      ws.send(JSON.stringify({ type: 'subscribe', sessionId }));
      await collectMessages(ws, 2); // subscribed + history

      // Send input
      ws.send(JSON.stringify({ type: 'input', sessionId, data: 'test command' }));

      // Should receive output with echoed input
      const outputMessage = await waitForMessage(ws);
      expect(outputMessage.type).toBe('output');
      expect((outputMessage as { type: 'output'; data: string }).data).toBe('test command');
    });
  });

  // ==========================================================================
  // Test: Resize messages work
  // ==========================================================================

  describe('Resize Messages Work', () => {
    it('sends resize to PTY', async () => {
      const contract: WorkContract = {
        task_id: 'ws-resize-test',
        mode: 'interactive',
        kind: 'implement',
        repo: testRepoPath,
        input: { prompt: 'Test' },
      };

      const submitResponse = await request(app).post('/work').send(contract).expect(202);
      const sessionId = submitResponse.body.session_id;

      // Wait for session to start
      await new Promise((resolve) => setTimeout(resolve, 100));

      // Connect and subscribe
      const ws = await createClient();
      ws.send(JSON.stringify({ type: 'subscribe', sessionId }));
      await collectMessages(ws, 2);

      // Send resize
      ws.send(JSON.stringify({ type: 'resize', sessionId, cols: 100, rows: 50 }));

      // Wait for resize to be processed
      await new Promise((resolve) => setTimeout(resolve, 50));

      // Verify resize was called on mock adapter
      const sessionData = adapter.getSessionData('ws-resize-test');
      expect(sessionData).toBeDefined();
      expect(sessionData!.resizeCalls).toContainEqual({ cols: 100, rows: 50 });
    });

    it('session continues after resize', async () => {
      const contract: WorkContract = {
        task_id: 'ws-resize-continue-test',
        mode: 'interactive',
        kind: 'implement',
        repo: testRepoPath,
        input: { prompt: 'Test' },
      };

      const submitResponse = await request(app).post('/work').send(contract).expect(202);
      const sessionId = submitResponse.body.session_id;

      // Wait for session to start
      await new Promise((resolve) => setTimeout(resolve, 100));

      // Connect and subscribe
      const ws = await createClient();
      ws.send(JSON.stringify({ type: 'subscribe', sessionId }));
      await collectMessages(ws, 2);

      // Resize
      ws.send(JSON.stringify({ type: 'resize', sessionId, cols: 80, rows: 24 }));
      await new Promise((resolve) => setTimeout(resolve, 50));

      // Verify session still running
      const statusResponse = await request(app).get(`/work/${sessionId}`).expect(200);
      expect(statusResponse.body.status).toBe('running');

      // Send input after resize - should still work
      ws.send(JSON.stringify({ type: 'input', sessionId, data: 'after resize\n' }));
      const outputMessage = await waitForMessage(ws);
      expect(outputMessage.type).toBe('output');
    });

    it('notifies other clients of resize', async () => {
      const contract: WorkContract = {
        task_id: 'ws-resize-notify-test',
        mode: 'interactive',
        kind: 'implement',
        repo: testRepoPath,
        input: { prompt: 'Test' },
      };

      const submitResponse = await request(app).post('/work').send(contract).expect(202);
      const sessionId = submitResponse.body.session_id;

      // Wait for session to start
      await new Promise((resolve) => setTimeout(resolve, 100));

      // Two clients subscribe
      const client1 = await createClient();
      const client2 = await createClient();

      client1.send(JSON.stringify({ type: 'subscribe', sessionId }));
      client2.send(JSON.stringify({ type: 'subscribe', sessionId }));
      await collectMessages(client1, 2);
      await collectMessages(client2, 2);

      // Client1 sends resize
      client1.send(JSON.stringify({ type: 'resize', sessionId, cols: 120, rows: 40 }));

      // Client2 should receive resized notification
      const resizedMessage = await waitForMessage(client2);
      expect(resizedMessage).toEqual({
        type: 'resized',
        sessionId,
        cols: 120,
        rows: 40,
      });
    });
  });

  // ==========================================================================
  // Test: Reconnection receives history
  // ==========================================================================

  describe('Reconnection Receives History', () => {
    it('sends history on subscribe', async () => {
      const contract: WorkContract = {
        task_id: 'ws-history-test',
        mode: 'interactive',
        kind: 'implement',
        repo: testRepoPath,
        input: { prompt: 'Test' },
      };

      const submitResponse = await request(app).post('/work').send(contract).expect(202);
      const sessionId = submitResponse.body.session_id;

      // Wait for session to start and produce output
      await new Promise((resolve) => setTimeout(resolve, 100));

      // Connect and subscribe
      const ws = await createClient();
      ws.send(JSON.stringify({ type: 'subscribe', sessionId }));

      const messages = await collectMessages(ws, 2);
      expect(messages[0].type).toBe('subscribed');
      expect(messages[1].type).toBe('history');
      expect((messages[1] as { type: 'history'; data: string }).data).toContain('Claude Code');
    });

    it('new client receives accumulated history', async () => {
      const contract: WorkContract = {
        task_id: 'ws-reconnect-test',
        mode: 'interactive',
        kind: 'implement',
        repo: testRepoPath,
        input: { prompt: 'Test' },
      };

      const submitResponse = await request(app).post('/work').send(contract).expect(202);
      const sessionId = submitResponse.body.session_id;

      // Wait for session to start
      await new Promise((resolve) => setTimeout(resolve, 100));

      // First client connects and sends input
      const client1 = await createClient();
      client1.send(JSON.stringify({ type: 'subscribe', sessionId }));
      await collectMessages(client1, 2);

      // Send some input to add to history
      client1.send(JSON.stringify({ type: 'input', sessionId, data: 'command1\n' }));
      await waitForMessage(client1); // output

      // First client disconnects
      client1.close();
      await new Promise((resolve) => setTimeout(resolve, 50));

      // Simulate more output from the session
      adapter.simulateOutput('ws-reconnect-test', 'More output\n');

      // Second client connects (simulating reconnection)
      const client2 = await createClient();
      client2.send(JSON.stringify({ type: 'subscribe', sessionId }));

      const messages = await collectMessages(client2, 2);
      expect(messages[1].type).toBe('history');
      const historyData = (messages[1] as { type: 'history'; data: string }).data;

      // History should include previous output
      expect(historyData).toContain('Claude Code');
      expect(historyData).toContain('command1\n');
      expect(historyData).toContain('More output\n');
    });
  });

  // ==========================================================================
  // Test: Multiple clients on same session
  // ==========================================================================

  describe('Multiple Clients on Same Session', () => {
    it('both clients receive output', async () => {
      const contract: WorkContract = {
        task_id: 'ws-multiclient-test',
        mode: 'interactive',
        kind: 'implement',
        repo: testRepoPath,
        input: { prompt: 'Test' },
      };

      const submitResponse = await request(app).post('/work').send(contract).expect(202);
      const sessionId = submitResponse.body.session_id;

      // Wait for session to start
      await new Promise((resolve) => setTimeout(resolve, 100));

      // Two clients connect and subscribe
      const client1 = await createClient();
      const client2 = await createClient();

      client1.send(JSON.stringify({ type: 'subscribe', sessionId }));
      client2.send(JSON.stringify({ type: 'subscribe', sessionId }));
      await collectMessages(client1, 2);
      await collectMessages(client2, 2);

      // Simulate output
      adapter.simulateOutput('ws-multiclient-test', 'Broadcast message\n');

      // Both should receive
      const [msg1, msg2] = await Promise.all([waitForMessage(client1), waitForMessage(client2)]);

      expect(msg1.type).toBe('output');
      expect((msg1 as { type: 'output'; data: string }).data).toBe('Broadcast message\n');
      expect(msg2.type).toBe('output');
      expect((msg2 as { type: 'output'; data: string }).data).toBe('Broadcast message\n');
    });

    it('input from either client reaches session', async () => {
      const contract: WorkContract = {
        task_id: 'ws-multiclient-input-test',
        mode: 'interactive',
        kind: 'implement',
        repo: testRepoPath,
        input: { prompt: 'Test' },
      };

      const submitResponse = await request(app).post('/work').send(contract).expect(202);
      const sessionId = submitResponse.body.session_id;

      // Wait for session to start
      await new Promise((resolve) => setTimeout(resolve, 100));

      // Two clients connect
      const client1 = await createClient();
      const client2 = await createClient();

      client1.send(JSON.stringify({ type: 'subscribe', sessionId }));
      client2.send(JSON.stringify({ type: 'subscribe', sessionId }));
      await collectMessages(client1, 2);
      await collectMessages(client2, 2);

      // Client1 sends input
      client1.send(JSON.stringify({ type: 'input', sessionId, data: 'from client1\n' }));
      await new Promise((resolve) => setTimeout(resolve, 50));

      // Client2 sends input
      client2.send(JSON.stringify({ type: 'input', sessionId, data: 'from client2\n' }));
      await new Promise((resolve) => setTimeout(resolve, 50));

      // Verify both inputs reached the session
      const sessionData = adapter.getSessionData('ws-multiclient-input-test');
      expect(sessionData).toBeDefined();
      expect(sessionData!.writtenData).toContain('from client1\n');
      expect(sessionData!.writtenData).toContain('from client2\n');
    });

    it('exit is broadcast to all clients', async () => {
      const contract: WorkContract = {
        task_id: 'ws-multiclient-exit-test',
        mode: 'interactive',
        kind: 'implement',
        repo: testRepoPath,
        input: { prompt: 'Test' },
      };

      const submitResponse = await request(app).post('/work').send(contract).expect(202);
      const sessionId = submitResponse.body.session_id;

      // Wait for session to start
      await new Promise((resolve) => setTimeout(resolve, 100));

      // Two clients connect
      const client1 = await createClient();
      const client2 = await createClient();

      client1.send(JSON.stringify({ type: 'subscribe', sessionId }));
      client2.send(JSON.stringify({ type: 'subscribe', sessionId }));
      await collectMessages(client1, 2);
      await collectMessages(client2, 2);

      // Trigger session exit
      adapter.triggerExit('ws-multiclient-exit-test');

      // Both should receive exit
      const [exit1, exit2] = await Promise.all([waitForMessage(client1), waitForMessage(client2)]);

      expect(exit1).toEqual({ type: 'exit', sessionId, exitCode: 0 });
      expect(exit2).toEqual({ type: 'exit', sessionId, exitCode: 0 });
    });
  });

  // ==========================================================================
  // Test: Session persists after disconnect
  // ==========================================================================

  describe('Session Persists After Disconnect', () => {
    it('session continues when client disconnects', async () => {
      const contract: WorkContract = {
        task_id: 'ws-persist-test',
        mode: 'interactive',
        kind: 'implement',
        repo: testRepoPath,
        input: { prompt: 'Test' },
      };

      const submitResponse = await request(app).post('/work').send(contract).expect(202);
      const sessionId = submitResponse.body.session_id;

      // Wait for session to start
      await new Promise((resolve) => setTimeout(resolve, 100));

      // Client connects
      const ws = await createClient();
      ws.send(JSON.stringify({ type: 'subscribe', sessionId }));
      await collectMessages(ws, 2);

      // Client disconnects
      ws.close();
      await new Promise((resolve) => setTimeout(resolve, 100));

      // Session should still be running
      const statusResponse = await request(app).get(`/work/${sessionId}`).expect(200);
      expect(statusResponse.body.status).toBe('running');

      // Should be able to add output
      adapter.simulateOutput('ws-persist-test', 'After disconnect\n');
      const sessionData = adapter.getSessionData('ws-persist-test');
      expect(sessionData!.outputHistory).toContain('After disconnect\n');
    });

    it('session continues when all clients disconnect', async () => {
      const contract: WorkContract = {
        task_id: 'ws-persist-all-test',
        mode: 'interactive',
        kind: 'implement',
        repo: testRepoPath,
        input: { prompt: 'Test' },
      };

      const submitResponse = await request(app).post('/work').send(contract).expect(202);
      const sessionId = submitResponse.body.session_id;

      // Wait for session to start
      await new Promise((resolve) => setTimeout(resolve, 100));

      // Multiple clients connect
      const client1 = await createClient();
      const client2 = await createClient();

      client1.send(JSON.stringify({ type: 'subscribe', sessionId }));
      client2.send(JSON.stringify({ type: 'subscribe', sessionId }));
      await collectMessages(client1, 2);
      await collectMessages(client2, 2);

      // All clients disconnect
      client1.close();
      client2.close();
      await new Promise((resolve) => setTimeout(resolve, 100));

      // Session should still be running
      const statusResponse = await request(app).get(`/work/${sessionId}`).expect(200);
      expect(statusResponse.body.status).toBe('running');
    });

    it('reconnected client can interact with running session', async () => {
      const contract: WorkContract = {
        task_id: 'ws-reconnect-interact-test',
        mode: 'interactive',
        kind: 'implement',
        repo: testRepoPath,
        input: { prompt: 'Test' },
      };

      const submitResponse = await request(app).post('/work').send(contract).expect(202);
      const sessionId = submitResponse.body.session_id;

      // Wait for session to start
      await new Promise((resolve) => setTimeout(resolve, 100));

      // First client connects, interacts, disconnects
      const client1 = await createClient();
      client1.send(JSON.stringify({ type: 'subscribe', sessionId }));
      await collectMessages(client1, 2);
      client1.send(JSON.stringify({ type: 'input', sessionId, data: 'first command\n' }));
      await waitForMessage(client1);
      client1.close();
      await new Promise((resolve) => setTimeout(resolve, 50));

      // New client connects and interacts
      const client2 = await createClient();
      client2.send(JSON.stringify({ type: 'subscribe', sessionId }));
      const messages = await collectMessages(client2, 2);

      // Should get history including previous interaction
      expect(messages[1].type).toBe('history');
      const history = (messages[1] as { type: 'history'; data: string }).data;
      expect(history).toContain('first command\n');

      // Should be able to send new input
      client2.send(JSON.stringify({ type: 'input', sessionId, data: 'second command\n' }));
      const output = await waitForMessage(client2);
      expect(output.type).toBe('output');
      expect((output as { type: 'output'; data: string }).data).toBe('second command\n');
    });
  });

  // ==========================================================================
  // Test: Exit handling and completion
  // ==========================================================================

  describe('Session Exit and Completion', () => {
    it('session transitions to completed on exit code 0', async () => {
      adapter.setExitCode('exit-complete-test', 0);
      adapter.setDelay('exit-complete-test', 200);

      const contract: WorkContract = {
        task_id: 'exit-complete-test',
        mode: 'interactive',
        kind: 'implement',
        repo: testRepoPath,
        input: { prompt: 'Test' },
      };

      const submitResponse = await request(app).post('/work').send(contract).expect(202);
      const sessionId = submitResponse.body.session_id;

      // Wait for completion
      await new Promise((resolve) => setTimeout(resolve, 400));

      const statusResponse = await request(app).get(`/work/${sessionId}`).expect(200);
      expect(statusResponse.body.status).toBe('completed');
      expect(statusResponse.body.exit_code).toBe(0);
    });

    it('session transitions to failed on non-zero exit code', async () => {
      adapter.setExitCode('exit-fail-test', 1);
      adapter.setDelay('exit-fail-test', 200);

      const contract: WorkContract = {
        task_id: 'exit-fail-test',
        mode: 'interactive',
        kind: 'implement',
        repo: testRepoPath,
        input: { prompt: 'Test' },
      };

      const submitResponse = await request(app).post('/work').send(contract).expect(202);
      const sessionId = submitResponse.body.session_id;

      // Wait for completion
      await new Promise((resolve) => setTimeout(resolve, 400));

      const statusResponse = await request(app).get(`/work/${sessionId}`).expect(200);
      expect(statusResponse.body.status).toBe('failed');
      expect(statusResponse.body.exit_code).toBe(1);
    });

    it('subscribers receive exit event', async () => {
      adapter.setExitCode('exit-notify-test', 0);

      const contract: WorkContract = {
        task_id: 'exit-notify-test',
        mode: 'interactive',
        kind: 'implement',
        repo: testRepoPath,
        input: { prompt: 'Test' },
      };

      const submitResponse = await request(app).post('/work').send(contract).expect(202);
      const sessionId = submitResponse.body.session_id;

      // Wait for session to start
      await new Promise((resolve) => setTimeout(resolve, 100));

      // Subscribe
      const ws = await createClient();
      ws.send(JSON.stringify({ type: 'subscribe', sessionId }));
      await collectMessages(ws, 2);

      // Trigger exit
      adapter.triggerExit('exit-notify-test');

      const exitMessage = await waitForMessage(ws);
      expect(exitMessage).toEqual({ type: 'exit', sessionId, exitCode: 0 });
    });
  });

  // ==========================================================================
  // Test: All Phase 1 and 2 Unit Tests Pass
  // ==========================================================================

  describe('Compatibility with Phase 1', () => {
    it('automated mode sessions still work', async () => {
      adapter.setExitCode('automated-compat-test', 0);
      adapter.setDelay('automated-compat-test', 100);

      const contract: WorkContract = {
        task_id: 'automated-compat-test',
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
    });

    it('health endpoint works with interactive adapter', async () => {
      const response = await request(app).get('/health').expect(200);

      expect(response.body.status).toBe('healthy');
      expect(response.body.adapters).toBeDefined();
      expect(response.body.adapters['claude-code']).toBeDefined();
      expect(response.body.adapters['claude-code'].healthy).toBe(true);
    });

    it('queue endpoint works with interactive sessions', async () => {
      const contract: WorkContract = {
        task_id: 'queue-compat-test',
        mode: 'interactive',
        kind: 'implement',
        repo: testRepoPath,
        input: { prompt: 'Test' },
      };

      await request(app).post('/work').send(contract).expect(202);

      const response = await request(app).get('/queue').expect(200);

      expect(response.body).toHaveProperty('depth');
      expect(response.body).toHaveProperty('paused');
      expect(typeof response.body.depth).toBe('number');
    });
  });
});
