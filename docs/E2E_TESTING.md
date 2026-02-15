# End-to-End Agent Testing

## Overview

Dispatch includes end-to-end tests that validate the complete pipeline:

```
Work Contract → Agent Execution → File Output → Git Diff Capture
```

These tests run **real agent CLIs** (Claude Code, Codex) against throwaway
git repositories, proving the system works as designed.

## Prerequisites

### Claude Code CLI

Install and authenticate the Claude Code CLI:

```bash
# Install
npm install -g @anthropic-ai/claude-code

# Authenticate (run once interactively)
claude auth login
```

### Codex CLI

Install and authenticate the Codex CLI:

```bash
# Install
npm install -g @openai/codex

# Authenticate (run once interactively)
codex auth login
```

### Both CLIs Must Be Authenticated

Before running E2E tests, ensure both CLIs have completed authentication.
Run each CLI manually once to complete any OAuth flows or API key setup:

```bash
# Verify Claude is ready
claude --version

# Verify Codex is ready
codex --version
```

## Running E2E Tests

### Run All E2E Tests

```bash
npm run test:e2e
```

### Run Only Claude Code Tests

```bash
npm run test:e2e:claude
```

### Run Only Codex Tests

```bash
npm run test:e2e:codex
```

### Run E2E Tests with Verbose Output

```bash
npm run test:e2e -- --reporter=verbose
```

## Expected Behavior

### Test Execution

- Tests create temporary git repositories in the system temp directory
- Each test takes 30-120 seconds depending on agent response time
- Tests clean up after themselves (repos deleted on success or failure)
- Tests use unique ports to avoid conflicts with running servers

### Resource Usage

- Memory: ~200MB per agent session
- CPU: Moderate during agent execution
- Network: Required for agent API calls
- Disk: Minimal (temp repos are small)

### Terminal Output

When tests pass:
```
 ✓ Claude Code E2E > executes prompt and produces file output (45.2s)
 ✓ Claude Code E2E > handles agent failure gracefully (12.1s)
 ✓ Codex E2E > executes prompt and produces file output (38.7s)
 ✓ Codex E2E > handles agent failure gracefully (8.4s)
```

When CLIs are not installed:
```
 ⊘ Claude Code E2E (skipped)
 ⊘ Codex E2E (skipped)
```

## CI Behavior

If CLIs are not installed, tests are automatically skipped using Vitest's
`skipIf` feature. This allows CI pipelines to run without agent CLIs installed
while still validating all other functionality.

### GitHub Actions Example

```yaml
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: '20'
      - run: npm ci
      - run: npm test
      # E2E tests will be skipped if CLIs are not installed
```

### Running E2E in CI (When CLIs Are Available)

If your CI environment has the CLIs installed and authenticated:

```yaml
jobs:
  e2e:
    runs-on: ubuntu-latest
    env:
      ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
      OPENAI_API_KEY: ${{ secrets.OPENAI_API_KEY }}
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: '20'
      - run: npm ci
      - run: npm install -g @anthropic-ai/claude-code @openai/codex
      - run: npm run test:e2e
```

## Troubleshooting

### Test Hangs

**Symptom**: Test appears stuck, no output for several minutes.

**Cause**: Agent may be waiting for input or authentication.

**Solution**:
1. Ensure `mode: 'automated'` is set in the work contract
2. Verify CLI is authenticated (run manually first)
3. Check for interactive prompts in agent output

### File Not Created

**Symptom**: Test fails with "Neither file exists nor diff stats captured"

**Cause**: Agent did not create the expected file.

**Solution**:
1. Check agent output for errors
2. Simplify the prompt (agents can be unpredictable)
3. Increase timeout if agent is slow
4. Verify working directory permissions

### Permission Denied

**Symptom**: Error creating temp directory or test repo.

**Cause**: Temp directory may be read-only or full.

**Solution**:
1. Check `TMPDIR` or `TMP` environment variable
2. Ensure sufficient disk space
3. Run with elevated permissions if needed

### Agent Authentication Failed

**Symptom**: Agent exits immediately with auth error.

**Cause**: CLI not authenticated or token expired.

**Solution**:
1. Run `claude auth login` or `codex auth login` manually
2. Check API key environment variables
3. Verify network connectivity

### Windows-Specific Issues

**Symptom**: Tests fail on Windows with permission or path errors.

**Cause**: Windows file locking or path separator issues.

**Solution**:
1. Close any programs that might lock temp files
2. Ensure test cleanup completed (retry after delay)
3. Check for antivirus interference

### Port Conflicts

**Symptom**: Server fails to start with "port in use" error.

**Cause**: Previous test didn't clean up, or another server is running.

**Solution**:
1. Kill any running Dispatch servers
2. Wait a few seconds and retry
3. Check for zombie node processes

## Test Architecture

### Test Fixtures

Tests use the `createTestRepo` fixture from `src/test/fixtures.ts`:

```typescript
import { createTestRepo, isCliAvailable } from '../test/fixtures.js';

// Check CLI availability
if (!isCliAvailable('claude')) {
  // Skip tests
}

// Create isolated test repo
const repo = await createTestRepo({
  files: {
    'README.md': '# Test',
  },
});

// Use repo.path for tests

// Clean up
await repo.cleanup();
```

### Work Contract Structure

E2E tests submit minimal work contracts:

```typescript
const contract: WorkContract = {
  task_id: `e2e-${Date.now()}`,
  agent_type: 'claude-code', // or 'codex'
  mode: 'automated',         // Required for headless execution
  kind: 'implement',
  repo: testRepo.path,
  input: {
    prompt: 'Create hello.txt containing "Hello, World!"',
  },
};
```

### Session Polling

Tests poll for session completion:

```typescript
async function waitForSessionComplete(
  app: Express,
  sessionId: string,
  timeoutMs: number
): Promise<SessionStatusResponse> {
  const start = Date.now();

  while (Date.now() - start < timeoutMs) {
    const response = await request(app).get(`/work/${sessionId}`);
    const session = response.body;

    if (['completed', 'failed', 'cancelled'].includes(session.status)) {
      return session;
    }

    await new Promise(r => setTimeout(r, 1000));
  }

  throw new Error('Timeout');
}
```

## Adding New Agent Tests

To add E2E tests for a new agent adapter:

1. Create `src/integration/e2e-{agent}.test.ts`
2. Follow the existing Claude/Codex test patterns
3. Add CLI availability check using `isCliAvailable('{cli-name}')`
4. Use `describe.skipIf(!available)` for graceful skipping
5. Use unique port number to avoid conflicts
6. Add npm script in `package.json` if desired

## Related Documentation

- [PLAN.md](../PLAN.md) - Project architecture and phases
- [Adapter Implementation](../src/adapters/) - Agent adapter source code
- [Test Fixtures](../src/test/fixtures.ts) - Test utility functions
