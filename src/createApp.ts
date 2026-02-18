/**
 * App factory for Dispatch server.
 *
 * Creates and configures the Express application with all services and routes.
 * This factory is used by both production server.ts and tests to ensure
 * tests exercise the same code paths as production.
 */

import express from 'express';
import type { Express } from 'express';
import { createServer, type Server as HttpServer } from 'http';
import path from 'path';
import { ConfigService } from './services/ConfigService.js';
import { DatabaseService } from './services/DatabaseService.js';
import { SessionManager } from './SessionManager.js';
import { GitService } from './services/GitService.js';
import { ClaudeCodeAdapter } from './adapters/ClaudeCodeAdapter.js';
import { CodexAdapter } from './adapters/CodexAdapter.js';
import { AdapterRegistry } from './adapters/AdapterRegistry.js';
import type { AgentAdapter } from './adapters/types.js';
import { WorkQueueService } from './services/WorkQueueService.js';
import { RecoveryService } from './services/RecoveryService.js';
import { ReconciliationService } from './services/ReconciliationService.js';
import { TimeoutService } from './services/TimeoutService.js';
import { CallbackService } from './services/CallbackService.js';
import { WorktreeCleanupService } from './services/WorktreeCleanupService.js';
import { createWorkRoutes, createHealthRoutes, createQueueRoutes, createWorktreeRoutes } from './routes/index.js';
import { WebSocketHandler } from './websocket/index.js';
import { metricsService, MetricsService } from './services/MetricsService.js';
import { tracingMiddleware, shutdownMiddleware, authMiddleware } from './middleware/index.js';
import { ShutdownService } from './services/ShutdownService.js';
import type { AppConfig } from './types.js';
import type { SessionCompletionEvent } from './session-types.js';
import type { ShutdownServiceOptions } from './services/ShutdownService.js';
import { wireSessionMetrics, wireAgentEventMetrics } from './services/metricsWiring.js';
import { createLogger } from './logging/index.js';
import { MockAdapter } from './adapters/MockAdapter.js';

const log = createLogger('App');

// ============================================================================
// Types
// ============================================================================

/**
 * Options for creating the app.
 */
export interface CreateAppOptions {
  /** ConfigService instance (or project root path to create one) */
  configService: ConfigService;
  /** Directory for migrations (defaults to Dispatch app root `/migrations`) */
  migrationsDir?: string;
  /** Custom adapters to use instead of real Claude/Codex (for testing) */
  adapters?: AgentAdapter[];
  /** Custom shutdown cleanup functions */
  additionalCleanup?: (() => void | Promise<void>)[];
  /** Options for ShutdownService (for testing - e.g., exitProcess: false) */
  shutdownOptions?: Omit<ShutdownServiceOptions, 'additionalCleanup'>;
}

/**
 * Services created by createApp, exposed for testing and lifecycle management.
 */
export interface AppServices {
  db: DatabaseService;
  sessionManager: SessionManager;
  gitService: GitService;
  adapterRegistry: AdapterRegistry;
  workQueueService: WorkQueueService;
  recoveryService: RecoveryService;
  reconciliationService: ReconciliationService;
  timeoutService: TimeoutService;
  callbackService: CallbackService;
  worktreeCleanupService: WorktreeCleanupService;
  shutdownService: ShutdownService;
  wsHandler: WebSocketHandler;
  metricsService: MetricsService;
  configService: ConfigService;
}

/**
 * Result of createApp - contains app, server, and services.
 */
export interface AppInstance {
  /** Express application */
  app: Express;
  /** HTTP server */
  httpServer: HttpServer;
  /** All services (for testing and lifecycle management) */
  services: AppServices;
  /** Configuration used */
  config: AppConfig;
  /** Perform startup tasks (recovery, health checks) */
  startup: () => Promise<void>;
  /** Close all resources (for cleanup in tests) */
  close: () => Promise<void>;
}

// ============================================================================
// Factory
// ============================================================================

/**
 * Create and configure the Dispatch application.
 *
 * This factory function creates the Express app with all services wired together.
 * It does NOT start the server - call startup() then httpServer.listen() for that.
 *
 * @param options - Configuration options
 * @returns AppInstance with app, server, and services
 */
