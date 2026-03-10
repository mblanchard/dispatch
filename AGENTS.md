# Agents

## Cursor Cloud specific instructions

**Product:** Dispatch is a Node.js/TypeScript agent orchestration service that accepts work contracts over HTTP and dispatches them to AI coding agent CLIs (Claude Code, Codex) in isolated git worktrees. SQLite is embedded via `better-sqlite3`; no external databases are needed.

**Standard commands** are in `package.json` scripts and `README.md` Quick Start — reference those for `npm run dev`, `npm run test`, `npm run lint`, `npm run build`, etc.

### Running the dev server

- Copy `config.example.json` to `config.json` if it does not exist before starting.
- Start with `npm run dev` (port 3001). Use `LOG_FORMAT=pretty` for human-readable logs.
- The `/health` endpoint will report `"unhealthy"` if Claude Code / Codex CLIs are not installed — this is expected in cloud environments. The `mock` adapter is always healthy and sufficient for testing the dispatch lifecycle.

### Testing

- `npm run test` runs all unit + integration tests via Vitest (~1400 tests). E2E tests requiring real CLIs are auto-skipped when CLIs are absent.
- 2 pre-existing test failures exist in `src/integration/phase3-validation.test.ts` (Codex `buildArgs` signature tests). These are not environment issues.
- Work submissions can be tested with `agent_type: "mock"` against any git repo (e.g. a temp repo created with `git init`).

### Native dependencies

- `better-sqlite3` and `node-pty` require native compilation. `npm install` handles this automatically with the pre-installed build tools (Python 3, make, g++).
