/**
 * Unit tests for EventBuffer.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { EventBuffer } from './EventBuffer.js';
import type { ThinkingEvent, ToolStartEvent, FileWriteEvent } from '../types.js';

/**
 * Helper to create a thinking event.
 */
function createThinkingEvent(sessionId: string, message?: string): ThinkingEvent {
  return {
    type: 'thinking',
    sessionId,
    timestamp: new Date(),
    message,
  };
}

/**
 * Helper to create a tool_start event.
 */
function createToolStartEvent(sessionId: string, tool: string): ToolStartEvent {
  return {
    type: 'tool_start',
    sessionId,
    timestamp: new Date(),
    tool,
  };
}

/**
 * Helper to create a file_write event.
 */
function createFileWriteEvent(sessionId: string, path: string): FileWriteEvent {
  return {
    type: 'file_write',
    sessionId,
    timestamp: new Date(),
    path,
  };
}

describe('EventBuffer', () => {
  let buffer: EventBuffer;

  beforeEach(() => {
    buffer = new EventBuffer();
  });

  describe('constructor', () => {
    it('creates buffer with default max size', () => {
      const buf = new EventBuffer();
      expect(buf.sessionCount).toBe(0);
    });

    it('creates buffer with custom max size', () => {
      const buf = new EventBuffer({ maxEventsPerSession: 50 });
      expect(buf.sessionCount).toBe(0);
    });
  });

  describe('push()', () => {
    it('adds event to buffer', () => {
      const event = createThinkingEvent('session-1');
      buffer.push('session-1', event);

      expect(buffer.getEventCount('session-1')).toBe(1);
    });

    it('adds events to separate session buffers', () => {
      buffer.push('session-1', createThinkingEvent('session-1'));
      buffer.push('session-2', createThinkingEvent('session-2'));

      expect(buffer.getEventCount('session-1')).toBe(1);
      expect(buffer.getEventCount('session-2')).toBe(1);
      expect(buffer.sessionCount).toBe(2);
    });

    it('accumulates events in order', () => {
      const event1 = createThinkingEvent('session-1', 'first');
      const event2 = createToolStartEvent('session-1', 'Read');
      const event3 = createFileWriteEvent('session-1', 'test.ts');

      buffer.push('session-1', event1);
      buffer.push('session-1', event2);
      buffer.push('session-1', event3);

      const history = buffer.getHistory('session-1');
      expect(history).toHaveLength(3);
      expect(history[0]).toEqual(event1);
      expect(history[1]).toEqual(event2);
      expect(history[2]).toEqual(event3);
    });
  });

  describe('circular buffer behavior', () => {
    it('trims oldest events when max size exceeded', () => {
      const smallBuffer = new EventBuffer({ maxEventsPerSession: 3 });

      smallBuffer.push('session-1', createThinkingEvent('session-1', 'first'));
      smallBuffer.push('session-1', createThinkingEvent('session-1', 'second'));
      smallBuffer.push('session-1', createThinkingEvent('session-1', 'third'));
      smallBuffer.push('session-1', createThinkingEvent('session-1', 'fourth'));

      const history = smallBuffer.getHistory('session-1');
      expect(history).toHaveLength(3);
      expect((history[0] as ThinkingEvent).message).toBe('second');
      expect((history[1] as ThinkingEvent).message).toBe('third');
      expect((history[2] as ThinkingEvent).message).toBe('fourth');
    });

    it('maintains max size with many events', () => {
      const smallBuffer = new EventBuffer({ maxEventsPerSession: 5 });

      for (let i = 0; i < 100; i++) {
        smallBuffer.push('session-1', createThinkingEvent('session-1', `event-${i}`));
      }

      expect(smallBuffer.getEventCount('session-1')).toBe(5);

      const history = smallBuffer.getHistory('session-1');
      expect((history[0] as ThinkingEvent).message).toBe('event-95');
      expect((history[4] as ThinkingEvent).message).toBe('event-99');
    });
  });

  describe('getHistory()', () => {
    it('returns empty array for unknown session', () => {
      const history = buffer.getHistory('unknown-session');
      expect(history).toEqual([]);
    });

    it('returns copy of events (not reference)', () => {
      const event = createThinkingEvent('session-1');
      buffer.push('session-1', event);

      const history1 = buffer.getHistory('session-1');
      const history2 = buffer.getHistory('session-1');

      expect(history1).not.toBe(history2);
      expect(history1).toEqual(history2);
    });
  });

  describe('getFilteredHistory()', () => {
    beforeEach(() => {
      buffer.push('session-1', createThinkingEvent('session-1'));
      buffer.push('session-1', createToolStartEvent('session-1', 'Read'));
      buffer.push('session-1', createFileWriteEvent('session-1', 'test.ts'));
      buffer.push('session-1', createToolStartEvent('session-1', 'Edit'));
      buffer.push('session-1', createThinkingEvent('session-1'));
    });

    it('returns all events when no filter specified', () => {
      const history = buffer.getFilteredHistory('session-1');
      expect(history).toHaveLength(5);
    });

    it('returns all events when filter.types is empty', () => {
      const history = buffer.getFilteredHistory('session-1', []);
      expect(history).toHaveLength(5);
    });

    it('filters by single type', () => {
      const history = buffer.getFilteredHistory('session-1', ['thinking']);
      expect(history).toHaveLength(2);
      expect(history.every((e) => e.type === 'thinking')).toBe(true);
    });

    it('filters by multiple types', () => {
      const history = buffer.getFilteredHistory('session-1', ['thinking', 'tool_start']);
      expect(history).toHaveLength(4);
      expect(history.every((e) => e.type === 'thinking' || e.type === 'tool_start')).toBe(true);
    });

    it('returns empty array for unknown session', () => {
      const history = buffer.getFilteredHistory('unknown-session', ['thinking']);
      expect(history).toEqual([]);
    });

    it('returns empty array when filter matches no events', () => {
      const history = buffer.getFilteredHistory('session-1', ['error']);
      expect(history).toEqual([]);
    });
  });

  describe('getEventCount()', () => {
    it('returns 0 for unknown session', () => {
      expect(buffer.getEventCount('unknown-session')).toBe(0);
    });

    it('returns correct count', () => {
      buffer.push('session-1', createThinkingEvent('session-1'));
      buffer.push('session-1', createThinkingEvent('session-1'));
      buffer.push('session-1', createThinkingEvent('session-1'));

      expect(buffer.getEventCount('session-1')).toBe(3);
    });
  });

  describe('clear()', () => {
    it('clears events for a session', () => {
      buffer.push('session-1', createThinkingEvent('session-1'));
      buffer.push('session-2', createThinkingEvent('session-2'));

      buffer.clear('session-1');

      expect(buffer.hasEvents('session-1')).toBe(false);
      expect(buffer.hasEvents('session-2')).toBe(true);
      expect(buffer.sessionCount).toBe(1);
    });

    it('is safe to call for unknown session', () => {
      buffer.clear('unknown-session');
      expect(buffer.sessionCount).toBe(0);
    });
  });

  describe('clearAll()', () => {
    it('clears all session buffers', () => {
      buffer.push('session-1', createThinkingEvent('session-1'));
      buffer.push('session-2', createThinkingEvent('session-2'));
      buffer.push('session-3', createThinkingEvent('session-3'));

      buffer.clearAll();

      expect(buffer.sessionCount).toBe(0);
      expect(buffer.hasEvents('session-1')).toBe(false);
      expect(buffer.hasEvents('session-2')).toBe(false);
      expect(buffer.hasEvents('session-3')).toBe(false);
    });
  });

  describe('hasEvents()', () => {
    it('returns false for unknown session', () => {
      expect(buffer.hasEvents('unknown-session')).toBe(false);
    });

    it('returns true for session with events', () => {
      buffer.push('session-1', createThinkingEvent('session-1'));
      expect(buffer.hasEvents('session-1')).toBe(true);
    });

    it('returns false after clearing', () => {
      buffer.push('session-1', createThinkingEvent('session-1'));
      buffer.clear('session-1');
      expect(buffer.hasEvents('session-1')).toBe(false);
    });
  });

  describe('sessionCount', () => {
    it('returns 0 initially', () => {
      expect(buffer.sessionCount).toBe(0);
    });

    it('tracks number of sessions with events', () => {
      buffer.push('session-1', createThinkingEvent('session-1'));
      expect(buffer.sessionCount).toBe(1);

      buffer.push('session-2', createThinkingEvent('session-2'));
      expect(buffer.sessionCount).toBe(2);

      buffer.clear('session-1');
      expect(buffer.sessionCount).toBe(1);
    });
  });
});
