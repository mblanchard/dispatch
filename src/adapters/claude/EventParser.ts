/**
 * Claude Code JSONL event parser.
 *
 * This parser is internal to the Claude Code adapter. It handles:
 * - Parsing newline-delimited JSON (JSONL) from stderr
 * - Buffering partial lines until complete
 * - Stripping ANSI escape sequences before parsing
 * - Mapping Claude's event schema to normalized AgentEvent types
 * - Resilient handling of malformed JSON (skip, don't crash)
 *
 * Note: This parser is adapter-specific because event formats vary by agent runtime.
 * Other adapters (Codex, future agents) will have their own event parsers.
 */

import { EventEmitter } from 'events';
import type {
  AgentEvent,
  ThinkingEvent,
  ToolStartEvent,
  ToolEndEvent,
  FileReadEvent,
  FileWriteEvent,
  ContextUpdateEvent,
  ErrorEvent,
} from '../types.js';

// ============================================================================
// ANSI Stripping
// ============================================================================

/**
 * ANSI escape sequence pattern.
 *
 * Matches:
 * - CSI sequences: ESC [ ... final_byte
 * - OSC sequences: ESC ] ... (ST | BEL)
 * - Simple escape sequences: ESC (single char)
 */
/* eslint-disable-next-line no-control-regex -- Intentional: matching ANSI escape sequences */
const ANSI_PATTERN = /[\u001b\u009b][[()#;?]*(?:[0-9]{1,4}(?:;[0-9]{0,4})*)?[0-9A-ORZcf-nqry=><]/g;

/**
 * Strip ANSI escape sequences from a string.
 *
 * @param str - String potentially containing ANSI escape codes
 * @returns Clean string without ANSI sequences
 */
export function stripAnsi(str: string): string {
  return str.replace(ANSI_PATTERN, '');
}

// ============================================================================
// Claude Raw Event Types
// ============================================================================

/**
 * Raw event shapes that Claude Code may emit on stderr.
 *
 * These are the actual formats Claude Code outputs, which we map to our
 * normalized AgentEvent types.
 */
export interface ClaudeRawEvent {
  /** Event type discriminator */
  type: string;

  // tool_use events
  tool?: string;
  input?: Record<string, unknown>;

  // tool_result events
  success?: boolean;
  output?: string;
  error?: string;
  duration_ms?: number;

  // assistant events
  message?: string;

  // content_block events
  content_type?: string;
  text?: string;

  // system events
  subtype?: string;
  level?: string;
  context_percent?: number;
  tokens_used?: number;
  file_path?: string;
  lines?: number;
  lines_changed?: number;
}

// ============================================================================
// ClaudeEventParser
// ============================================================================

/**
 * Events emitted by ClaudeEventParser.
 */
export interface ClaudeEventParserEvents {
  event: (event: AgentEvent) => void;
  error: (error: Error, line: string) => void;
}

/**
 * JSONL event parser for Claude Code stderr output.
 *
 * Parses newline-delimited JSON events and maps them to normalized AgentEvent types.
 * Handles partial lines by buffering until a complete line is received.
 *
 * @example
 * ```typescript
 * const parser = new ClaudeEventParser('session-123');
 *
 * parser.on('event', (event) => {
 *   console.log('Received event:', event.type);
 * });
 *
 * // Feed data from stderr
 * process.stderr.on('data', (data) => parser.push(data.toString()));
 * ```
 */
export class ClaudeEventParser extends EventEmitter {
  /** Session ID to include in emitted events */
  private readonly sessionId: string;

  /** Buffer for incomplete lines */
  private buffer: string = '';

  /** Track active tools for duration calculation */
  private toolStartTimes = new Map<string, number>();

  constructor(sessionId: string) {
    super();
    this.sessionId = sessionId;
  }

  /**
   * Push raw data from stderr into the parser.
   *
   * Data is buffered and processed line by line. Complete lines are parsed
   * as JSON and mapped to AgentEvent types. Incomplete lines are kept in
   * the buffer until more data arrives.
   *
   * @param data - Raw string data from stderr (may contain ANSI escapes)
   */
  push(data: string): void {
    // Strip ANSI escape sequences before processing
    const clean = stripAnsi(data);

    // Append to buffer
    this.buffer += clean;

    // Process complete lines
    this.processBuffer();
  }

  /**
   * Flush any remaining data in the buffer.
   *
   * Call this when the stream ends to process any final incomplete line.
   */
  flush(): void {
    if (this.buffer.trim()) {
      this.parseLine(this.buffer);
    }
    this.buffer = '';
  }

  /**
   * Reset the parser state.
   *
   * Clears the buffer and tool timing state.
   */
  reset(): void {
    this.buffer = '';
    this.toolStartTimes.clear();
  }

  /**
   * Process buffered data, extracting and parsing complete lines.
   */
  private processBuffer(): void {
    const lines = this.buffer.split('\n');

    // Keep the last (potentially incomplete) line in the buffer
    this.buffer = lines.pop() || '';

    // Process complete lines
    for (const line of lines) {
      if (line.trim()) {
        this.parseLine(line);
      }
    }
  }

  /**
   * Parse a single line as JSON and map to AgentEvent.
   */
  private parseLine(line: string): void {
    try {
      const json = JSON.parse(line) as ClaudeRawEvent;
      const event = this.mapToAgentEvent(json);

      if (event) {
        this.emit('event', event);
      }
    } catch (err) {
      // Not valid JSON - this is common for plain text output
      // Only emit error for lines that look like they should be JSON
      if (line.trimStart().startsWith('{')) {
        this.emit('error', err instanceof Error ? err : new Error(String(err)), line);
      }
      // Otherwise silently skip - it's just plain text output
    }
  }

  /**
   * Map a Claude raw event to our normalized AgentEvent type.
   *
   * @param json - Raw event from Claude Code
   * @returns Normalized AgentEvent, or null if event type is unknown/unmapped
   */
  private mapToAgentEvent(json: ClaudeRawEvent): AgentEvent | null {
    const timestamp = new Date();
    const baseFields = { sessionId: this.sessionId, timestamp };

    switch (json.type) {
      // Tool execution start
      case 'tool_use': {
        if (!json.tool) return null;

        // Track start time for duration calculation
        this.toolStartTimes.set(json.tool, Date.now());

        const event: ToolStartEvent = {
          type: 'tool_start',
          ...baseFields,
          tool: json.tool,
          args: json.input,
        };

        // Emit tool_start first
        this.emit('event', event);

        // Also emit file_read event for Read tool (after tool_start)
        if (json.tool === 'Read' && json.input?.file_path) {
          const fileEvent: FileReadEvent = {
            type: 'file_read',
            ...baseFields,
            path: String(json.input.file_path),
          };
          this.emit('event', fileEvent);
        }

        // Return null since we already emitted the event
        return null;
      }

      // Tool execution result
      case 'tool_result': {
        if (!json.tool) return null;

        // Calculate duration from start time
        const startTime = this.toolStartTimes.get(json.tool);
        const durationMs = startTime ? Date.now() - startTime : 0;
        this.toolStartTimes.delete(json.tool);

        const event: ToolEndEvent = {
          type: 'tool_end',
          ...baseFields,
          tool: json.tool,
          durationMs,
          success: json.success ?? !json.error,
          error: json.error,
        };

        // Also emit file_write event for Edit/Write tools
        if ((json.tool === 'Edit' || json.tool === 'Write') && json.success !== false) {
          // We don't have path info in tool_result, so skip if not available
          // The file_write event will be emitted if we get a dedicated file event
        }

        return event;
      }

      // Agent thinking/assistant message
      case 'assistant':
      case 'thinking': {
        const event: ThinkingEvent = {
          type: 'thinking',
          ...baseFields,
          message: json.message || json.text,
        };
        return event;
      }

      // Context window updates
      case 'system': {
        if (json.subtype === 'context' || json.context_percent !== undefined) {
          const event: ContextUpdateEvent = {
            type: 'context_update',
            ...baseFields,
            usagePercent: json.context_percent,
            tokensUsed: json.tokens_used,
          };
          return event;
        }

        // System errors
        if (json.level === 'error' && json.message) {
          const event: ErrorEvent = {
            type: 'error',
            ...baseFields,
            message: json.message,
          };
          return event;
        }

        return null;
      }

      // File operations (if emitted separately)
      case 'file_read': {
        const event: FileReadEvent = {
          type: 'file_read',
          ...baseFields,
          path: json.file_path || '',
          lines: json.lines,
        };
        return event;
      }

      case 'file_write': {
        const event: FileWriteEvent = {
          type: 'file_write',
          ...baseFields,
          path: json.file_path || '',
          linesChanged: json.lines_changed,
        };
        return event;
      }

      // Error events
      case 'error': {
        const event: ErrorEvent = {
          type: 'error',
          ...baseFields,
          message: json.message || json.error || 'Unknown error',
        };
        return event;
      }

      // Unknown event type - return null (ignored)
      default:
        return null;
    }
  }
}

// Re-export for convenience
export type { AgentEvent };
