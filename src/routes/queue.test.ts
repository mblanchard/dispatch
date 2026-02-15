/**
 * Tests for queue routes.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { createQueueRoutes } from './queue.js';
import type { SessionInfo, WorkContract } from '../types.js';

// ============================================================================
// Mocks
// ============================================================================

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

function createMockSession(id: string, taskId: string, projectId?: string): SessionInfo {
  const contract: WorkContract = {
    task_id: taskId,
    project_id: projectId,
    mode: 'automated',
    kind: 'implement',
    repo: '/path',
    input: { prompt: 'test' },
  };
  return {
    id,
    workContract: contract,
    status: 'queued',
    createdAt: new Date('2024-01-15T10:00:00Z'),
  };
}

// ============================================================================
// Tests
// ============================================================================

describe('Queue Routes', () => {
  let app: express.Application;
  let mockWorkQueueService: ReturnType<typeof createMockWorkQueueService>;

  beforeEach(() => {
    mockWorkQueueService = createMockWorkQueueService();

    app = express();
    app.use(
      '/queue',
      createQueueRoutes({
        workQueueService: mockWorkQueueService as never,
      })
    );
  });

  describe('GET /queue', () => {
    it('should return queue status with no items', async () => {
      mockWorkQueueService.getQueueStatus.mockReturnValue({
        depth: 0,
        activeCount: 0,
        maxConcurrent: 5,
        pending: [],
        paused: false,
      });

      const response = await request(app).get('/queue').expect(200);

      expect(response.body).toEqual({
        depth: 0,
        active_count: 0,
        max_concurrent: 5,
        paused: false,
        items: [],
      });
    });

    it('should return queue status with pending items', async () => {
      const pending = [
        createMockSession('session-1', 'task-1', 'project-a'),
        createMockSession('session-2', 'task-2', 'project-b'),
        createMockSession('session-3', 'task-3'),
      ];

      mockWorkQueueService.getQueueStatus.mockReturnValue({
        depth: 3,
        activeCount: 2,
        maxConcurrent: 5,
        pending,
        paused: false,
      });

      const response = await request(app).get('/queue').expect(200);

      expect(response.body.depth).toBe(3);
      expect(response.body.active_count).toBe(2);
      expect(response.body.max_concurrent).toBe(5);
      expect(response.body.paused).toBe(false);
      expect(response.body.items).toHaveLength(3);

      expect(response.body.items[0]).toEqual({
        session_id: 'session-1',
        task_id: 'task-1',
        project_id: 'project-a',
        queued_at: '2024-01-15T10:00:00.000Z',
      });

      expect(response.body.items[1]).toEqual({
        session_id: 'session-2',
        task_id: 'task-2',
        project_id: 'project-b',
        queued_at: '2024-01-15T10:00:00.000Z',
      });

      // Third item has no project_id
      expect(response.body.items[2]).toEqual({
        session_id: 'session-3',
        task_id: 'task-3',
        queued_at: '2024-01-15T10:00:00.000Z',
      });
    });

    it('should return paused status when queue is paused', async () => {
      mockWorkQueueService.getQueueStatus.mockReturnValue({
        depth: 10,
        activeCount: 3,
        maxConcurrent: 5,
        pending: [],
        paused: true,
      });

      const response = await request(app).get('/queue').expect(200);

      expect(response.body.paused).toBe(true);
    });

    it('should show queue at capacity', async () => {
      mockWorkQueueService.getQueueStatus.mockReturnValue({
        depth: 100,
        activeCount: 5,
        maxConcurrent: 5,
        pending: Array(100)
          .fill(null)
          .map((_, i) => createMockSession(`session-${i}`, `task-${i}`)),
        paused: false,
      });

      const response = await request(app).get('/queue').expect(200);

      expect(response.body.depth).toBe(100);
      expect(response.body.active_count).toBe(5);
      expect(response.body.max_concurrent).toBe(5);
      expect(response.body.items).toHaveLength(100);
    });

    it('should handle items without project_id', async () => {
      const pending = [createMockSession('session-1', 'task-1')];
      pending[0].workContract.project_id = undefined;

      mockWorkQueueService.getQueueStatus.mockReturnValue({
        depth: 1,
        activeCount: 0,
        maxConcurrent: 5,
        pending,
        paused: false,
      });

      const response = await request(app).get('/queue').expect(200);

      expect(response.body.items[0].project_id).toBeUndefined();
    });
  });
});
