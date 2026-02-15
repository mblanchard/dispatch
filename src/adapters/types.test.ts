/**
 * Tests for agent event type system.
 *
 * Validates discriminated union type discrimination and type guards.
 */

import { describe, it, expect } from 'vitest';
import {
  AgentEvent,
  ThinkingEvent,
  ToolStartEvent,
  ToolEndEvent,
  FileReadEvent,
  FileWriteEvent,
  ContextUpdateEvent,
  ErrorEvent,
  CompletionEvent,
  isToolEvent,
  isFileEvent,
  isThinkingEvent,
  isToolStartEvent,
  isToolEndEvent,
  isFileReadEvent,
  isFileWriteEvent,
  isContextUpdateEvent,
  isErrorEvent,
  isCompletionEvent,
} from './types.js';

// Helper to create base event fields
const baseFields = {
  sessionId: 'test-session-123',
  timestamp: new Date('2025-01-15T10:00:00Z'),
};

describe('AgentEvent type discrimination', () => {
  describe('ThinkingEvent', () => {
    it('should have correct structure', () => {
      const event: ThinkingEvent = {
        type: 'thinking',
        ...baseFields,
        message: 'Analyzing the code',
      };

      expect(event.type).toBe('thinking');
      expect(event.sessionId).toBe('test-session-123');
      expect(event.timestamp).toBeInstanceOf(Date);
      expect(event.message).toBe('Analyzing the code');
    });

    it('should allow optional message', () => {
      const event: ThinkingEvent = {
        type: 'thinking',
        ...baseFields,
      };

      expect(event.message).toBeUndefined();
    });
  });

  describe('ToolStartEvent', () => {
    it('should have correct structure', () => {
      const event: ToolStartEvent = {
        type: 'tool_start',
        ...baseFields,
        tool: 'Read',
        args: { file_path: '/src/main.ts' },
      };

      expect(event.type).toBe('tool_start');
      expect(event.tool).toBe('Read');
      expect(event.args).toEqual({ file_path: '/src/main.ts' });
    });

    it('should allow optional args', () => {
      const event: ToolStartEvent = {
        type: 'tool_start',
        ...baseFields,
        tool: 'Bash',
      };

      expect(event.args).toBeUndefined();
    });
  });

  describe('ToolEndEvent', () => {
    it('should have correct structure for success', () => {
      const event: ToolEndEvent = {
        type: 'tool_end',
        ...baseFields,
        tool: 'Edit',
        durationMs: 150,
        success: true,
      };

      expect(event.type).toBe('tool_end');
      expect(event.tool).toBe('Edit');
      expect(event.durationMs).toBe(150);
      expect(event.success).toBe(true);
      expect(event.error).toBeUndefined();
    });

    it('should include error on failure', () => {
      const event: ToolEndEvent = {
        type: 'tool_end',
        ...baseFields,
        tool: 'Bash',
        durationMs: 5000,
        success: false,
        error: 'Command timed out',
      };

      expect(event.success).toBe(false);
      expect(event.error).toBe('Command timed out');
    });
  });

  describe('FileReadEvent', () => {
    it('should have correct structure', () => {
      const event: FileReadEvent = {
        type: 'file_read',
        ...baseFields,
        path: '/src/types.ts',
        lines: 200,
      };

      expect(event.type).toBe('file_read');
      expect(event.path).toBe('/src/types.ts');
      expect(event.lines).toBe(200);
    });

    it('should allow optional lines', () => {
      const event: FileReadEvent = {
        type: 'file_read',
        ...baseFields,
        path: '/README.md',
      };

      expect(event.lines).toBeUndefined();
    });
  });

  describe('FileWriteEvent', () => {
    it('should have correct structure', () => {
      const event: FileWriteEvent = {
        type: 'file_write',
        ...baseFields,
        path: '/src/new-file.ts',
        linesChanged: 50,
      };

      expect(event.type).toBe('file_write');
      expect(event.path).toBe('/src/new-file.ts');
      expect(event.linesChanged).toBe(50);
    });
  });

  describe('ContextUpdateEvent', () => {
    it('should have correct structure with percentage', () => {
      const event: ContextUpdateEvent = {
        type: 'context_update',
        ...baseFields,
        usagePercent: 45.5,
      };

      expect(event.type).toBe('context_update');
      expect(event.usagePercent).toBe(45.5);
    });

    it('should support raw token count', () => {
      const event: ContextUpdateEvent = {
        type: 'context_update',
        ...baseFields,
        tokensUsed: 50000,
      };

      expect(event.tokensUsed).toBe(50000);
    });

    it('should support both fields', () => {
      const event: ContextUpdateEvent = {
        type: 'context_update',
        ...baseFields,
        usagePercent: 50,
        tokensUsed: 100000,
      };

      expect(event.usagePercent).toBe(50);
      expect(event.tokensUsed).toBe(100000);
    });
  });

  describe('ErrorEvent', () => {
    it('should have correct structure', () => {
      const event: ErrorEvent = {
        type: 'error',
        ...baseFields,
        message: 'Permission denied',
        code: 'EACCES',
      };

      expect(event.type).toBe('error');
      expect(event.message).toBe('Permission denied');
      expect(event.code).toBe('EACCES');
    });

    it('should allow optional code', () => {
      const event: ErrorEvent = {
        type: 'error',
        ...baseFields,
        message: 'Unknown error occurred',
      };

      expect(event.code).toBeUndefined();
    });
  });

  describe('CompletionEvent', () => {
    it('should have correct structure', () => {
      const event: CompletionEvent = {
        type: 'completion',
        ...baseFields,
        exitCode: 0,
        durationMs: 120000,
      };

      expect(event.type).toBe('completion');
      expect(event.exitCode).toBe(0);
      expect(event.durationMs).toBe(120000);
    });

    it('should represent failure with non-zero exit code', () => {
      const event: CompletionEvent = {
        type: 'completion',
        ...baseFields,
        exitCode: 1,
        durationMs: 5000,
      };

      expect(event.exitCode).toBe(1);
    });
  });
});

