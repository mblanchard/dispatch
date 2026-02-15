/**
 * Tests for test fixtures.
 *
 * These tests verify that the test utilities work correctly
 * for creating and managing throwaway git repositories.
 */

import { describe, it, expect, afterEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import { execSync } from 'child_process';

import {
  createTestRepo,
  cleanupTestRepo,
  simpleWritePrompt,
  waitForFile,
  waitForFileContent,
  gitCommand,
  branchExists,
  getCurrentBranch,
  getChangedFiles,
  getCommitCount,
  isCliAvailable,
  type TestRepo,
} from './fixtures.js';

// Track repos created during tests for cleanup
const createdRepos: TestRepo[] = [];

afterEach(async () => {
  // Clean up all repos created during tests
  for (const repo of createdRepos) {
    try {
      await repo.cleanup();
    } catch {
      // Ignore cleanup errors in tests
    }
  }
  createdRepos.length = 0;
});

// ============================================================================
// createTestRepo Tests
// ============================================================================

describe('createTestRepo', () => {
  it('creates a git repository in temp directory', async () => {
    const repo = await createTestRepo();
    createdRepos.push(repo);

    expect(fs.existsSync(repo.path)).toBe(true);
    expect(fs.existsSync(path.join(repo.path, '.git'))).toBe(true);
  });

  it('creates repository with initial commit', async () => {
    const repo = await createTestRepo();
    createdRepos.push(repo);

    const commitCount = getCommitCount(repo.path);
    expect(commitCount).toBe(1);
  });

  it('configures git user.email and user.name', async () => {
    const repo = await createTestRepo({
      userEmail: 'custom@test.local',
      userName: 'Custom Test User',
    });
    createdRepos.push(repo);

    const email = gitCommand(repo.path, 'config user.email');
    const name = gitCommand(repo.path, 'config user.name');

    expect(email).toBe('custom@test.local');
    expect(name).toBe('Custom Test User');
  });

  it('creates default README.md when no files specified', async () => {
    const repo = await createTestRepo();
    createdRepos.push(repo);

    const readmePath = path.join(repo.path, 'README.md');
    expect(fs.existsSync(readmePath)).toBe(true);

    const content = fs.readFileSync(readmePath, 'utf-8');
    expect(content).toBe('# Test Repository\n');
  });

  it('creates specified files', async () => {
    const repo = await createTestRepo({
      files: {
        'src/index.ts': 'console.log("hello");',
        'package.json': '{"name": "test"}',
        'nested/dir/file.txt': 'nested content',
      },
    });
    createdRepos.push(repo);

    expect(fs.existsSync(path.join(repo.path, 'src/index.ts'))).toBe(true);
    expect(fs.existsSync(path.join(repo.path, 'package.json'))).toBe(true);
    expect(fs.existsSync(path.join(repo.path, 'nested/dir/file.txt'))).toBe(true);

    const indexContent = fs.readFileSync(path.join(repo.path, 'src/index.ts'), 'utf-8');
    expect(indexContent).toBe('console.log("hello");');
  });

  it('uses custom prefix for directory name', async () => {
    const repo = await createTestRepo({ prefix: 'custom-test-' });
    createdRepos.push(repo);

    expect(path.basename(repo.path).startsWith('custom-test-')).toBe(true);
  });

  it('uses specified initial branch name', async () => {
    const repo = await createTestRepo({ initialBranch: 'develop' });
    createdRepos.push(repo);

    const branch = getCurrentBranch(repo.path);
    expect(branch).toBe('develop');
  });

  it('uses main as default branch', async () => {
    const repo = await createTestRepo();
    createdRepos.push(repo);

    const branch = getCurrentBranch(repo.path);
    expect(branch).toBe('main');
  });

  it('all files are committed (clean working tree)', async () => {
    const repo = await createTestRepo({
      files: {
        'file1.txt': 'content1',
        'file2.txt': 'content2',
      },
    });
    createdRepos.push(repo);

    // Working tree should be clean
    const status = gitCommand(repo.path, 'status --porcelain');
    expect(status).toBe('');
  });
});

// ============================================================================
// cleanupTestRepo Tests
// ============================================================================

describe('cleanupTestRepo', () => {
  it('removes repository directory', async () => {
    const repo = await createTestRepo();
    const repoPath = repo.path;

    expect(fs.existsSync(repoPath)).toBe(true);

    await repo.cleanup();

    expect(fs.existsSync(repoPath)).toBe(false);
  });

  it('handles non-existent directory gracefully', async () => {
    // Should not throw
    await expect(cleanupTestRepo('/nonexistent/path/to/repo')).resolves.not.toThrow();
  });

  it('handles already-cleaned-up repo gracefully', async () => {
    const repo = await createTestRepo();

    await repo.cleanup();
    // Second cleanup should be a no-op
    await expect(repo.cleanup()).resolves.not.toThrow();
  });
});

// ============================================================================
// simpleWritePrompt Tests
// ============================================================================

describe('simpleWritePrompt', () => {
  it('generates correct prompt format', () => {
    const prompt = simpleWritePrompt('hello.txt', 'Hello, World!');

    expect(prompt).toBe('Create a file called hello.txt with the following content:\nHello, World!');
  });

  it('handles multiline content', () => {
    const prompt = simpleWritePrompt('poem.txt', 'Line 1\nLine 2\nLine 3');

    expect(prompt).toContain('Line 1\nLine 2\nLine 3');
  });

  it('handles path with directories', () => {
    const prompt = simpleWritePrompt('src/utils/helper.ts', 'export const x = 1;');

    expect(prompt).toContain('src/utils/helper.ts');
  });
});

// ============================================================================
// waitForFile Tests
// ============================================================================

describe('waitForFile', () => {
  it('returns true immediately if file exists', async () => {
    const repo = await createTestRepo({ files: { 'existing.txt': 'content' } });
    createdRepos.push(repo);

    const filePath = path.join(repo.path, 'existing.txt');
    const result = await waitForFile(filePath, 1000);

    expect(result).toBe(true);
  });

  it('returns false after timeout if file does not exist', async () => {
    const repo = await createTestRepo();
    createdRepos.push(repo);

    const filePath = path.join(repo.path, 'nonexistent.txt');
    const startTime = Date.now();
    const result = await waitForFile(filePath, 200, 50);
    const elapsed = Date.now() - startTime;

    expect(result).toBe(false);
    expect(elapsed).toBeGreaterThanOrEqual(200);
  });

  it('returns true when file is created during wait', async () => {
    const repo = await createTestRepo();
    createdRepos.push(repo);

    const filePath = path.join(repo.path, 'delayed.txt');

    // Create file after 100ms
    setTimeout(() => {
      fs.writeFileSync(filePath, 'content');
    }, 100);

    const result = await waitForFile(filePath, 1000, 50);
    expect(result).toBe(true);
  });
});

// ============================================================================
// waitForFileContent Tests
// ============================================================================

describe('waitForFileContent', () => {
  it('returns true immediately if content matches', async () => {
    const repo = await createTestRepo({ files: { 'test.txt': 'expected content' } });
    createdRepos.push(repo);

    const filePath = path.join(repo.path, 'test.txt');
    const result = await waitForFileContent(filePath, 'expected', 1000);

    expect(result).toBe(true);
  });

  it('returns false after timeout if content does not match', async () => {
    const repo = await createTestRepo({ files: { 'test.txt': 'other content' } });
    createdRepos.push(repo);

    const filePath = path.join(repo.path, 'test.txt');
    const result = await waitForFileContent(filePath, 'expected', 200, 50);

    expect(result).toBe(false);
  });

  it('returns false if file does not exist', async () => {
    const repo = await createTestRepo();
    createdRepos.push(repo);

    const filePath = path.join(repo.path, 'nonexistent.txt');
    const result = await waitForFileContent(filePath, 'anything', 200, 50);

    expect(result).toBe(false);
  });
});

// ============================================================================
// gitCommand Tests
// ============================================================================

describe('gitCommand', () => {
  it('executes git command and returns output', async () => {
    const repo = await createTestRepo();
    createdRepos.push(repo);

    const log = gitCommand(repo.path, 'log --oneline');

    expect(log).toContain('Initial commit');
  });

  it('throws on invalid command', async () => {
    const repo = await createTestRepo();
    createdRepos.push(repo);

    expect(() => gitCommand(repo.path, 'invalid-command')).toThrow();
  });

  it('trims whitespace from output', async () => {
    const repo = await createTestRepo();
    createdRepos.push(repo);

    const branch = gitCommand(repo.path, 'rev-parse --abbrev-ref HEAD');

    expect(branch).toBe('main');
    expect(branch).not.toMatch(/^\s/);
    expect(branch).not.toMatch(/\s$/);
  });
});

// ============================================================================
// branchExists Tests
// ============================================================================

describe('branchExists', () => {
  it('returns true for existing branch', async () => {
    const repo = await createTestRepo();
    createdRepos.push(repo);

    expect(branchExists(repo.path, 'main')).toBe(true);
  });

  it('returns false for non-existent branch', async () => {
    const repo = await createTestRepo();
    createdRepos.push(repo);

    expect(branchExists(repo.path, 'nonexistent')).toBe(false);
  });

  it('returns true for newly created branch', async () => {
    const repo = await createTestRepo();
    createdRepos.push(repo);

    execSync('git branch feature/test', { cwd: repo.path, stdio: 'pipe' });

    expect(branchExists(repo.path, 'feature/test')).toBe(true);
  });
});

// ============================================================================
// getCurrentBranch Tests
// ============================================================================

describe('getCurrentBranch', () => {
  it('returns current branch name', async () => {
    const repo = await createTestRepo({ initialBranch: 'develop' });
    createdRepos.push(repo);

    expect(getCurrentBranch(repo.path)).toBe('develop');
  });

  it('reflects branch after checkout', async () => {
    const repo = await createTestRepo();
    createdRepos.push(repo);

    execSync('git checkout -b feature/new', { cwd: repo.path, stdio: 'pipe' });

    expect(getCurrentBranch(repo.path)).toBe('feature/new');
  });
});

// ============================================================================
// getChangedFiles Tests
// ============================================================================

describe('getChangedFiles', () => {
  it('returns empty array for clean working tree', async () => {
    const repo = await createTestRepo();
    createdRepos.push(repo);

    expect(getChangedFiles(repo.path)).toEqual([]);
  });

  it('returns changed files after modification', async () => {
    const repo = await createTestRepo({ files: { 'test.txt': 'original' } });
    createdRepos.push(repo);

    fs.writeFileSync(path.join(repo.path, 'test.txt'), 'modified');

    const changed = getChangedFiles(repo.path);
    expect(changed).toContain('test.txt');
  });
});

// ============================================================================
// getCommitCount Tests
// ============================================================================

describe('getCommitCount', () => {
  it('returns 1 for initial commit', async () => {
    const repo = await createTestRepo();
    createdRepos.push(repo);

    expect(getCommitCount(repo.path)).toBe(1);
  });

  it('increments with additional commits', async () => {
    const repo = await createTestRepo();
    createdRepos.push(repo);

    fs.writeFileSync(path.join(repo.path, 'new.txt'), 'content');
    execSync('git add -A && git commit -m "Second commit"', {
      cwd: repo.path,
      stdio: 'pipe',
    });

    expect(getCommitCount(repo.path)).toBe(2);
  });
});

// ============================================================================
// isCliAvailable Tests
// ============================================================================

describe('isCliAvailable', () => {
  it('returns true for git (should always be available)', () => {
    expect(isCliAvailable('git')).toBe(true);
  });

  it('returns false for non-existent command', () => {
    expect(isCliAvailable('definitely-not-a-real-command-xyz123')).toBe(false);
  });
});
