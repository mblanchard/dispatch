/**
 * Tests for health routes.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { createHealthRoutes } from './health.js';
import type { SessionInfo, WorkContract } from '../types.js';
import type { HealthResult, AdapterCapability } from '../adapters/types.js';

// ============================================================================
// Mocks
// ============================================================================

function createMockAdapter(
  type: string = 'claude-code',
  capabilities: AdapterCapability[] = ['automated', 'interactive', 'jsonl_events']
) {
  return {
    type,
    capabilities: new Set(capabilities),
    dependencies: [type === 'claude-code' ? 'claude' : 'codex'],
    start: vi.fn(),
    stop: vi.fn(),
    getStatus: vi.fn(),
    checkHealth: vi.fn(),
  };
}

function createMockRegistry(
  adapters: Array<{ type: string; capabilities: AdapterCapability[]; checkHealthResult: HealthResult }>
) {
  const mockAdapters = new Map<string, ReturnType<typeof createMockAdapter>>();

  for (const { type, capabilities, checkHealthResult } of adapters) {
    const adapter = createMockAdapter(type, capabilities);
    adapter.checkHealth.mockResolvedValue(checkHealthResult);
    mockAdapters.set(type, adapter);
  }

  return {
    get: vi.fn((type: string) => mockAdapters.get(type)),
    list: vi.fn(() => Array.from(mockAdapters.values())),
    listTypes: vi.fn(() => Array.from(mockAdapters.keys())),
    checkDependencies: vi.fn(async () => {
      const results = new Map<string, HealthResult>();
      let healthy = true;
      const unhealthyRequired: string[] = [];

      for (const { type, checkHealthResult } of adapters) {
        results.set(type, checkHealthResult);
        if (!checkHealthResult.healthy && type === 'claude-code') {
          healthy = false;
          unhealthyRequired.push(type);
        }
      }

      let message: string;
      if (healthy) {
        const unhealthyOptional = adapters
          .filter(a => !a.checkHealthResult.healthy && a.type !== 'claude-code')
          .map(a => a.type);
        if (unhealthyOptional.length > 0) {
          message = `All required adapters healthy. Optional adapters unavailable: ${unhealthyOptional.join(', ')}`;
        } else {
          message = 'All adapters healthy';
        }
      } else {
        message = `Required adapters unavailable: ${unhealthyRequired.join(', ')}`;
      }

      return { healthy, results, message };
    }),
  };
}

function createMockSessionManager() {
  return {
    getSession: vi.fn(),
    listSessions: vi.fn(),
    getActiveSessions: vi.fn(),
    createSession: vi.fn(),
    startSession: vi.fn(),
    completeSession: vi.fn(),
    failSession: vi.fn(),
    stopSession: vi.fn(),
    killAll: vi.fn(),
    getRunningCount: vi.fn(),
  };
}

function createMockWorkQueueService() {
  return {
    submit: vi.fn(),
    cancel: vi.fn(),
    getQueueStatus: vi.fn(),
    pause: vi.fn(),
    resume: vi.fn(),
    isPaused: vi.fn(),
  };
}

function createMockSession(status: string): SessionInfo {
  const contract: WorkContract = {
    task_id: 'test-task',
    mode: 'automated',
    kind: 'implement',
    repo: '/path',
    input: { prompt: 'test' },
  };
  return {
    id: `session-${status}`,
    workContract: contract,
    status: status as SessionInfo['status'],
    createdAt: new Date(),
  };
}

// ============================================================================
// Tests
// ============================================================================

describe('Health Routes', () => {
  let app: express.Application;
  let mockRegistry: ReturnType<typeof createMockRegistry>;
  let mockSessionManager: ReturnType<typeof createMockSessionManager>;
  let mockWorkQueueService: ReturnType<typeof createMockWorkQueueService>;

  beforeEach(() => {
    mockSessionManager = createMockSessionManager();
    mockWorkQueueService = createMockWorkQueueService();
  });

  function setupApp(
    adapters: Array<{ type: string; capabilities: AdapterCapability[]; checkHealthResult: HealthResult }>
  ) {
    mockRegistry = createMockRegistry(adapters);
    app = express();
    app.use(
      '/health',
      createHealthRoutes({
        registry: mockRegistry as never,
        sessionManager: mockSessionManager as never,
        workQueueService: mockWorkQueueService as never,
      })
    );
  }

  describe('GET /health', () => {
    it('should return healthy status when all adapters are healthy', async () => {
      setupApp([
        {
          type: 'claude-code',
          capabilities: ['automated', 'interactive', 'jsonl_events'],
          checkHealthResult: {
            healthy: true,
            message: 'Claude Code adapter is ready',
            dependencies: [{ name: 'claude', available: true, version: '1.0.0' }],
          },
        },
        {
          type: 'codex',
          capabilities: ['automated'],
          checkHealthResult: {
            healthy: true,
            message: 'Codex adapter is ready',
            dependencies: [{ name: 'codex', available: true, version: '2.0.0' }],
          },
        },
      ]);
      mockWorkQueueService.getQueueStatus.mockReturnValue({
        depth: 5,
        activeCount: 2,
        maxConcurrent: 5,
        pending: [],
        paused: false,
      });
      mockSessionManager.getActiveSessions.mockReturnValue([
        createMockSession('queued'),
        createMockSession('running'),
        createMockSession('running'),
      ]);

      const response = await request(app).get('/health').expect(200);

      expect(response.body.status).toBe('healthy');
      expect(response.body.message).toBe('All adapters healthy');
      expect(response.body.adapters['claude-code']).toEqual({
        healthy: true,
        message: 'Claude Code adapter is ready',
        capabilities: ['automated', 'interactive', 'jsonl_events'],
        validation_status: 'validated',
      });
      expect(response.body.adapters['codex']).toEqual({
        healthy: true,
        message: 'Codex adapter is ready',
        capabilities: ['automated'],
        validation_status: 'validated',
      });
      expect(response.body.queue).toEqual({
        depth: 5,
        paused: false,
      });
      expect(response.body.sessions).toEqual({
        active: 3,
        running: 2,
      });
      expect(typeof response.body.uptime).toBe('number');
    });

    it('should return unhealthy status when required adapter is not healthy', async () => {
      setupApp([
        {
          type: 'claude-code',
          capabilities: ['automated', 'interactive', 'jsonl_events'],
          checkHealthResult: {
            healthy: false,
            message: 'Claude binary not found',
            dependencies: [{ name: 'claude', available: false }],
          },
        },
        {
          type: 'codex',
          capabilities: ['automated'],
          checkHealthResult: {
            healthy: true,
            message: 'Codex adapter is ready',
            dependencies: [{ name: 'codex', available: true }],
          },
        },
      ]);
      mockWorkQueueService.getQueueStatus.mockReturnValue({
        depth: 0,
        activeCount: 0,
        maxConcurrent: 5,
        pending: [],
        paused: false,
      });
      mockSessionManager.getActiveSessions.mockReturnValue([]);

      const response = await request(app).get('/health').expect(503);

      expect(response.body.status).toBe('unhealthy');
      expect(response.body.adapters['claude-code'].healthy).toBe(false);
      expect(response.body.adapters['claude-code'].message).toBe('Claude binary not found');
      expect(response.body.adapters['claude-code'].validation_status).toBe('unavailable');
    });

    it('should return healthy even when optional adapter (codex) is unavailable', async () => {
      setupApp([
        {
          type: 'claude-code',
          capabilities: ['automated', 'interactive', 'jsonl_events'],
          checkHealthResult: {
            healthy: true,
            message: 'Claude Code adapter is ready',
            dependencies: [{ name: 'claude', available: true }],
          },
        },
        {
          type: 'codex',
          capabilities: ['automated'],
          checkHealthResult: {
            healthy: false,
            message: 'Codex CLI not found',
            dependencies: [{ name: 'codex', available: false }],
          },
        },
      ]);
      mockWorkQueueService.getQueueStatus.mockReturnValue({
        depth: 0,
        activeCount: 0,
        maxConcurrent: 5,
        pending: [],
        paused: false,
      });
      mockSessionManager.getActiveSessions.mockReturnValue([]);

      const response = await request(app).get('/health').expect(200);

      expect(response.body.status).toBe('healthy');
      expect(response.body.message).toContain('Optional adapters unavailable: codex');
      expect(response.body.adapters['claude-code'].healthy).toBe(true);
      expect(response.body.adapters['claude-code'].validation_status).toBe('validated');
      expect(response.body.adapters['codex'].healthy).toBe(false);
      expect(response.body.adapters['codex'].validation_status).toBe('unavailable');
    });

    it('should return degraded status when queue is paused', async () => {
      setupApp([
        {
          type: 'claude-code',
          capabilities: ['automated', 'interactive', 'jsonl_events'],
          checkHealthResult: {
            healthy: true,
            message: 'Claude Code adapter is ready',
            dependencies: [{ name: 'claude', available: true }],
          },
        },
      ]);
      mockWorkQueueService.getQueueStatus.mockReturnValue({
        depth: 10,
        activeCount: 3,
        maxConcurrent: 5,
        pending: [],
        paused: true,
      });
      mockSessionManager.getActiveSessions.mockReturnValue([
        createMockSession('running'),
        createMockSession('running'),
        createMockSession('running'),
      ]);

      const response = await request(app).get('/health').expect(200);

      expect(response.body.status).toBe('degraded');
      expect(response.body.queue.paused).toBe(true);
    });

    it('should include capabilities for each adapter', async () => {
      setupApp([
        {
          type: 'claude-code',
          capabilities: ['automated', 'interactive', 'jsonl_events'],
          checkHealthResult: {
            healthy: true,
            dependencies: [{ name: 'claude', available: true }],
          },
        },
        {
          type: 'codex',
          capabilities: ['automated'],
          checkHealthResult: {
            healthy: true,
            dependencies: [{ name: 'codex', available: true }],
          },
        },
      ]);
      mockWorkQueueService.getQueueStatus.mockReturnValue({
        depth: 0,
        activeCount: 0,
        maxConcurrent: 5,
        pending: [],
        paused: false,
      });
      mockSessionManager.getActiveSessions.mockReturnValue([]);

      const response = await request(app).get('/health').expect(200);

      // Claude-code has interactive capability
      expect(response.body.adapters['claude-code'].capabilities).toContain('interactive');
      // Codex does NOT have interactive capability
      expect(response.body.adapters['codex'].capabilities).not.toContain('interactive');
    });

    it('should report correct session counts', async () => {
      setupApp([
        {
          type: 'claude-code',
          capabilities: ['automated', 'interactive', 'jsonl_events'],
          checkHealthResult: {
            healthy: true,
            dependencies: [{ name: 'claude', available: true }],
          },
        },
      ]);
      mockWorkQueueService.getQueueStatus.mockReturnValue({
        depth: 3,
        activeCount: 2,
        maxConcurrent: 5,
        pending: [],
        paused: false,
      });
      mockSessionManager.getActiveSessions.mockReturnValue([
        createMockSession('queued'),
        createMockSession('queued'),
        createMockSession('queued'),
        createMockSession('running'),
        createMockSession('running'),
      ]);

      const response = await request(app).get('/health').expect(200);

      expect(response.body.sessions).toEqual({
        active: 5,
        running: 2,
      });
    });

    it('should include server uptime', async () => {
      setupApp([
        {
          type: 'claude-code',
          capabilities: ['automated', 'interactive', 'jsonl_events'],
          checkHealthResult: {
            healthy: true,
            dependencies: [],
          },
        },
      ]);
      mockWorkQueueService.getQueueStatus.mockReturnValue({
        depth: 0,
        activeCount: 0,
        maxConcurrent: 5,
        pending: [],
        paused: false,
      });
      mockSessionManager.getActiveSessions.mockReturnValue([]);

      const response = await request(app).get('/health').expect(200);

      expect(response.body.uptime).toBeGreaterThan(0);
    });

    it('should include validation_status for each adapter', async () => {
      setupApp([
        {
          type: 'claude-code',
          capabilities: ['automated', 'interactive', 'jsonl_events'],
          checkHealthResult: {
            healthy: true,
            message: 'Claude Code adapter is ready',
            dependencies: [{ name: 'claude', available: true }],
          },
        },
        {
          type: 'codex',
          capabilities: ['automated'],
          checkHealthResult: {
            healthy: true,
            message: 'Codex adapter is ready',
            dependencies: [{ name: 'codex', available: true }],
          },
        },
      ]);
      mockWorkQueueService.getQueueStatus.mockReturnValue({
        depth: 0,
        activeCount: 0,
        maxConcurrent: 5,
        pending: [],
        paused: false,
      });
      mockSessionManager.getActiveSessions.mockReturnValue([]);

      const response = await request(app).get('/health').expect(200);

      // Both adapters are validated (have passing E2E tests)
      expect(response.body.adapters['claude-code'].validation_status).toBe('validated');
      expect(response.body.adapters['codex'].validation_status).toBe('validated');
    });

    it('should report unavailable validation_status when adapter is unhealthy', async () => {
      setupApp([
        {
          type: 'claude-code',
          capabilities: ['automated', 'interactive', 'jsonl_events'],
          checkHealthResult: {
            healthy: true,
            message: 'Claude Code adapter is ready',
            dependencies: [{ name: 'claude', available: true }],
          },
        },
        {
          type: 'codex',
          capabilities: ['automated'],
          checkHealthResult: {
            healthy: false,
            message: 'Codex CLI not found',
            dependencies: [{ name: 'codex', available: false }],
          },
        },
      ]);
      mockWorkQueueService.getQueueStatus.mockReturnValue({
        depth: 0,
        activeCount: 0,
        maxConcurrent: 5,
        pending: [],
        paused: false,
      });
      mockSessionManager.getActiveSessions.mockReturnValue([]);

      const response = await request(app).get('/health').expect(200);

      // Healthy adapter is validated, unhealthy adapter is unavailable
      expect(response.body.adapters['claude-code'].validation_status).toBe('validated');
      expect(response.body.adapters['codex'].validation_status).toBe('unavailable');
    });

    it('should include summary message in response', async () => {
      setupApp([
        {
          type: 'claude-code',
          capabilities: ['automated', 'interactive', 'jsonl_events'],
          checkHealthResult: {
            healthy: true,
            message: 'Claude Code adapter is ready',
            dependencies: [{ name: 'claude', available: true }],
          },
        },
      ]);
      mockWorkQueueService.getQueueStatus.mockReturnValue({
        depth: 0,
        activeCount: 0,
        maxConcurrent: 5,
        pending: [],
        paused: false,
      });
      mockSessionManager.getActiveSessions.mockReturnValue([]);

      const response = await request(app).get('/health').expect(200);

      expect(response.body.message).toBe('All adapters healthy');
    });
  });
});
