# Contributing to Dispatch

This document outlines the code quality standards and processes established during the production remediation project.

## Verification Separation Process

**Critical:** Verification tasks should be performed by a different agent/session than the implementing agent, or use automated checks that cannot be subjectively bypassed.

### Why Separation Matters

When the same agent implements and verifies their own work:
- There's implicit bias toward confirming correctness
- Subtle bugs may be overlooked due to mental model familiarity
- "Works on my machine" syndrome is amplified

### Acceptable Verification Approaches

1. **Different Agent/Session**: Have a separate Claude Code or Codex session review and run verification tests
2. **Automated CI Checks**: Use ESLint, TypeScript strict mode, and test suites that fail objectively
3. **Integration Tests with Real Dependencies**: Tests that exercise actual CLI tools and system behavior
4. **Strict Mock Validation**: Mock adapters that fail when called with wrong parameters (e.g., wrong session ID)

### Anti-Patterns to Avoid

- Implementation agent "verifying" by re-running the same tests they wrote
- Manual verification steps that rely on subjective assessment
- Mocked tests that can't detect real integration issues

## Code Quality Standards

### File Size Limits

- **Maximum 400 lines of code** per file (excluding blanks and comments)
- Enforced by ESLint `max-lines` rule in CI
- Test files (`*.test.ts`) and test utilities (`src/test/*`) are exempt
- If a file exceeds 400 lines, refactor into smaller cohesive modules

### Structured Logging

All production code must use **pino** structured logging:

```typescript
import { createLogger } from '../logging/index.js';

const logger = createLogger('ServiceName');

// Good: structured data
logger.info({ sessionId, status }, 'Session state changed');

// Bad: string interpolation
console.log(`Session ${sessionId} changed to ${status}`);
```

Benefits:
- Correlation IDs for request tracing
- JSON output for log aggregation
- Configurable log levels via `LOG_LEVEL` env var
- Pretty printing in development via `LOG_FORMAT=pretty`

### TypeScript Strict Mode

- `strict: true` in tsconfig.json is mandatory
- No unsafe `as` type casts for session data
- Use explicit types like `SessionCompletionEvent` instead of `as SessionRecord`

### Error Handling

- Services should use typed error classes (e.g., `DatabaseError`, `AdapterError`)
- Always include context in error messages
- Log errors with structured data before re-throwing

## Testing Requirements

### Test Categories

1. **Unit Tests** (`*.test.ts`): Test individual functions/classes in isolation
2. **Integration Tests** (`src/integration/*.test.ts`): Test component interactions with real or minimal mocking
3. **E2E Tests** (`e2e-*.test.ts`): Test full system with real CLI tools

### Real Adapter Tests

For adapter validation, use real CLI tools where possible:

```typescript
// Good: verifies actual CLI behavior
const adapter = new ClaudeCodeAdapter();
const isHealthy = await adapter.checkHealth();
expect(isHealthy.installed).toBe(true);
expect(isHealthy.version).toMatch(/^\d+\.\d+/);

// Bad: mock returns whatever you tell it
const mockAdapter = { checkHealth: vi.fn().mockResolvedValue({ installed: true }) };
```

### Strict Mock Adapters

When mocking is necessary, use strict mocks that validate inputs:

```typescript
// StrictMockAdapter fails if stop() is called with wrong ID
const strictAdapter = new StrictMockAdapter(['session-123']);
await strictAdapter.stop('session-456'); // Throws AssertionError
```

### Critical Path Coverage

These paths require integration tests with real or strict-mock dependencies:

- Session lifecycle: start → running → complete/cancelled
- Timeout enforcement across adapter types
- Graceful shutdown sequence
- Worktree cleanup on Windows (process termination, retry-with-backoff)
- Crash recovery for queued sessions

## PR Checklist

Before submitting a pull request, verify:

### Automated Checks (CI will enforce)

- [ ] TypeScript compiles with no errors (`npm run build`)
- [ ] All unit tests pass (`npm test`)
- [ ] No files exceed 400 LOC (`npm run lint`)
- [ ] No `console.log` statements in production code

### Manual Verification (reviewer should check)

- [ ] Changes match the documented requirements
- [ ] New functionality has corresponding tests
- [ ] Error paths are handled and logged appropriately
- [ ] No unsafe type casts (`as SessionRecord`, etc.)

### For Session/Lifecycle Changes

- [ ] Termination path tests exist (cancel, timeout, shutdown)
- [ ] Multi-adapter scenarios are tested (Claude Code + Codex)
- [ ] Windows-specific behavior is tested (process termination, file locking)

### For API Changes

- [ ] Authentication is enforced on mutation endpoints
- [ ] Route contract matches documentation
- [ ] Error responses include actionable messages

## Environment Variables

| Variable | Purpose | Default |
|----------|---------|---------|
| `LOG_LEVEL` | Logging verbosity (trace/debug/info/warn/error) | `info` |
| `LOG_FORMAT` | Log output format (json/pretty) | `json` |
| `DISPATCH_API_TOKEN` | Static auth token for mutations | (none - allows all) |
| `DISPATCH_MIGRATIONS_PATH` | Custom migrations directory | `./migrations` |

## Architecture Principles

### Single Ownership

Each resource should have exactly one service responsible for its lifecycle:

- `WorktreeCleanupService` owns worktree cleanup (not SessionManager)
- `TimeoutService` owns timeout enforcement
- `ShutdownService` owns graceful shutdown orchestration

### Adapter Registry Pattern

Use `AdapterRegistry` to resolve the correct adapter per session:

```typescript
// Good: registry resolves based on session's agent_type
const adapter = registry.get(session.workContract.agent_type ?? 'claude-code');
await adapter.stop(session.id);

// Bad: assumes single adapter type
await this.adapter.stop(session.id);
```

### Event-Driven Lifecycle

Session completion flows through events, not direct calls:

```
SessionManager.emit('sessionCompleted', event)
    → WorktreeCleanupService.onSessionComplete(event)
    → WorkQueueService (processNext)
```

This decouples services and allows flexible orchestration.