describe('Type guards', () => {
  // Create sample events for testing
  const thinkingEvent: AgentEvent = { type: 'thinking', ...baseFields };
  const toolStartEvent: AgentEvent = { type: 'tool_start', ...baseFields, tool: 'Read' };
  const toolEndEvent: AgentEvent = { type: 'tool_end', ...baseFields, tool: 'Read', durationMs: 100, success: true };
  const fileReadEvent: AgentEvent = { type: 'file_read', ...baseFields, path: '/test.ts' };
  const fileWriteEvent: AgentEvent = { type: 'file_write', ...baseFields, path: '/test.ts' };
  const contextUpdateEvent: AgentEvent = { type: 'context_update', ...baseFields, usagePercent: 50 };
  const errorEvent: AgentEvent = { type: 'error', ...baseFields, message: 'Test error' };
  const completionEvent: AgentEvent = { type: 'completion', ...baseFields, exitCode: 0, durationMs: 1000 };

  const allEvents: AgentEvent[] = [
    thinkingEvent,
    toolStartEvent,
    toolEndEvent,
    fileReadEvent,
    fileWriteEvent,
    contextUpdateEvent,
    errorEvent,
    completionEvent,
  ];

  describe('isToolEvent', () => {
    it('should return true for tool_start events', () => {
      expect(isToolEvent(toolStartEvent)).toBe(true);
    });

    it('should return true for tool_end events', () => {
      expect(isToolEvent(toolEndEvent)).toBe(true);
    });

    it('should return false for non-tool events', () => {
      expect(isToolEvent(thinkingEvent)).toBe(false);
      expect(isToolEvent(fileReadEvent)).toBe(false);
      expect(isToolEvent(errorEvent)).toBe(false);
    });

    it('should narrow type correctly', () => {
      if (isToolEvent(toolStartEvent)) {
        // TypeScript should know this is ToolStartEvent | ToolEndEvent
        expect(toolStartEvent.tool).toBeDefined();
      }
    });
  });

  describe('isFileEvent', () => {
    it('should return true for file_read events', () => {
      expect(isFileEvent(fileReadEvent)).toBe(true);
    });

    it('should return true for file_write events', () => {
      expect(isFileEvent(fileWriteEvent)).toBe(true);
    });

    it('should return false for non-file events', () => {
      expect(isFileEvent(toolStartEvent)).toBe(false);
      expect(isFileEvent(thinkingEvent)).toBe(false);
    });

    it('should narrow type correctly', () => {
      if (isFileEvent(fileReadEvent)) {
        // TypeScript should know this is FileReadEvent | FileWriteEvent
        expect(fileReadEvent.path).toBeDefined();
      }
    });
  });

  describe('isThinkingEvent', () => {
    it('should identify thinking events', () => {
      expect(isThinkingEvent(thinkingEvent)).toBe(true);
      allEvents.filter((e) => e.type !== 'thinking').forEach((e) => {
        expect(isThinkingEvent(e)).toBe(false);
      });
    });
  });

  describe('isToolStartEvent', () => {
    it('should identify tool_start events', () => {
      expect(isToolStartEvent(toolStartEvent)).toBe(true);
      expect(isToolStartEvent(toolEndEvent)).toBe(false);
    });
  });

  describe('isToolEndEvent', () => {
    it('should identify tool_end events', () => {
      expect(isToolEndEvent(toolEndEvent)).toBe(true);
      expect(isToolEndEvent(toolStartEvent)).toBe(false);
    });
  });

  describe('isFileReadEvent', () => {
    it('should identify file_read events', () => {
      expect(isFileReadEvent(fileReadEvent)).toBe(true);
      expect(isFileReadEvent(fileWriteEvent)).toBe(false);
    });
  });

  describe('isFileWriteEvent', () => {
    it('should identify file_write events', () => {
      expect(isFileWriteEvent(fileWriteEvent)).toBe(true);
      expect(isFileWriteEvent(fileReadEvent)).toBe(false);
    });
  });

  describe('isContextUpdateEvent', () => {
    it('should identify context_update events', () => {
      expect(isContextUpdateEvent(contextUpdateEvent)).toBe(true);
      allEvents.filter((e) => e.type !== 'context_update').forEach((e) => {
        expect(isContextUpdateEvent(e)).toBe(false);
      });
    });
  });

  describe('isErrorEvent', () => {
    it('should identify error events', () => {
      expect(isErrorEvent(errorEvent)).toBe(true);
      allEvents.filter((e) => e.type !== 'error').forEach((e) => {
        expect(isErrorEvent(e)).toBe(false);
      });
    });
  });

  describe('isCompletionEvent', () => {
    it('should identify completion events', () => {
      expect(isCompletionEvent(completionEvent)).toBe(true);
      allEvents.filter((e) => e.type !== 'completion').forEach((e) => {
        expect(isCompletionEvent(e)).toBe(false);
      });
    });
  });
});

