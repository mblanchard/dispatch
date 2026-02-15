/**
 * Tests for ClaudeEventParser.
 *
 * Validates JSONL parsing, ANSI stripping, event mapping, and error handling.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ClaudeEventParser, stripAnsi } from './EventParser.js';
import type { AgentEvent } from '../types.js';

describe('stripAnsi', () => {
  it('should strip CSI color codes', () => {
    const colored = '\u001b[31mred\u001b[0m';
    expect(stripAnsi(colored)).toBe('red');
  });

  it('should strip multiple escape sequences', () => {
    const text = '\u001b[1m\u001b[32mbold green\u001b[0m normal';
    expect(stripAnsi(text)).toBe('bold green normal');
  });

  it('should handle cursor movement codes', () => {
    const text = '\u001b[2Aup two lines\u001b[0K';
    expect(stripAnsi(text)).toBe('up two lines');
  });

  it('should return unchanged string without ANSI codes', () => {
    const text = 'plain text without any escapes';
    expect(stripAnsi(text)).toBe(text);
  });

  it('should handle empty string', () => {
    expect(stripAnsi('')).toBe('');
  });

  it('should strip bracket sequences', () => {
    const text = '\u001b[?25l\u001b[?25h';
    expect(stripAnsi(text)).toBe('');
  });
});

describe('ClaudeEventParser', () => {
  let parser: ClaudeEventParser;
  let events: AgentEvent[];
  let errors: Array<{ error: Error; line: string }>;

  beforeEach(() => {
    parser = new ClaudeEventParser('test-session-123');
    events = [];
    errors = [];

    parser.on('event', (event) => events.push(event));
    parser.on('error', (error, line) => errors.push({ error, line }));
  });

  describe('JSONL parsing', () => {
    it('should parse a complete JSONL line into AgentEvent', () => {
      parser.push('{"type":"tool_use","tool":"Read","input":{"file_path":"/test.ts"}}\n');

      expect(events).toHaveLength(2); // tool_start + file_read
      expect(events[0].type).toBe('tool_start');
    });

    it('should handle multiple lines in single push', () => {
      parser.push(
        '{"type":"tool_use","tool":"Bash"}\n' +
          '{"type":"tool_result","tool":"Bash","success":true}\n'
      );

      expect(events).toHaveLength(2);
      expect(events[0].type).toBe('tool_start');
      expect(events[1].type).toBe('tool_end');
    });

    it('should buffer partial lines correctly', () => {
      // Push partial line
      parser.push('{"type":"tool_');

      expect(events).toHaveLength(0);

      // Complete the line
      parser.push('use","tool":"Read"}\n');

      expect(events).toHaveLength(1);
      expect(events[0].type).toBe('tool_start');
    });

    it('should handle split lines across multiple pushes', () => {
      parser.push('{"type":');
      parser.push('"thinking"');
      parser.push(',"message"');
      parser.push(':"test"}\n');

      expect(events).toHaveLength(1);
      expect(events[0].type).toBe('thinking');
      expect((events[0] as { message?: string }).message).toBe('test');
    });

    it('should skip empty lines', () => {
      parser.push('\n\n{"type":"thinking"}\n\n');

      expect(events).toHaveLength(1);
    });

    it('should skip whitespace-only lines', () => {
      parser.push('   \n{"type":"thinking"}\n   \n');

      expect(events).toHaveLength(1);
    });
  });

  describe('malformed JSON handling', () => {
    it('should skip invalid JSON gracefully', () => {
      parser.push('not json at all\n');
      parser.push('{"type":"thinking"}\n');

      expect(events).toHaveLength(1);
      expect(events[0].type).toBe('thinking');
      // Plain text shouldn't trigger error event
      expect(errors).toHaveLength(0);
    });

    it('should emit error for JSON-like malformed lines', () => {
      parser.push('{"type":"thinking", broken}\n');

      expect(events).toHaveLength(0);
      expect(errors).toHaveLength(1);
      expect(errors[0].line).toContain('broken');
    });

    it('should continue processing after malformed JSON', () => {
      parser.push('{"type": broken}\n{"type":"thinking"}\n');

      expect(events).toHaveLength(1);
      expect(events[0].type).toBe('thinking');
    });

    it('should handle truncated JSON', () => {
      parser.push('{"type":"tool_use","too\n');

      expect(events).toHaveLength(0);
      expect(errors).toHaveLength(1);
    });
  });

  describe('ANSI stripping', () => {
    it('should strip ANSI codes before parsing', () => {
      parser.push('\u001b[32m{"type":"thinking"}\u001b[0m\n');

      expect(events).toHaveLength(1);
      expect(events[0].type).toBe('thinking');
    });

    it('should handle ANSI codes split across lines', () => {
      parser.push('\u001b[31m{"type":"tool_use","tool":"Read"}\n');

      expect(events).toHaveLength(1);
      expect(events[0].type).toBe('tool_start');
    });

    it('should handle ANSI codes in middle of JSON', () => {
      // This is an edge case - ANSI codes shouldn't appear in JSON values
      // but we should handle it gracefully
      parser.push('{"type":"thinking","message":"test\u001b[0m"}\n');

      expect(events).toHaveLength(1);
    });
  });

  describe('event mapping - tool_use', () => {
    it('should map tool_use to ToolStartEvent', () => {
      parser.push('{"type":"tool_use","tool":"Read","input":{"file_path":"/src/main.ts"}}\n');

      const event = events.find((e) => e.type === 'tool_start');
      expect(event).toBeDefined();
      expect(event!.type).toBe('tool_start');
      if (event && event.type === 'tool_start') {
        expect(event.tool).toBe('Read');
        expect(event.args).toEqual({ file_path: '/src/main.ts' });
      }
    });

    it('should emit file_read event for Read tool', () => {
      parser.push('{"type":"tool_use","tool":"Read","input":{"file_path":"/test.ts"}}\n');

      expect(events).toHaveLength(2);
      const fileEvent = events.find((e) => e.type === 'file_read');
      expect(fileEvent).toBeDefined();
      if (fileEvent && fileEvent.type === 'file_read') {
        expect(fileEvent.path).toBe('/test.ts');
      }
    });

    it('should handle tool_use without input', () => {
      parser.push('{"type":"tool_use","tool":"Bash"}\n');

      expect(events).toHaveLength(1);
      expect(events[0].type).toBe('tool_start');
      if (events[0].type === 'tool_start') {
        expect(events[0].args).toBeUndefined();
      }
    });

    it('should ignore tool_use without tool name', () => {
      parser.push('{"type":"tool_use"}\n');

      expect(events).toHaveLength(0);
    });
  });

  describe('event mapping - tool_result', () => {
    it('should map tool_result to ToolEndEvent with success', () => {
      // First emit tool_use to track timing
      parser.push('{"type":"tool_use","tool":"Bash"}\n');
      parser.push('{"type":"tool_result","tool":"Bash","success":true}\n');

      const event = events.find((e) => e.type === 'tool_end');
      expect(event).toBeDefined();
      expect(event!.type).toBe('tool_end');
      if (event && event.type === 'tool_end') {
        expect(event.tool).toBe('Bash');
        expect(event.success).toBe(true);
        expect(event.durationMs).toBeGreaterThanOrEqual(0);
      }
    });

    it('should map tool_result with error to ToolEndEvent', () => {
      parser.push('{"type":"tool_use","tool":"Edit"}\n');
      parser.push('{"type":"tool_result","tool":"Edit","success":false,"error":"Permission denied"}\n');

      const event = events.find((e) => e.type === 'tool_end');
      expect(event!.type).toBe('tool_end');
      if (event && event.type === 'tool_end') {
        expect(event.success).toBe(false);
        expect(event.error).toBe('Permission denied');
      }
    });

    it('should infer success from absence of error', () => {
      parser.push('{"type":"tool_result","tool":"Read"}\n');

      const event = events.find((e) => e.type === 'tool_end');
      if (event && event.type === 'tool_end') {
        expect(event.success).toBe(true);
      }
    });

    it('should ignore tool_result without tool name', () => {
      parser.push('{"type":"tool_result","success":true}\n');

      expect(events.filter((e) => e.type === 'tool_end')).toHaveLength(0);
    });
  });

  describe('event mapping - thinking/assistant', () => {
    it('should map thinking to ThinkingEvent', () => {
      parser.push('{"type":"thinking","message":"Analyzing the code..."}\n');

      expect(events).toHaveLength(1);
      expect(events[0].type).toBe('thinking');
      if (events[0].type === 'thinking') {
        expect(events[0].message).toBe('Analyzing the code...');
      }
    });

    it('should map assistant to ThinkingEvent', () => {
      parser.push('{"type":"assistant","message":"I\'ll help you with that."}\n');

      expect(events).toHaveLength(1);
      expect(events[0].type).toBe('thinking');
    });

    it('should handle thinking with text field', () => {
      parser.push('{"type":"thinking","text":"Processing..."}\n');

      expect(events).toHaveLength(1);
      if (events[0].type === 'thinking') {
        expect(events[0].message).toBe('Processing...');
      }
    });
  });

  describe('event mapping - context updates', () => {
    it('should map system context to ContextUpdateEvent', () => {
      parser.push('{"type":"system","subtype":"context","context_percent":45.5,"tokens_used":50000}\n');

      expect(events).toHaveLength(1);
      expect(events[0].type).toBe('context_update');
      if (events[0].type === 'context_update') {
        expect(events[0].usagePercent).toBe(45.5);
        expect(events[0].tokensUsed).toBe(50000);
      }
    });

    it('should handle system event with only context_percent', () => {
      parser.push('{"type":"system","context_percent":30}\n');

      expect(events).toHaveLength(1);
      expect(events[0].type).toBe('context_update');
    });
  });

  describe('event mapping - errors', () => {
    it('should map error type to ErrorEvent', () => {
      parser.push('{"type":"error","message":"Something went wrong"}\n');

      expect(events).toHaveLength(1);
      expect(events[0].type).toBe('error');
      if (events[0].type === 'error') {
        expect(events[0].message).toBe('Something went wrong');
      }
    });

    it('should map system error to ErrorEvent', () => {
      parser.push('{"type":"system","level":"error","message":"Rate limit exceeded"}\n');

      expect(events).toHaveLength(1);
      expect(events[0].type).toBe('error');
    });

    it('should use error field as fallback message', () => {
      parser.push('{"type":"error","error":"Network timeout"}\n');

      if (events[0].type === 'error') {
        expect(events[0].message).toBe('Network timeout');
      }
    });
  });

  describe('event mapping - file operations', () => {
    it('should map file_read to FileReadEvent', () => {
      parser.push('{"type":"file_read","file_path":"/src/types.ts","lines":200}\n');

      expect(events).toHaveLength(1);
      expect(events[0].type).toBe('file_read');
      if (events[0].type === 'file_read') {
        expect(events[0].path).toBe('/src/types.ts');
        expect(events[0].lines).toBe(200);
      }
    });

    it('should map file_write to FileWriteEvent', () => {
      parser.push('{"type":"file_write","file_path":"/src/new.ts","lines_changed":50}\n');

      expect(events).toHaveLength(1);
      expect(events[0].type).toBe('file_write');
      if (events[0].type === 'file_write') {
        expect(events[0].path).toBe('/src/new.ts');
        expect(events[0].linesChanged).toBe(50);
      }
    });
  });

  describe('event mapping - unknown types', () => {
    it('should return null for unknown event types', () => {
      parser.push('{"type":"unknown_type","data":"something"}\n');

      expect(events).toHaveLength(0);
    });

    it('should not emit error for unknown types', () => {
      parser.push('{"type":"internal_only","value":123}\n');

      expect(events).toHaveLength(0);
      expect(errors).toHaveLength(0);
    });
  });

  describe('base fields', () => {
    it('should include sessionId in all events', () => {
      parser.push('{"type":"thinking"}\n');
      parser.push('{"type":"tool_use","tool":"Read"}\n');
      parser.push('{"type":"error","message":"test"}\n');

      events.forEach((event) => {
        expect(event.sessionId).toBe('test-session-123');
      });
    });

    it('should include timestamp in all events', () => {
      const before = new Date();
      parser.push('{"type":"thinking"}\n');
      const after = new Date();

      expect(events[0].timestamp).toBeInstanceOf(Date);
      expect(events[0].timestamp.getTime()).toBeGreaterThanOrEqual(before.getTime());
      expect(events[0].timestamp.getTime()).toBeLessThanOrEqual(after.getTime());
    });
  });

  describe('flush', () => {
    it('should process remaining buffer on flush', () => {
      parser.push('{"type":"thinking"}');
      expect(events).toHaveLength(0);

      parser.flush();
      expect(events).toHaveLength(1);
    });

    it('should clear buffer after flush', () => {
      parser.push('{"type":"thinking"}');
      parser.flush();
      parser.flush(); // Second flush shouldn't emit again

      expect(events).toHaveLength(1);
    });
  });

  describe('reset', () => {
    it('should clear buffer on reset', () => {
      parser.push('{"type":"thinking"');
      parser.reset();
      // Push a complete but different JSON to prove the buffer was cleared
      parser.push('{"type":"error","message":"test"}\n');

      // The partial JSON should have been cleared, only the new JSON should parse
      expect(events).toHaveLength(1);
      expect(events[0].type).toBe('error');
      expect(errors).toHaveLength(0);
    });

    it('should clear tool timing on reset', () => {
      parser.push('{"type":"tool_use","tool":"Read"}\n');
      parser.reset();

      // Sleep a tiny bit then emit result
      parser.push('{"type":"tool_result","tool":"Read","success":true}\n');

      // Duration should be 0 since start time was cleared
      const event = events.find((e) => e.type === 'tool_end');
      if (event?.type === 'tool_end') {
        expect(event.durationMs).toBe(0);
      }
    });
  });

  describe('EventEmitter behavior', () => {
    it('should allow multiple event listeners', () => {
      const secondEvents: AgentEvent[] = [];
      parser.on('event', (event) => secondEvents.push(event));

      parser.push('{"type":"thinking"}\n');

      expect(events).toHaveLength(1);
      expect(secondEvents).toHaveLength(1);
    });

    it('should allow removing listeners', () => {
      const handler = vi.fn();
      parser.on('event', handler);
      parser.removeListener('event', handler);

      parser.push('{"type":"thinking"}\n');

      expect(handler).not.toHaveBeenCalled();
    });
  });

  describe('tool duration tracking', () => {
    it('should calculate duration between tool_use and tool_result', async () => {
      parser.push('{"type":"tool_use","tool":"Bash"}\n');

      // Wait a bit to ensure measurable duration
      await new Promise((resolve) => setTimeout(resolve, 10));

      parser.push('{"type":"tool_result","tool":"Bash","success":true}\n');

      const event = events.find((e) => e.type === 'tool_end');
      if (event?.type === 'tool_end') {
        expect(event.durationMs).toBeGreaterThan(0);
      }
    });

    it('should handle multiple concurrent tools', () => {
      parser.push('{"type":"tool_use","tool":"Read"}\n');
      parser.push('{"type":"tool_use","tool":"Grep"}\n');
      parser.push('{"type":"tool_result","tool":"Grep","success":true}\n');
      parser.push('{"type":"tool_result","tool":"Read","success":true}\n');

      const toolEnds = events.filter((e) => e.type === 'tool_end');
      expect(toolEnds).toHaveLength(2);
    });

    it('should return 0 duration for tool_result without prior tool_use', () => {
      parser.push('{"type":"tool_result","tool":"Unknown","success":true}\n');

      const event = events.find((e) => e.type === 'tool_end');
      if (event?.type === 'tool_end') {
        expect(event.durationMs).toBe(0);
      }
    });
  });

  describe('real-world scenarios', () => {
    it('should handle a typical Claude Code session', () => {
      // Simulate a typical session
      const sessionData = [
        '{"type":"thinking","message":"Let me analyze the code..."}\n',
        '{"type":"tool_use","tool":"Read","input":{"file_path":"/src/main.ts"}}\n',
        '{"type":"tool_result","tool":"Read","success":true}\n',
        '{"type":"thinking","message":"I see the issue..."}\n',
        '{"type":"tool_use","tool":"Edit","input":{"file_path":"/src/main.ts","changes":"..."}}\n',
        '{"type":"tool_result","tool":"Edit","success":true}\n',
        '{"type":"assistant","message":"I\'ve fixed the bug!"}\n',
      ];

      for (const line of sessionData) {
        parser.push(line);
      }

      // Should have: 3 thinking, 2 tool_start, 2 tool_end, 1 file_read
      expect(events.filter((e) => e.type === 'thinking')).toHaveLength(3);
      expect(events.filter((e) => e.type === 'tool_start')).toHaveLength(2);
      expect(events.filter((e) => e.type === 'tool_end')).toHaveLength(2);
      expect(events.filter((e) => e.type === 'file_read')).toHaveLength(1);
    });

    it('should handle mixed JSON and plain text output', () => {
      parser.push('Starting Claude Code...\n');
      parser.push('{"type":"thinking","message":"Hello"}\n');
      parser.push('Some debug output here\n');
      parser.push('{"type":"tool_use","tool":"Bash"}\n');
      parser.push('[INFO] Running command...\n');

      expect(events).toHaveLength(2);
      expect(errors).toHaveLength(0); // Plain text shouldn't cause errors
    });

    it('should handle chunked network data', () => {
      // Simulate data arriving in small chunks
      const fullLine = '{"type":"tool_use","tool":"Read","input":{"file_path":"/test.ts"}}\n';

      for (let i = 0; i < fullLine.length; i += 5) {
        parser.push(fullLine.slice(i, i + 5));
      }

      expect(events).toHaveLength(2); // tool_start + file_read
    });
  });
});
