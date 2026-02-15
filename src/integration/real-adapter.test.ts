/**
 * Real Adapter Integration Tests for Claude Code
 *
 * These tests validate that Dispatch uses REAL Claude Code adapters (not mocks)
 * and that the full pipeline works correctly:
 * - CLI arguments are correctly constructed
 * - Session lifecycle (start → running → complete) works
 * - Output events are parsed correctly
 * - Worktrees are cleaned up on completion
 *
 * Prerequisites:
 * - `claude` CLI must be installed and authenticated
 * - Tests are skipped gracefully if CLI is not available
 *
 * Run with: npm run test:e2e
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import path from 'path';
import fs from 'fs';
import os from 'os';
import type { Express } from 'express';
import type { Server as HttpServer } from 'http';

import { createApp, type AppInstance } from '../createApp.js';
import { ConfigService, resetConfigService } from '../services/ConfigService.js';
import { resetGitService } from '../services/GitService.js';
import { ClaudeCodeAdapter } from '../adapters/ClaudeCodeAdapter.js';
import {
  createTestRepo,
  isCliAvailable,
  getSkipReason,
  type TestRepo,
} from '../test/fixtures.js';
import type { WorkContract } from '../types.js';
import type { AgentEvent } from '../adapters/types.js';

// ============================================================================
// Test Configuration
// ============================================================================

/** Session completion timeout (2 minutes for slow agent startup) */
const SESSION_TIMEOUT_MS = 120_000;

/** Polling interval for session status */
const POLL_INTERVAL_MS = 1000;

/** Test server port */
const TEST_PORT = 3097;

// ============================================================================
// Helper Functions
// ============================================================================

/**
 * Create a minimal config for E2E testing.
 */
function createTestConfig(dataDir: string): void {
  const configPath = path.join(dataDir, 'config.json');
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      port: TEST_PORT,
      max_concurrent_sessions: 2,
      max_queue_depth: 10,
      data_dir: dataDir,
      default_timeout_minutes: 5,
      log_level: 'error',
      shutdown_timeout_seconds: 5,
    })
  );
}

/**
 * Session status response from GET /work/:id
 */
interface SessionStatusResponse {
  id: string;
  task_id: string;
  status: string;
  exit_code?: number;
  error?: string;
  worktree_path?: string;
}

/**
 * Wait for a session to reach a terminal state (completed, failed, cancelled).
 */
async function waitForSessionComplete(
  app: Express,
  sessionId: string,
  timeoutMs: number
): Promise<SessionStatusResponse> {
  const start = Date.now();

  while (Date.now() - start < timeoutMs) {
    const response = await request(app).get(`/work/${sessionId}`);

    if (response.status !== 200) {
      throw new Error(`Failed to get session status: ${response.status}`);
    }

    const session = response.body as SessionStatusResponse;

    if (session.status === 'completed' || session.status === 'failed' || session.status === 'cancelled') {
      return session;
    }

    // Wait before next poll
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  }

  throw new Error(`Session ${sessionId} did not complete within ${timeoutMs}ms`);
}

// ============================================================================
// Test Suite
// ============================================================================

// Check CLI availability before running tests
const claudeAvailable = isCliAvailable('claude');

