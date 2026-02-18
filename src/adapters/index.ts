/**
 * Agent adapter exports.
 */

// Types
export type {
  AdapterCapability,
  SessionStatus,
  SessionHandle,
  HealthResult,
  DependencyStatus,
  PtyStream,
  AgentEvent,
  AgentAdapter,
} from './types.js';

// Type guards for AgentEvent
export {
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

// Claude Code adapter
export {
  ClaudeCodeAdapter,
  IGNORED_EXIT_CODES,
  getClaudeCodeAdapter,
  resetClaudeCodeAdapter,
} from './ClaudeCodeAdapter.js';

// Codex adapter
export {
  CodexAdapter,
  IGNORED_EXIT_CODES as CODEX_IGNORED_EXIT_CODES,
  getCodexAdapter,
  resetCodexAdapter,
} from './CodexAdapter.js';

// Mock adapter (for testing)
export {
  MockAdapter,
  getMockAdapter,
  resetMockAdapter,
} from './MockAdapter.js';

export type {
  MockBehavior,
  MockAdapterConfig,
} from './MockAdapter.js';

// Validation utilities
export {
  CapabilityError,
  MethodNotImplementedError,
  validateCapability,
  hasCapability,
  validateAdapterCompliance,
  assertAdapterCompliance,
  isInteractiveAdapter,
  isEventStreamAdapter,
  getAdapterCapabilities,
  getMissingCapabilities,
} from './validation.js';

// Adapter registry
export {
  AdapterRegistry,
  getAdapterRegistry,
  setAdapterRegistry,
  resetAdapterRegistry,
} from './AdapterRegistry.js';

export type {
  DependencyCheckResult,
  CapabilityValidationResult,
  AdapterRegistryOptions,
} from './AdapterRegistry.js';
