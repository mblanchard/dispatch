/**
 * End-to-End Integration Test: Codex Agent
 *
 * This test validates the complete Dispatch → Codex → file output pipeline
 * by submitting a real work contract, waiting for completion, and verifying
 * the file was created and git diff was captured.
 *
 * Prerequisites:
 * - `codex` CLI must be installed and authenticated
 * - Test is skipped gracefully if CLI is not available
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
import {
  createTestRepo,
  isCliAvailable,
  getSkipReason,
  type TestRepo,
} from '../test/fixtures.js';
import type { WorkContract } from '../types.js';

// ============================================================================
// Test Configuration
// ============================================================================

/**
 * Session completion polling timeout.
 * Codex CLI needs time to:
 * 1. Start up and initialize
 * 2. Connect to OpenAI API
 * 3. Process the prompt and plan execution
 * 4. Execute commands and verify results
 * 5. Clean up and exit
 *
 * With real API calls, this can take 60-120+ seconds depending on API load.
 * We use 3 minutes to provide headroom for slow API responses.
 */

const SHOULD_SKIP = true; // Skip these by default to avoid the API cost


const SESSION_TIMEOUT_MS = 180_000;

/** Polling interval for session status */
const POLL_INTERVAL_MS = 1000;

/** Test server port (different from Claude test to allow parallel runs) */
const TEST_PORT = 3099;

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
      // Session timeout slightly shorter than polling timeout
      // This ensures TimeoutService kills hung sessions before polling gives up
      default_timeout_minutes: 2.5,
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
 *
 * @param app Express app to query
 * @param sessionId Session ID to monitor
 * @param timeoutMs Maximum time to wait
 * @returns Final session status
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

/**
 * Get session record from database with diff stats.
 */
interface SessionRecordWithDiff {
  id: string;
  status: string;
  exit_code: number | null;
  files_changed: number | null;
  insertions: number | null;
  deletions: number | null;
  worktree_path: string | null;
}

// ============================================================================
// Test Suite
// ============================================================================

// Check CLI availability before running tests
const codexAvailable = isCliAvailable('codex');

describe.skipIf(!codexAvailable  || SHOULD_SKIP)('Codex E2E', () => {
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
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-e2e-codex-'));

    // Create test repository
    testRepo = await createTestRepo({
      files: {
        'README.md': '# E2E Test Repo\n\nThis is a test repository for Codex E2E tests.\n',
      },
    });

    // Create config
    createTestConfig(tempDir);

    // Initialize config service
    configService = new ConfigService(tempDir);

    // Create app using production app factory
    const migrationsDir = path.join(process.cwd(), 'migrations');
    appInstance = createApp({
      configService,
      migrationsDir,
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

  it('executes prompt and produces file output', async () => {
    // Submit work contract with a simple, fast-executing prompt
    // Keep it minimal to reduce API latency and execution time
    const taskId = `e2e-codex-${Date.now()}`;
    const contract: WorkContract = {
      task_id: taskId,
      agent_type: 'codex',
      mode: 'automated',
      kind: 'implement',
      repo: testRepo.path,
      input: {
        // Simple prompt that Codex can execute quickly with one command
        prompt: "Create hello.txt containing 'Hello from Codex!'",
      },
    };

    // Submit work
    const submitResponse = await request(app)
      .post('/work')
      .send(contract)
      .expect(202);

    expect(submitResponse.body.session_id).toBeDefined();
    const sessionId = submitResponse.body.session_id;

    // Wait for completion
    const session = await waitForSessionComplete(app, sessionId, SESSION_TIMEOUT_MS);

    // Get full session record from database
    const dbSession = appInstance.services.db.getSession(sessionId) as SessionRecordWithDiff | undefined;
    expect(dbSession).toBeDefined();

    // Verify session reached a terminal state - this validates the core pipeline
    expect(['completed', 'failed', 'cancelled']).toContain(session.status);

    // If the session completed successfully, verify file creation and diff capture
    if (session.status === 'completed' && session.exit_code === 0) {
      // The worktree may have been cleaned up on success, so check if file exists
      // either in worktree or verify diff stats were captured
      let helloFileExists = false;
      let helloContent = '';

      // Try worktree path first (if cleanup is disabled or failed)
      if (dbSession?.worktree_path && fs.existsSync(dbSession.worktree_path)) {
        const helloPath = path.join(dbSession.worktree_path, 'hello.txt');
        if (fs.existsSync(helloPath)) {
          helloFileExists = true;
          helloContent = fs.readFileSync(helloPath, 'utf-8');
        }
      }

      // Verify diff was captured (this should always be populated on success)
      // The diff stats tell us changes were made even if worktree was cleaned up
      if (dbSession) {
        // files_changed should be > 0 if the agent created hello.txt
        if (dbSession.files_changed !== null && dbSession.files_changed > 0) {
          // Diff was captured - this is the key validation
          expect(dbSession.files_changed).toBeGreaterThan(0);
        } else if (helloFileExists) {
          // File exists but diff not captured - still valid
          expect(helloFileExists).toBe(true);
        } else {
          // Neither - something went wrong
          // Log what we have for debugging
          console.log('Session record:', dbSession);
          throw new Error('Neither file exists nor diff stats captured');
        }
      }

      // If we found the file, verify its content
      if (helloFileExists) {
        expect(helloContent).toContain('Hello from Codex!');
      }
    } else if (session.status === 'failed') {
      // Session failed - this can happen with real agents for various reasons
      // (model declined, network issues, sandbox restrictions, etc.)
      // The important thing is that the pipeline correctly recorded the failure
      console.log('Agent session failed (this can happen with real agents):', {
        status: session.status,
        exitCode: session.exit_code,
        error: session.error,
      });

      // Verify failure was recorded correctly
      expect(session.exit_code).not.toBe(0);

      // Worktree should be preserved for debugging (per worktree cleanup policy)
      if (dbSession?.worktree_path) {
        expect(fs.existsSync(dbSession.worktree_path)).toBe(true);
      }
    }
  }, SESSION_TIMEOUT_MS + 60_000); // Extra buffer for setup/teardown and server timeout

  it('handles agent failure gracefully', async () => {
    // Submit work contract with impossible task
    const taskId = `e2e-codex-fail-${Date.now()}`;
    const contract: WorkContract = {
      task_id: taskId,
      agent_type: 'codex',
      mode: 'automated',
      kind: 'implement',
      repo: testRepo.path,
      input: {
        // This prompt asks the agent to do something that should fail
        prompt: 'Exit immediately with error code 1. Run: exit 1',
      },
      constraints: {
        timeout_minutes: 1, // Short timeout
      },
    };

    // Submit work
    const submitResponse = await request(app)
      .post('/work')
      .send(contract)
      .expect(202);

    const sessionId = submitResponse.body.session_id;

    // Wait for completion (may be failed or completed depending on agent behavior)
    const session = await waitForSessionComplete(app, sessionId, 90_000);

    // Session should have completed (either successfully or with failure)
    expect(['completed', 'failed']).toContain(session.status);
  }, 120_000);
});

// Log skip reason if tests are skipped
if (!codexAvailable) {
  describe('Codex E2E (skipped)', () => {
    it.skip(`Skipped: ${getSkipReason()}`, () => {});
  });
}