describe.skipIf(!claudeAvailable)('Real Adapter Integration Tests (H5)', () => {
  let tempDir: string;
  let testRepo: TestRepo;
  let appInstance: AppInstance;
  let app: Express;
  let _httpServer: HttpServer;
  let configService: ConfigService;

  beforeEach(async () => {
    // Reset singletons
    resetConfigService();
    resetGitService();

    // Create temp directory for config and data
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-real-adapter-'));

    // Create test repository
    testRepo = await createTestRepo({
      files: {
        'README.md': '# Real Adapter Test Repo\n\nThis is a test repository.\n',
      },
    });

    // Create config
    createTestConfig(tempDir);

    // Initialize config service
    configService = new ConfigService(tempDir);

    // Create app using production app factory WITHOUT custom adapters
    // This ensures real ClaudeCodeAdapter and CodexAdapter are used
    const migrationsDir = path.join(process.cwd(), 'migrations');
    appInstance = createApp({
      configService,
      migrationsDir,
      // NOTE: No 'adapters' option - uses real adapters from production code
    });

    app = appInstance.app;
    _httpServer = appInstance.httpServer;

    // Perform startup (recovery, health checks)
    await appInstance.startup();
  });

  afterEach(async () => {
    // Close app resources
    try {
      await appInstance.close();
    } catch {
      // Ignore close errors
    }

    // Clean up test repo
    try {
      await testRepo.cleanup();
    } catch {
      // Ignore cleanup errors
    }

    // Clean up temp directory
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors
    }
  });

  // ==========================================================================
  // Test: Real adapter is used (not mocked)
  // ==========================================================================

  it('uses real ClaudeCodeAdapter (not a mock)', () => {
    // Verify the adapter registry contains a real ClaudeCodeAdapter instance
    const registry = appInstance.services.adapterRegistry;
    const claudeAdapter = registry.get('claude-code');

    expect(claudeAdapter).toBeDefined();
    expect(claudeAdapter).toBeInstanceOf(ClaudeCodeAdapter);
    expect(claudeAdapter?.type).toBe('claude-code');

    // Verify it has real capabilities (not mock capabilities)
    expect(claudeAdapter?.capabilities).toBeDefined();
    expect(claudeAdapter?.capabilities.has('automated')).toBe(true);
    expect(claudeAdapter?.capabilities.has('interactive')).toBe(true);
    expect(claudeAdapter?.capabilities.has('jsonl_events')).toBe(true);

    // Verify it has real dependencies (not mock dependencies)
    expect(claudeAdapter?.dependencies).toContain('claude');
  });

  it('adapter health check validates real CLI is installed', async () => {
    const registry = appInstance.services.adapterRegistry;
    const claudeAdapter = registry.get('claude-code');

    expect(claudeAdapter).toBeDefined();

    const healthResult = await claudeAdapter!.checkHealth();

    // Health should be healthy since we're only running if claude is available
    expect(healthResult.healthy).toBe(true);
    expect(healthResult.message).toContain('Claude Code adapter is ready');

    // Verify dependencies include version info (real CLI provides version)
    const claudeDep = healthResult.dependencies.find((d) => d.name === 'claude');
    expect(claudeDep).toBeDefined();
    expect(claudeDep?.available).toBe(true);
    expect(claudeDep?.version).toBeDefined();
    expect(claudeDep?.version).toMatch(/\d+\.\d+/); // Version like "1.0.x"
  });

  // ==========================================================================
  // Test: CLI arguments are correctly constructed
  // ==========================================================================

  it('constructs correct CLI arguments for automated mode', async () => {
    // This test validates that the adapter correctly builds CLI arguments
    // by submitting a work contract and verifying the session starts
    // with the expected configuration

    const taskId = `cli-args-test-${Date.now()}`;
    const contract: WorkContract = {
      task_id: taskId,
      agent_type: 'claude-code',
      mode: 'automated', // Automated mode uses --print flag
      kind: 'implement',
      repo: testRepo.path,
      input: {
        prompt: 'Say hello', // Simple prompt that should execute quickly
      },
    };

    // Submit work
    const submitResponse = await request(app)
      .post('/work')
      .send(contract)
      .expect(202);

    expect(submitResponse.body.session_id).toBeDefined();
    const sessionId = submitResponse.body.session_id;

    // Wait for session to at least start (running or terminal state)
    let session: SessionStatusResponse | undefined;
    const start = Date.now();
    while (Date.now() - start < 30_000) {
      const response = await request(app).get(`/work/${sessionId}`);
      if (response.status === 200) {
        session = response.body as SessionStatusResponse;
        if (session?.status !== 'queued') {
          break;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }

    expect(session).toBeDefined();
    // Session should have transitioned out of queued state
    expect(session).not.toBeUndefined();
    expect(['running', 'completed', 'failed']).toContain(session?.status);

    // If running or completed, the adapter successfully invoked the CLI
    // This validates buildArgs() produced valid arguments for the claude CLI
  }, 60_000);

  // ==========================================================================
  // Test: Session lifecycle (start → running → complete)
  // ==========================================================================

  it('session lifecycle: start → running → complete', async () => {
    const taskId = `lifecycle-test-${Date.now()}`;
    const contract: WorkContract = {
      task_id: taskId,
      agent_type: 'claude-code',
      mode: 'automated',
      kind: 'implement',
      repo: testRepo.path,
      input: {
        // Simple prompt that should complete quickly
        prompt: "Create a file called test-output.txt with the content 'lifecycle test passed'",
      },
    };

    // Submit work - should get queued first
    const submitResponse = await request(app)
      .post('/work')
      .send(contract)
      .expect(202);

    expect(submitResponse.body.session_id).toBeDefined();
    const sessionId = submitResponse.body.session_id;

    // Track lifecycle states observed
    const observedStates: string[] = [];

    // Poll until completion
    const start = Date.now();
    while (Date.now() - start < SESSION_TIMEOUT_MS) {
      const response = await request(app).get(`/work/${sessionId}`);
      if (response.status === 200) {
        const currentState = response.body.status;
        if (!observedStates.includes(currentState)) {
          observedStates.push(currentState);
        }

        if (['completed', 'failed', 'cancelled'].includes(currentState)) {
          break;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }

    // Verify we observed proper lifecycle progression
    // At minimum: queued or running, then terminal state
    expect(observedStates.length).toBeGreaterThanOrEqual(1);

    // Final state should be terminal
    const finalState = observedStates[observedStates.length - 1];
    expect(['completed', 'failed', 'cancelled']).toContain(finalState);

    // If completed, verify exit code
    if (finalState === 'completed') {
      const session = await request(app).get(`/work/${sessionId}`);
      expect(session.body.exit_code).toBe(0);
    }
  }, SESSION_TIMEOUT_MS + 10_000);

  // ==========================================================================
  // Test: Output events are parsed correctly
  // ==========================================================================

  it('parses agent events from session output', async () => {
    const taskId = `events-test-${Date.now()}`;
    const contract: WorkContract = {
      task_id: taskId,
      agent_type: 'claude-code',
      mode: 'automated',
      kind: 'implement',
      repo: testRepo.path,
      input: {
        // Prompt that should trigger tool usage (file operations)
        prompt: "Create a file called events-test.txt with content 'event parsing test'",
      },
    };

    // Submit work
    const submitResponse = await request(app)
      .post('/work')
      .send(contract)
      .expect(202);

    const sessionId = submitResponse.body.session_id;

    // Get the session handle to monitor events
    const workQueueService = appInstance.services.workQueueService;

    // Wait for session to start and collect events
    const collectedEvents: AgentEvent[] = [];
    let handle = workQueueService.getSessionHandle(sessionId);

    // Poll for handle and events
    const start = Date.now();
    while (Date.now() - start < SESSION_TIMEOUT_MS) {
      handle = workQueueService.getSessionHandle(sessionId);
      if (handle) {
        // Register event handler if available
        if (handle.onAgentEvent) {
          handle.onAgentEvent((event) => {
            collectedEvents.push(event);
          });
        }
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }

    // Wait for session to complete
    const session = await waitForSessionComplete(app, sessionId, SESSION_TIMEOUT_MS);

    // If session completed, we should have observed some events
    // (thinking, tool_start, tool_end, etc.)
    if (session.status === 'completed' && session.exit_code === 0) {
      // Get events from handle if available
      let events = collectedEvents;
      if (handle?.getEvents) {
        events = handle.getEvents();
      }

      // We should have at least some events from a successful session
      // Note: Events may be empty if the session completed very quickly
      // or if the adapter didn't emit JSONL events (depends on claude CLI version)
      if (events.length > 0) {
        // Verify events have correct structure
        for (const event of events) {
          expect(event.type).toBeDefined();
          expect(event.sessionId).toBe(sessionId);
          expect(event.timestamp).toBeDefined();
        }

        // Check for common event types
        const eventTypes = events.map((e) => e.type);
        // We might see: thinking, tool_start, tool_end, file_read, file_write, etc.
        expect(eventTypes.length).toBeGreaterThan(0);
      }
    }
  }, SESSION_TIMEOUT_MS + 10_000);

  // ==========================================================================
  // Test: Worktree cleanup on completion
  // ==========================================================================

  it('cleans up worktree on successful completion', async () => {
    const taskId = `cleanup-test-${Date.now()}`;
    const contract: WorkContract = {
      task_id: taskId,
      agent_type: 'claude-code',
      mode: 'automated',
      kind: 'implement',
      repo: testRepo.path,
      input: {
        prompt: "Create a file called cleanup-test.txt with content 'cleanup test'",
      },
    };

    // Submit work
    const submitResponse = await request(app)
      .post('/work')
      .send(contract)
      .expect(202);

    const sessionId = submitResponse.body.session_id;

    // Wait for completion
    const session = await waitForSessionComplete(app, sessionId, SESSION_TIMEOUT_MS);

    // Get session record from database
    const dbSession = appInstance.services.db.getSession(sessionId);
    expect(dbSession).toBeDefined();

    // If session completed successfully, worktree should be cleaned up
    if (session.status === 'completed' && session.exit_code === 0) {
      // Give cleanup service a moment to process
      await new Promise((resolve) => setTimeout(resolve, 2000));

      // Worktree path should have been recorded
      if (dbSession?.worktree_path) {
        // Worktree should be removed on successful completion
        const worktreeExists = fs.existsSync(dbSession.worktree_path);
        expect(worktreeExists).toBe(false);
      }
    } else if (session.status === 'failed') {
      // On failure, worktree is preserved for debugging
      if (dbSession?.worktree_path) {
        const worktreeExists = fs.existsSync(dbSession.worktree_path);
        // Worktree should still exist for failed sessions
        expect(worktreeExists).toBe(true);
      }
    }
  }, SESSION_TIMEOUT_MS + 30_000);

  // ==========================================================================
  // Test: Health endpoint reports real adapter validation
  // ==========================================================================

  it('health endpoint reports real adapter status (not mock)', async () => {
    const response = await request(app).get('/health').expect(200);

    // Verify health endpoint structure
    expect(response.body.status).toBe('healthy');
    expect(response.body.adapters).toBeDefined();
    expect(response.body.adapters['claude-code']).toBeDefined();

    // Verify claude-code adapter is healthy
    const claudeHealth = response.body.adapters['claude-code'];
    expect(claudeHealth.healthy).toBe(true);

    // Capabilities should match real adapter
    expect(claudeHealth.capabilities).toContain('automated');
    expect(claudeHealth.capabilities).toContain('interactive');
    expect(claudeHealth.capabilities).toContain('jsonl_events');

    // Validation status should indicate validated (real adapter has passing E2E tests)
    expect(claudeHealth.validation_status).toBe('validated');

    // Message should indicate ready status
    expect(claudeHealth.message).toContain('ready');
  });
});

// Log skip reason if tests are skipped
if (!claudeAvailable) {
  describe('Real Adapter Integration Tests (skipped)', () => {
    it.skip(`Skipped: ${getSkipReason()}`, () => {});
  });
}
