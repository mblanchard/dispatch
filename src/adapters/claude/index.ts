/**
 * Claude Code adapter internal modules.
 *
 * These are adapter-specific implementations that handle Claude Code's
 * particular event formats and behaviors.
 */

export { ClaudeEventParser, stripAnsi } from './EventParser.js';
export type { ClaudeRawEvent, ClaudeEventParserEvents } from './EventParser.js';

export { InteractiveSession } from './InteractiveSession.js';
export { AutomatedSession } from './AutomatedSession.js';

export {
  IGNORED_EXIT_CODES,
  GRACEFUL_STOP_TIMEOUT_MS,
  MAX_HISTORY_SIZE,
  DEFAULT_COLS,
  DEFAULT_ROWS,
  isInteractiveState,
  isAutomatedState,
} from './types.js';

export type {
  AutomatedSessionState,
  InteractiveSessionState,
  AnySessionState,
  SessionConfig,
  SessionStartResult,
} from './types.js';
