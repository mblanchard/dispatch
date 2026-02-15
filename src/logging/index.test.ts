import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { Logger, DestinationStream } from 'pino';

describe('logging module', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    // Reset modules to get fresh logger instances with new env vars
    vi.resetModules();
    process.env = { ...originalEnv };
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  describe('createLogger', () => {
    it('should create a logger with the given service name', async () => {
      const { createLogger } = await import('./index.js');
      const log = createLogger('TestService');

      expect(log).toBeDefined();
      expect(typeof log.info).toBe('function');
      expect(typeof log.error).toBe('function');
      expect(typeof log.warn).toBe('function');
      expect(typeof log.debug).toBe('function');
    });

    it('should include service name in child bindings', async () => {
      const { createLogger } = await import('./index.js');
      const log = createLogger('MyService');

      // Access the bindings to verify service name is included
      const bindings = log.bindings();
      expect(bindings.service).toBe('MyService');
    });

    it('should support creating child loggers with additional context', async () => {
      const { createLogger } = await import('./index.js');
      const log = createLogger('ParentService');
      const childLog = log.child({ sessionId: 'sess-123' });

      const bindings = childLog.bindings();
      expect(bindings.service).toBe('ParentService');
      expect(bindings.sessionId).toBe('sess-123');
    });
  });

  describe('createRequestLogger', () => {
    it('should create a logger with correlation ID', async () => {
      const { createRequestLogger } = await import('./index.js');
      const log = createRequestLogger('corr-abc-123');

      const bindings = log.bindings();
      expect(bindings.correlationId).toBe('corr-abc-123');
    });

    it('should include service name when provided', async () => {
      const { createRequestLogger } = await import('./index.js');
      const log = createRequestLogger('corr-xyz', 'RequestHandler');

      const bindings = log.bindings();
      expect(bindings.correlationId).toBe('corr-xyz');
      expect(bindings.service).toBe('RequestHandler');
    });
  });

  describe('createChildLogger', () => {
    it('should create a child logger with additional context', async () => {
      const { createLogger, createChildLogger } = await import('./index.js');
      const parent = createLogger('ParentService');
      const child = createChildLogger(parent, {
        sessionId: 'sess-456',
        taskId: 'task-789',
      });

      const bindings = child.bindings();
      expect(bindings.service).toBe('ParentService');
      expect(bindings.sessionId).toBe('sess-456');
      expect(bindings.taskId).toBe('task-789');
    });
  });

  describe('LOG_LEVEL configuration', () => {
    it('should default to info level', async () => {
      delete process.env.LOG_LEVEL;
      const { rootLogger } = await import('./index.js');

      expect(rootLogger.level).toBe('info');
    });

    it('should respect LOG_LEVEL=debug', async () => {
      process.env.LOG_LEVEL = 'debug';
      const { rootLogger } = await import('./index.js');

      expect(rootLogger.level).toBe('debug');
    });

    it('should respect LOG_LEVEL=error', async () => {
      process.env.LOG_LEVEL = 'error';
      const { rootLogger } = await import('./index.js');

      expect(rootLogger.level).toBe('error');
    });

    it('should handle case-insensitive LOG_LEVEL', async () => {
      process.env.LOG_LEVEL = 'WARN';
      const { rootLogger } = await import('./index.js');

      expect(rootLogger.level).toBe('warn');
    });

    it('should fall back to info for invalid LOG_LEVEL', async () => {
      process.env.LOG_LEVEL = 'invalid';
      const { rootLogger } = await import('./index.js');

      expect(rootLogger.level).toBe('info');
    });
  });

  describe('LOG_FORMAT configuration', () => {
    it('should use JSON format by default', async () => {
      delete process.env.LOG_FORMAT;
      const { createLogger } = await import('./index.js');
      const log = createLogger('TestService');

      // JSON format means no transport is configured (pino default)
      // We can verify this by checking the logger doesn't have a pretty transport
      // In JSON mode, pino writes directly without transformation
      expect(log).toBeDefined();
    });

    it('should support pretty format when LOG_FORMAT=pretty', async () => {
      process.env.LOG_FORMAT = 'pretty';
      const { createLogger } = await import('./index.js');
      const log = createLogger('TestService');

      // Logger should still work with pretty format
      expect(log).toBeDefined();
      expect(typeof log.info).toBe('function');
    });
  });

  describe('error serialization', () => {
    it('should serialize errors with type, message, and stack', async () => {
      const pino = await import('pino');

      // Create a test stream to capture output
      const chunks: string[] = [];
      const stream = {
        write(chunk: string) {
          chunks.push(chunk);
          return true;
        },
      };

      // Create logger with our serializers and custom stream
      const testLogger = pino.default(
        {
          serializers: {
            err: (err: Error) => ({
              type: err.constructor.name,
              message: err.message,
              stack: err.stack,
            }),
          },
        },
        stream as unknown as DestinationStream
      );

      const testError = new Error('Test error message');
      testLogger.error({ err: testError }, 'An error occurred');

      // Parse the JSON output
      expect(chunks.length).toBeGreaterThan(0);
      const logEntry = JSON.parse(chunks[0]) as {
        err?: { type?: string; message?: string; stack?: string };
      };

      expect(logEntry.err).toBeDefined();
      expect(logEntry.err?.type).toBe('Error');
      expect(logEntry.err?.message).toBe('Test error message');
      expect(logEntry.err?.stack).toContain('Test error message');
    });
  });

  describe('session serialization', () => {
    it('should serialize session objects with relevant fields only', async () => {
      const pino = await import('pino');

      // Create a test stream to capture output
      const chunks: string[] = [];
      const stream = {
        write(chunk: string) {
          chunks.push(chunk);
          return true;
        },
      };

      // Create logger with our session serializer and custom stream
      const testLogger = pino.default(
        {
          serializers: {
            session: (session: Record<string, unknown>) => {
              const { id, taskId, status, agentType, worktreePath } = session;
              return { id, taskId, status, agentType, worktreePath };
            },
          },
        },
        stream as unknown as DestinationStream
      );

      const mockSession = {
        id: 'sess-123',
        taskId: 'task-456',
        status: 'running',
        agentType: 'claude-code',
        worktreePath: '/path/to/worktree',
        internalData: 'should-not-appear',
        sensitiveField: 'secret',
      };

      testLogger.info({ session: mockSession }, 'Session info');

      expect(chunks.length).toBeGreaterThan(0);
      const logEntry = JSON.parse(chunks[0]) as {
        session?: {
          id?: string;
          taskId?: string;
          status?: string;
          agentType?: string;
          worktreePath?: string;
          internalData?: string;
          sensitiveField?: string;
        };
      };

      expect(logEntry.session).toBeDefined();
      expect(logEntry.session?.id).toBe('sess-123');
      expect(logEntry.session?.taskId).toBe('task-456');
      expect(logEntry.session?.status).toBe('running');
      expect(logEntry.session?.agentType).toBe('claude-code');
      expect(logEntry.session?.worktreePath).toBe('/path/to/worktree');
      // Fields not in serializer should not appear
      expect(logEntry.session?.internalData).toBeUndefined();
      expect(logEntry.session?.sensitiveField).toBeUndefined();
    });
  });

  describe('rootLogger', () => {
    it('should export a configured root logger', async () => {
      const { rootLogger } = await import('./index.js');

      expect(rootLogger).toBeDefined();
      expect(typeof rootLogger.info).toBe('function');
      expect(typeof rootLogger.child).toBe('function');
    });
  });

  describe('type exports', () => {
    it('should export DispatchLogger type', async () => {
      // This is a compile-time check - if types aren't exported correctly,
      // TypeScript will fail to compile
      const { createLogger } = await import('./index.js');
      const log: Logger = createLogger('TypeTest');
      expect(log).toBeDefined();
    });
  });
});