export function createApp(options: CreateAppOptions): AppInstance {
  const { configService, migrationsDir, adapters, additionalCleanup = [], shutdownOptions = {} } = options;

  // Load configuration
  const config = configService.load();
  const configRoot = path.dirname(configService.getConfigPath());

  // Initialize database
  const configuredDataDir = config.data_dir ?? './data';
  const dataDir = path.isAbsolute(configuredDataDir)
    ? configuredDataDir
    : path.resolve(configRoot, configuredDataDir);
  const dbPath = path.join(dataDir, 'dispatch.db');
  // Use app-root-relative path by default (relative to this source file), not process.cwd()
  // This ensures migrations are found regardless of which directory the process was started from
  const migrations = migrationsDir ?? path.resolve(import.meta.dirname, '..', 'migrations');

  const db = new DatabaseService(dbPath, migrations);
  db.runMigrations();

  // Initialize services
  const gitService = new GitService(dataDir);
  const sessionManager = new SessionManager(db, {
    commitAndPush: async (worktreePath: string, message: string) => {
      const result = gitService.commitAndPush(worktreePath, message);
      if (!result.success || !result.commitSha || !result.branch) {
        throw new Error(result.error ?? 'Commit failed');
      }
      return { commitSha: result.commitSha, branch: result.branch };
    },
    mergeToProjectBranch: async (repo: string, sourceBranch: string, projectId: string) => {
      const result = gitService.mergeToProjectBranch(repo, sourceBranch, projectId);
      if (!result.success || !result.commitSha || !result.branch) {
        throw new Error(result.error ?? 'Merge failed');
      }
      return { branch: result.branch, commitSha: result.commitSha };
    },
    getDiffStat: gitService.getDiffStat.bind(gitService),
    getDiff: gitService.getDiff.bind(gitService),
    // Note: removeWorktree is NOT provided here - worktree cleanup is solely owned by WorktreeCleanupService
  });

  // Initialize adapter registry
  const adapterRegistry = new AdapterRegistry({
    requiredAdapters: ['claude-code'],
    defaultAdapterType: 'claude-code',
  });

  // Register adapters (custom or real)
  if (adapters && adapters.length > 0) {
    for (const adapter of adapters) {
      adapterRegistry.register(adapter);
    }
  } else {
    const claudeAdapter = new ClaudeCodeAdapter(config.claude_path);
    const codexAdapter = new CodexAdapter(config.codex_path);
    const mockAdapter = new MockAdapter();
    adapterRegistry.register(claudeAdapter);
    adapterRegistry.register(codexAdapter);
    adapterRegistry.register(mockAdapter);
  }

  // WorkQueueService uses the registry for adapter lookup based on agent_type
  const workQueueService = new WorkQueueService(sessionManager, adapterRegistry, gitService, db, configService);

  // Initialize metrics service with gauge callbacks
  metricsService.initialize({
    getActiveSessions: () => sessionManager.getRunningCount(),
    getQueueDepth: () => db.getQueueDepth(),
  });

  // Wire session lifecycle events to metrics
  wireSessionMetrics(sessionManager, metricsService);

  // Initialize recovery service with real reconciliation
  const reconciliationService = new ReconciliationService(db);
  const recoveryService = new RecoveryService(db, sessionManager, reconciliationService, workQueueService);

  // Initialize timeout enforcement service (uses registry for multi-adapter support)
  const timeoutService = new TimeoutService(sessionManager, adapterRegistry, configService);

  // Initialize callback notification service
  const callbackService = new CallbackService(db);

  // Initialize worktree cleanup service
  const worktreeCleanupService = new WorktreeCleanupService(gitService, db);

  // Create Express app and HTTP server
  const app = express();
  const httpServer = createServer(app);

  // Initialize WebSocket handler (shares port with Express)
  const wsHandler = new WebSocketHandler(httpServer);

  // Connect WebSocket handler to WorkQueueService for PTY access
  wsHandler.setSessionProvider(workQueueService);

  // Initialize shutdown service (uses registry for multi-adapter support)
  const shutdownService = new ShutdownService(
    {
      sessionManager,
      queue: workQueueService,
      db,
      registry: adapterRegistry,
      wsServer: wsHandler,
      httpServer,
      config: configService,
      additionalCleanup: [
        () => timeoutService.stop(),
        ...additionalCleanup,
      ],
    },
    shutdownOptions
  );

  // Middleware - shutdown middleware first to reject requests during shutdown
  app.use(shutdownMiddleware(shutdownService));
  // Tracing to capture full request lifecycle
  app.use(tracingMiddleware({
    metricsService,
    excludePaths: [], // Include all paths for tracing
  }));
  app.use(express.json());
  // Auth middleware - requires DISPATCH_API_TOKEN for mutation endpoints (POST, DELETE)
  // GET requests are allowed without auth; if token is not set, all requests are allowed (dev mode)
  app.use(authMiddleware());

  // Mount routes
  app.use('/work', createWorkRoutes({ workQueueService, sessionManager, db }));
  app.use('/health', createHealthRoutes({ registry: adapterRegistry, sessionManager, workQueueService }));
  app.use('/queue', createQueueRoutes({ workQueueService }));
  app.use('/worktrees', createWorktreeRoutes({ cleanupService: worktreeCleanupService, db, configService }));

  // Wire agent events to metrics (for context updates)
  wireAgentEventMetrics(workQueueService, metricsService);

  // Connect callback service to session lifecycle events (fire asynchronously)
  sessionManager.on('sessionCompleted', (session) => {
    // Fire callback notification asynchronously - don't block or wait
    callbackService.notify(session).catch((error) => {
      log.error({ err: error, sessionId: session.id }, 'Callback notification error');
    });
  });

  sessionManager.on('sessionFailed', (session) => {
    // Fire callback notification asynchronously - don't block or wait
    callbackService.notify(session).catch((error) => {
      log.error({ err: error, sessionId: session.id }, 'Callback notification error');
    });
  });

  // Wire worktree cleanup to session lifecycle events
  // Cleanup on successful completion, preserve on failure for debugging
  sessionManager.on('sessionCompleted', (session) => {
    // Convert SessionInfo to SessionCompletionEvent - explicit contract for cleanup service
    const event: SessionCompletionEvent = {
      id: session.id,
      status: session.status,
      exit_code: session.exitCode ?? null,
      worktree_path: session.worktreePath ?? null,
    };
    worktreeCleanupService.onSessionComplete(event).catch((error) => {
      log.error({ err: error, sessionId: session.id }, 'Worktree cleanup error');
    });
  });

  sessionManager.on('sessionFailed', (session) => {
    // Convert SessionInfo to SessionCompletionEvent - explicit contract for cleanup service
    const event: SessionCompletionEvent = {
      id: session.id,
      status: session.status,
      exit_code: session.exitCode ?? null,
      worktree_path: session.worktreePath ?? null,
    };
    worktreeCleanupService.onSessionComplete(event).catch((error) => {
      log.error({ err: error, sessionId: session.id }, 'Worktree cleanup error');
    });
  });

  // Services object for access
  const services: AppServices = {
    db,
    sessionManager,
    gitService,
    adapterRegistry,
    workQueueService,
    recoveryService,
    reconciliationService,
    timeoutService,
    callbackService,
    worktreeCleanupService,
    shutdownService,
    wsHandler,
    metricsService,
    configService,
  };

  // Startup function - performs recovery before accepting requests
  const startup = async () => {
    // Perform crash recovery before accepting new requests
    try {
      const recoveryResult = await recoveryService.recover();

      if (recoveryResult.sessionsRecovered > 0 || recoveryResult.queueItemsRestored > 0) {
        log.info({
          sessionsRecovered: recoveryResult.sessionsRecovered,
          queueItemsRestored: recoveryResult.queueItemsRestored,
        }, 'Recovery complete');
      }
    } catch (error) {
      log.error({ err: error }, 'Recovery failed');
      // Continue startup even if recovery fails - log the error but don't crash
    }

    // Start timeout enforcement service
    timeoutService.start();

    // Check adapter dependencies (log warnings but don't block startup)
    try {
      const { healthy, message } = await adapterRegistry.checkDependencies();
      if (!healthy) {
        log.warn({ message }, 'Adapter health warning');
      } else {
        log.info({ message }, 'Adapter health check passed');
      }
    } catch (error) {
      log.warn({ err: error }, 'Adapter health check failed');
    }

    // Detect orphaned worktrees on startup (log only, no auto-delete)
    try {
      const defaultRepo = config.default_repo;
      if (defaultRepo) {
        log.info({ defaultRepo }, 'Scanning for orphaned worktrees');
        await worktreeCleanupService.logOrphanedOnStartup(defaultRepo);
      } else {
        log.debug('No default_repo configured, skipping orphan scan');
      }
    } catch (error) {
      log.error({ err: error }, 'Error scanning for orphaned worktrees');
      // Continue startup even if scan fails
    }

    // Start deferred cleanup timer for periodic retry of failed worktree removals
    worktreeCleanupService.startDeferredTimer();
  };

  // Close function for cleanup
  const close = async () => {
    timeoutService.stop();
    worktreeCleanupService.stopDeferredTimer();

    // Remove all event listeners to prevent leaks in test environments
    // where createApp is called multiple times
    sessionManager.removeAllListeners();
    workQueueService.removeAllListeners();

    wsHandler.close();
    await new Promise<void>((resolve) => {
      httpServer.close(() => resolve());
    });
    db.close();
  };

  return {
    app,
    httpServer,
    services,
    config,
    startup,
    close,
  };
}
