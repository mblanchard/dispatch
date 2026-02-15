/**
 * Tests for work routes.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { createWorkRoutes } from './work.js';
import { QueueFullError, ValidationError } from '../services/WorkQueueService.js';
import type { SessionInfo, WorkContract, SessionRecord } from '../types.js';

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

function createMockDatabaseService() {
  return {
    getSession: vi.fn(),
    createSession: vi.fn(),
    updateSessionStatus: vi.fn(),
    getQueueDepth: vi.fn(),
    enqueue: vi.fn(),
    dequeue: vi.fn(),
    getDatabase: vi.fn(),
  };
}

function createValidContract(): WorkContract {
  return {
    task_id: 'test-task-1',
    project_id: 'test-project',
    mode: 'automated',
    kind: 'implement',
    repo: '/path/to/repo',
    input: {
      prompt: 'Test task prompt',
    },
  };
}

function createMockSession(overrides: Partial<SessionInfo> = {}): SessionInfo {
  const contract = createValidContract();
  return {
    id: 'session-123',
    workContract: contract,
    status: 'queued',
    createdAt: new Date('2024-01-15T10:00:00Z'),
    ...overrides,
  };
}

// ============================================================================
// Tests
// ============================================================================

describe('Work Routes', () => {
  let app: express.Application;
  let mockWorkQueueService: ReturnType<typeof createMockWorkQueueService>;
  let mockSessionManager: ReturnType<typeof createMockSessionManager>;
  let mockDb: ReturnType<typeof createMockDatabaseService>;

  beforeEach(() => {
    mockWorkQueueService = createMockWorkQueueService();
    mockSessionManager = createMockSessionManager();
    mockDb = createMockDatabaseService();

    app = express();
    app.use(express.json());
    app.use(
      '/work',
      createWorkRoutes({
        workQueueService: mockWorkQueueService as never,
        sessionManager: mockSessionManager as never,
        db: mockDb as never,
      })
    );
  });

  describe('POST /work', () => {
    it('should return 202 with session_id on valid contract', async () => {
      mockWorkQueueService.submit.mockResolvedValue({ sessionId: 'session-123' });

      const response = await request(app)
        .post('/work')
        .send(createValidContract())
        .expect(202);

      expect(response.body).toEqual({ session_id: 'session-123' });
      expect(mockWorkQueueService.submit).toHaveBeenCalledWith(
        expect.objectContaining({ task_id: 'test-task-1' })
      );
    });

    it('should return 400 with validation errors for invalid contract', async () => {
      mockWorkQueueService.submit.mockRejectedValue(
        new ValidationError('Invalid work contract', ['task_id is required', 'mode is required'])
      );

      const response = await request(app)
        .post('/work')
        .send({ input: { prompt: 'test' } })
        .expect(400);

      expect(response.body).toEqual({
        error: 'validation_error',
        message: 'Invalid work contract',
        details: ['task_id is required', 'mode is required'],
      });
    });

    it('should return 400 for missing required fields', async () => {
      mockWorkQueueService.submit.mockRejectedValue(
        new ValidationError('Invalid work contract', ['Prompt cannot be empty'])
      );

      const response = await request(app)
        .post('/work')
        .send({
          task_id: 'test',
          mode: 'automated',
          kind: 'implement',
          repo: '/path',
          input: { prompt: '' },
        })
        .expect(400);

      expect(response.body.error).toBe('validation_error');
      expect(response.body.details).toContain('Prompt cannot be empty');
    });

    it('should return 400 for invalid enum value', async () => {
      mockWorkQueueService.submit.mockRejectedValue(
        new ValidationError('Invalid work contract', ["Invalid enum value. Expected 'interactive' | 'automated'"])
      );

      const response = await request(app)
        .post('/work')
        .send({
          ...createValidContract(),
          mode: 'invalid-mode',
        })
        .expect(400);

      expect(response.body.error).toBe('validation_error');
    });

    it('should return 503 when queue is full', async () => {
      mockWorkQueueService.submit.mockRejectedValue(new QueueFullError('Queue at capacity (100)'));

      const response = await request(app)
        .post('/work')
        .send(createValidContract())
        .expect(503);

      expect(response.body).toEqual({
        error: 'queue_full',
        message: 'Queue at capacity (100)',
      });
    });

    it('should return 500 for unexpected errors', async () => {
      mockWorkQueueService.submit.mockRejectedValue(new Error('Database connection failed'));

      const response = await request(app)
        .post('/work')
        .send(createValidContract())
        .expect(500);

      expect(response.body).toEqual({
        error: 'internal_error',
        message: 'Database connection failed',
      });
    });
  });

  describe('GET /work/:id', () => {
    it('should return session details from memory', async () => {
      const session = createMockSession({
        status: 'running',
        pid: 12345,
        worktreePath: '/tmp/worktree',
        startedAt: new Date('2024-01-15T10:01:00Z'),
      });
      mockSessionManager.getSession.mockReturnValue(session);

      const response = await request(app).get('/work/session-123').expect(200);

      expect(response.body).toEqual({
        id: 'session-123',
        task_id: 'test-task-1',
        project_id: 'test-project',
        status: 'running',
        pid: 12345,
        worktree_path: '/tmp/worktree',
        created_at: '2024-01-15T10:00:00.000Z',
        started_at: '2024-01-15T10:01:00.000Z',
      });
    });

    it('should return completed session from database', async () => {
      mockSessionManager.getSession.mockReturnValue(undefined);

      const record: SessionRecord = {
        id: 'session-456',
        task_id: 'task-456',
        project_id: 'project-456',
        agent_type: 'claude-code',
        mode: 'automated',
        kind: 'implement',
        repo: '/path',
        workspace: null,
        worktree_path: '/tmp/worktree',
        input_json: '{}',
        constraints_json: null,
        acceptance_json: null,
        callback_url: null,
        callback_attempts: 0,
        callback_success: false,
        callback_last_attempt: null,
        commit_sha: null,
        branch: null,
        project_branch: null,
        files_changed: null,
        insertions: null,
        deletions: null,
        diff: null,
        status: 'completed',
        pid: 12345,
        exit_code: 0,
        error_message: null,
        created_at: '2024-01-15T10:00:00.000Z',
        started_at: '2024-01-15T10:01:00.000Z',
        completed_at: '2024-01-15T10:05:00.000Z',
      };
      mockDb.getSession.mockReturnValue(record);

      const response = await request(app).get('/work/session-456').expect(200);

      expect(response.body).toEqual({
        id: 'session-456',
        task_id: 'task-456',
        project_id: 'project-456',
        status: 'completed',
        pid: 12345,
        worktree_path: '/tmp/worktree',
        created_at: '2024-01-15T10:00:00.000Z',
        started_at: '2024-01-15T10:01:00.000Z',
        completed_at: '2024-01-15T10:05:00.000Z',
        exit_code: 0,
      });
    });

    it('should return 404 for unknown session', async () => {
      mockSessionManager.getSession.mockReturnValue(undefined);
      mockDb.getSession.mockReturnValue(undefined);

      const response = await request(app).get('/work/unknown-id').expect(404);

      expect(response.body).toEqual({
        error: 'not_found',
        message: 'Session not found: unknown-id',
      });
    });

    it('should include exit_code and error for failed sessions', async () => {
      const session = createMockSession({
        status: 'failed',
        exitCode: 1,
        error: 'Agent exited with code 1',
        completedAt: new Date('2024-01-15T10:05:00Z'),
      });
      mockSessionManager.getSession.mockReturnValue(session);

      const response = await request(app).get('/work/session-123').expect(200);

      expect(response.body.status).toBe('failed');
      expect(response.body.exit_code).toBe(1);
      expect(response.body.error).toBe('Agent exited with code 1');
    });
  });

  describe('DELETE /work/:id', () => {
    it('should cancel a queued session', async () => {
      const session = createMockSession({ status: 'queued' });
      mockSessionManager.getSession.mockReturnValue(session);
      mockWorkQueueService.cancel.mockResolvedValue(undefined);

      const response = await request(app).delete('/work/session-123').expect(200);

      expect(response.body).toEqual({ success: true });
      expect(mockWorkQueueService.cancel).toHaveBeenCalledWith('session-123');
    });

    it('should cancel a running session', async () => {
      const session = createMockSession({ status: 'running', pid: 12345 });
      mockSessionManager.getSession.mockReturnValue(session);
      mockWorkQueueService.cancel.mockResolvedValue(undefined);

      const response = await request(app).delete('/work/session-123').expect(200);

      expect(response.body).toEqual({ success: true });
      expect(mockWorkQueueService.cancel).toHaveBeenCalledWith('session-123');
    });

    it('should return 404 for unknown session', async () => {
      mockSessionManager.getSession.mockReturnValue(undefined);
      mockDb.getSession.mockReturnValue(undefined);

      const response = await request(app).delete('/work/unknown-id').expect(404);

      expect(response.body).toEqual({
        error: 'not_found',
        message: 'Session not found: unknown-id',
      });
    });

    it('should return 400 when trying to cancel completed session', async () => {
      mockSessionManager.getSession.mockReturnValue(undefined);
      mockDb.getSession.mockReturnValue({
        id: 'session-123',
        status: 'completed',
      } as SessionRecord);

      const response = await request(app).delete('/work/session-123').expect(400);

      expect(response.body).toEqual({
        error: 'invalid_state',
        message: 'Cannot cancel session in completed state',
      });
    });

    it('should return 400 when trying to cancel failed session', async () => {
      mockSessionManager.getSession.mockReturnValue(undefined);
      mockDb.getSession.mockReturnValue({
        id: 'session-123',
        status: 'failed',
      } as SessionRecord);

      const response = await request(app).delete('/work/session-123').expect(400);

      expect(response.body).toEqual({
        error: 'invalid_state',
        message: 'Cannot cancel session in failed state',
      });
    });

    it('should return 400 when trying to cancel already cancelled session', async () => {
      mockSessionManager.getSession.mockReturnValue(undefined);
      mockDb.getSession.mockReturnValue({
        id: 'session-123',
        status: 'cancelled',
      } as SessionRecord);

      const response = await request(app).delete('/work/session-123').expect(400);

      expect(response.body).toEqual({
        error: 'invalid_state',
        message: 'Cannot cancel session in cancelled state',
      });
    });
  });
});