describe('Event serialization', () => {
  it('should serialize and deserialize events through JSON', () => {
    const events: AgentEvent[] = [
      { type: 'thinking', sessionId: 's1', timestamp: new Date('2025-01-15T10:00:00Z'), message: 'test' },
      { type: 'tool_start', sessionId: 's1', timestamp: new Date('2025-01-15T10:00:01Z'), tool: 'Read', args: { path: '/test' } },
      { type: 'tool_end', sessionId: 's1', timestamp: new Date('2025-01-15T10:00:02Z'), tool: 'Read', durationMs: 100, success: true },
      { type: 'file_read', sessionId: 's1', timestamp: new Date('2025-01-15T10:00:03Z'), path: '/test.ts', lines: 50 },
      { type: 'file_write', sessionId: 's1', timestamp: new Date('2025-01-15T10:00:04Z'), path: '/out.ts', linesChanged: 10 },
      { type: 'context_update', sessionId: 's1', timestamp: new Date('2025-01-15T10:00:05Z'), usagePercent: 25, tokensUsed: 50000 },
      { type: 'error', sessionId: 's1', timestamp: new Date('2025-01-15T10:00:06Z'), message: 'oops', code: 'ERR001' },
      { type: 'completion', sessionId: 's1', timestamp: new Date('2025-01-15T10:00:07Z'), exitCode: 0, durationMs: 7000 },
    ];

    for (const event of events) {
      const json = JSON.stringify(event);
      const parsed = JSON.parse(json);

      // Restore timestamp (JSON.parse returns string)
      parsed.timestamp = new Date(parsed.timestamp);

      // Verify all fields match
      expect(parsed.type).toBe(event.type);
      expect(parsed.sessionId).toBe(event.sessionId);
      expect(parsed.timestamp.toISOString()).toBe(event.timestamp.toISOString());

      // Type-specific fields should be preserved
      if (event.type === 'tool_start') {
        expect(parsed.tool).toBe((event as ToolStartEvent).tool);
        expect(parsed.args).toEqual((event as ToolStartEvent).args);
      }
      if (event.type === 'completion') {
        expect(parsed.exitCode).toBe((event as CompletionEvent).exitCode);
        expect(parsed.durationMs).toBe((event as CompletionEvent).durationMs);
      }
    }
  });
});

describe('All events have required base fields', () => {
  it('should require sessionId and timestamp on all event types', () => {
    // This is a compile-time check - if these don't have the fields, TypeScript would error
    const events: AgentEvent[] = [
      { type: 'thinking', sessionId: 's1', timestamp: new Date() },
      { type: 'tool_start', sessionId: 's1', timestamp: new Date(), tool: 'Read' },
      { type: 'tool_end', sessionId: 's1', timestamp: new Date(), tool: 'Read', durationMs: 0, success: true },
      { type: 'file_read', sessionId: 's1', timestamp: new Date(), path: '/test' },
      { type: 'file_write', sessionId: 's1', timestamp: new Date(), path: '/test' },
      { type: 'context_update', sessionId: 's1', timestamp: new Date() },
      { type: 'error', sessionId: 's1', timestamp: new Date(), message: 'err' },
      { type: 'completion', sessionId: 's1', timestamp: new Date(), exitCode: 0, durationMs: 0 },
    ];

    // Verify each event has sessionId and timestamp
    events.forEach((event) => {
      expect(event.sessionId).toBeDefined();
      expect(event.timestamp).toBeInstanceOf(Date);
    });
  });
});

describe('Discriminator uniqueness', () => {
  it('should have unique type values for each event type', () => {
    const typeValues: string[] = [
      'thinking',
      'tool_start',
      'tool_end',
      'file_read',
      'file_write',
      'context_update',
      'error',
      'completion',
    ];

    // Check all types are unique
    const uniqueTypes = new Set(typeValues);
    expect(uniqueTypes.size).toBe(typeValues.length);
  });
});
