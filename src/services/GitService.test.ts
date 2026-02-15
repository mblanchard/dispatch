/**
 * Tests for GitService.
 *
 * Uses real git repositories in temporary directories.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { GitService, resetGitService, getGitService } from './GitService.js';

// ============================================================================
// Test Helpers
// ============================================================================

/**
 * Create a temporary directory for testing.
 */
function createTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'gitservice-test-'));
}

/**
 * Clean up a temporary directory.
 */
function cleanupTempDir(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // Ignore cleanup errors
  }
}

/**
 * Initialize a git repository with an initial commit.
 */
function initGitRepo(dir: string): void {
  execSync('git init', { cwd: dir, stdio: 'pipe' });
  execSync('git config user.email "test@test.com"', { cwd: dir, stdio: 'pipe' });
  execSync('git config user.name "Test User"', { cwd: dir, stdio: 'pipe' });

  // Create an initial commit
  fs.writeFileSync(path.join(dir, 'README.md'), '# Test Repo\n');
  execSync('git add -A', { cwd: dir, stdio: 'pipe' });
  execSync('git commit -m "Initial commit"', { cwd: dir, stdio: 'pipe' });
}

/**
 * Check if a branch exists.
 */
function branchExists(dir: string, branch: string): boolean {
  try {
    execSync(`git rev-parse --verify ${branch}`, { cwd: dir, stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
}

// ============================================================================
// Tests
// ============================================================================

describe('GitService', () => {
  let tempDir: string;
  let repoDir: string;
  let dataDir: string;
  let gitService: GitService;

  beforeEach(() => {
    resetGitService();

    // Create temp directories
    tempDir = createTempDir();
    repoDir = path.join(tempDir, 'repo');
    dataDir = path.join(tempDir, 'data');

    fs.mkdirSync(repoDir);
    fs.mkdirSync(dataDir);

    // Initialize git repo
    initGitRepo(repoDir);

    // Create service instance
    gitService = new GitService(dataDir);
  });

  afterEach(() => {
    cleanupTempDir(tempDir);
  });

  // ==========================================================================
  // Worktree Creation Tests
  // ==========================================================================

  describe('createWorktree', () => {
    it('creates worktree from main branch (no project_id)', () => {
      const sessionId = 'test-session-1';
      const result = gitService.createWorktree(repoDir, sessionId);

      expect(result.success).toBe(true);
      expect(result.worktreePath).toBe(path.join(dataDir, 'worktrees', sessionId));
      expect(result.branch).toBe(`dispatch/${sessionId}`);
      expect(fs.existsSync(result.worktreePath!)).toBe(true);

      // Verify branch was created
      expect(branchExists(repoDir, `dispatch/${sessionId}`)).toBe(true);
    });

    it('creates worktree from project branch (with project_id)', () => {
      const sessionId = 'test-session-2';
      const projectId = 'my-project';
      const result = gitService.createWorktree(repoDir, sessionId, { projectId });

      expect(result.success).toBe(true);
      expect(result.worktreePath).toBe(path.join(dataDir, 'worktrees', sessionId));
      expect(result.branch).toBe(`dispatch/${sessionId}`);

      // Verify project branch was created
      expect(branchExists(repoDir, `project/${projectId}`)).toBe(true);

      // Verify session branch was created
      expect(branchExists(repoDir, `dispatch/${sessionId}`)).toBe(true);
    });

    it('creates project branch if it does not exist', () => {
      const projectId = 'new-project';
      const sessionId = 'test-session-3';

      // Project branch should not exist initially
      expect(branchExists(repoDir, `project/${projectId}`)).toBe(false);

      const result = gitService.createWorktree(repoDir, sessionId, { projectId });

      expect(result.success).toBe(true);
      // Project branch should now exist
      expect(branchExists(repoDir, `project/${projectId}`)).toBe(true);
    });

    it('uses custom base branch when specified', () => {
      const sessionId = 'test-session-4';

      // Create a custom branch
      execSync('git branch custom-base', { cwd: repoDir, stdio: 'pipe' });

      const result = gitService.createWorktree(repoDir, sessionId, { baseBranch: 'custom-base' });

      expect(result.success).toBe(true);
      expect(result.branch).toBe(`dispatch/${sessionId}`);
    });

    it('returns error for non-existent repo', () => {
      const result = gitService.createWorktree('/nonexistent/path', 'session-x');

      expect(result.success).toBe(false);
      expect(result.error).toContain('Not a git repository');
    });

    it('returns error for non-git directory', () => {
      const nonGitDir = path.join(tempDir, 'not-a-repo');
      fs.mkdirSync(nonGitDir);

      const result = gitService.createWorktree(nonGitDir, 'session-x');

      expect(result.success).toBe(false);
      expect(result.error).toContain('Not a git repository');
    });

    it('creates worktrees directory if it does not exist', () => {
      const worktreesDir = path.join(dataDir, 'worktrees');
      expect(fs.existsSync(worktreesDir)).toBe(false);

      const result = gitService.createWorktree(repoDir, 'session-mkdir');

      expect(result.success).toBe(true);
      expect(fs.existsSync(worktreesDir)).toBe(true);
    });
  });

  // ==========================================================================
  // Worktree Removal Tests
  // ==========================================================================

  describe('removeWorktree', () => {
    it('removes worktree successfully', () => {
      // Create a worktree first
      const sessionId = 'remove-test';
      const createResult = gitService.createWorktree(repoDir, sessionId);
      expect(createResult.success).toBe(true);

      const worktreePath = createResult.worktreePath!;
      expect(fs.existsSync(worktreePath)).toBe(true);

      // Remove it
      const removeResult = gitService.removeWorktree(worktreePath);

      expect(removeResult.success).toBe(true);
      expect(fs.existsSync(worktreePath)).toBe(false);
    });

    it('handles non-existent worktree gracefully', () => {
      const result = gitService.removeWorktree('/nonexistent/worktree');

      expect(result.success).toBe(true);
    });

    it('cleans up regular directory (not a worktree)', () => {
      const regularDir = path.join(tempDir, 'regular-dir');
      fs.mkdirSync(regularDir);
      fs.writeFileSync(path.join(regularDir, 'file.txt'), 'test');

      const result = gitService.removeWorktree(regularDir);

      expect(result.success).toBe(true);
      expect(fs.existsSync(regularDir)).toBe(false);
    });
  });

  // ==========================================================================
  // Commit and Push Tests
  // ==========================================================================

  describe('commitAndPush', () => {
    it('commits all changes', () => {
      // Create a worktree
      const sessionId = 'commit-test';
      const createResult = gitService.createWorktree(repoDir, sessionId);
      expect(createResult.success).toBe(true);

      const worktreePath = createResult.worktreePath!;

      // Make changes
      fs.writeFileSync(path.join(worktreePath, 'new-file.txt'), 'new content');

      // Set up a bare remote for push testing
      const bareDir = path.join(tempDir, 'bare.git');
      execSync(`git clone --bare "${repoDir}" "${bareDir}"`, { stdio: 'pipe' });
      execSync(`git remote add origin "${bareDir}"`, { cwd: worktreePath, stdio: 'pipe' });

      const result = gitService.commitAndPush(worktreePath, 'Test commit message');

      expect(result.success).toBe(true);
      expect(result.commitSha).toBeDefined();
      expect(result.commitSha?.length).toBe(40); // Full SHA
      expect(result.branch).toBe(`dispatch/${sessionId}`);
    });

    it('handles no changes gracefully', () => {
      // Create a worktree without making changes
      const sessionId = 'no-changes-test';
      const createResult = gitService.createWorktree(repoDir, sessionId);
      expect(createResult.success).toBe(true);

      const worktreePath = createResult.worktreePath!;

      const result = gitService.commitAndPush(worktreePath, 'No changes');

      expect(result.success).toBe(true);
      expect(result.noChanges).toBe(true);
    });

    it('escapes special characters in commit message', () => {
      // Create a worktree
      const sessionId = 'escape-test';
      const createResult = gitService.createWorktree(repoDir, sessionId);
      const worktreePath = createResult.worktreePath!;

      // Make changes
      fs.writeFileSync(path.join(worktreePath, 'test.txt'), 'content');

      // Set up bare remote
      const bareDir = path.join(tempDir, 'bare2.git');
      execSync(`git clone --bare "${repoDir}" "${bareDir}"`, { stdio: 'pipe' });
      execSync(`git remote add origin "${bareDir}"`, { cwd: worktreePath, stdio: 'pipe' });

      const result = gitService.commitAndPush(worktreePath, 'Message with "quotes" and special $chars');

      expect(result.success).toBe(true);
    });
  });

  // ==========================================================================
  // Merge Tests
  // ==========================================================================

  describe('mergeToProjectBranch', () => {
    it('merges session branch to project branch', () => {
      const projectId = 'merge-project';
      const sessionId = 'merge-session';

      // Set up a bare remote for push testing
      const bareDir = path.join(tempDir, 'merge-bare.git');
      execSync(`git clone --bare "${repoDir}" "${bareDir}"`, { stdio: 'pipe' });
      execSync(`git remote add origin "${bareDir}"`, { cwd: repoDir, stdio: 'pipe' });

      // Create worktree for project work
      const createResult = gitService.createWorktree(repoDir, sessionId, { projectId });
      expect(createResult.success).toBe(true);

      const worktreePath = createResult.worktreePath!;

      // Make changes and commit in worktree
      fs.writeFileSync(path.join(worktreePath, 'feature.txt'), 'feature content');
      execSync('git add -A', { cwd: worktreePath, stdio: 'pipe' });
      execSync('git commit -m "Add feature"', { cwd: worktreePath, stdio: 'pipe' });

      // Remove worktree first (merge happens after session is complete)
      gitService.removeWorktree(worktreePath);

      // Merge to project branch
      const mergeResult = gitService.mergeToProjectBranch(repoDir, `dispatch/${sessionId}`, projectId);

      expect(mergeResult.success).toBe(true);
      expect(mergeResult.branch).toBe(`project/${projectId}`);
      expect(mergeResult.commitSha).toBeDefined();
    });

    it('returns error when session branch does not exist', () => {
      const projectId = 'merge-project-2';
      gitService.ensureProjectBranch(repoDir, projectId);

      const result = gitService.mergeToProjectBranch(repoDir, 'dispatch/nonexistent', projectId);

      expect(result.success).toBe(false);
      expect(result.error).toBeDefined();
    });
  });

  // ==========================================================================
  // Diff Tests
  // ==========================================================================

  describe('getDiffStat', () => {
    it('returns accurate counts', () => {
      // Create a worktree
      const sessionId = 'diff-stat-test';
      const createResult = gitService.createWorktree(repoDir, sessionId);
      const worktreePath = createResult.worktreePath!;

      // Make changes
      fs.writeFileSync(path.join(worktreePath, 'new1.txt'), 'line1\nline2\nline3\n');
      fs.writeFileSync(path.join(worktreePath, 'new2.txt'), 'line1\n');

      // Stage changes so diff HEAD shows them
      execSync('git add -A', { cwd: worktreePath, stdio: 'pipe' });

      const stat = gitService.getDiffStat(worktreePath);

      expect(stat.filesChanged).toBe(2);
      expect(stat.insertions).toBe(4); // 3 + 1
      expect(stat.deletions).toBe(0);
    });

    it('returns zeros for no changes', () => {
      const sessionId = 'diff-stat-empty';
      const createResult = gitService.createWorktree(repoDir, sessionId);
      const worktreePath = createResult.worktreePath!;

      const stat = gitService.getDiffStat(worktreePath);

      expect(stat.filesChanged).toBe(0);
      expect(stat.insertions).toBe(0);
      expect(stat.deletions).toBe(0);
    });

    it('counts both insertions and deletions', () => {
      const sessionId = 'diff-stat-modify';
      const createResult = gitService.createWorktree(repoDir, sessionId);
      const worktreePath = createResult.worktreePath!;

      // Modify existing file
      fs.writeFileSync(path.join(worktreePath, 'README.md'), 'Modified content\n');
      execSync('git add -A', { cwd: worktreePath, stdio: 'pipe' });

      const stat = gitService.getDiffStat(worktreePath);

      expect(stat.filesChanged).toBe(1);
      expect(stat.insertions).toBeGreaterThan(0);
      expect(stat.deletions).toBeGreaterThan(0);
    });
  });

  describe('getDiff', () => {
    it('returns full diff content', () => {
      const sessionId = 'diff-content-test';
      const createResult = gitService.createWorktree(repoDir, sessionId);
      const worktreePath = createResult.worktreePath!;

      // Make changes
      fs.writeFileSync(path.join(worktreePath, 'new-file.txt'), 'hello world\n');
      execSync('git add -A', { cwd: worktreePath, stdio: 'pipe' });

      const diff = gitService.getDiff(worktreePath);

      expect(diff).toContain('new-file.txt');
      expect(diff).toContain('hello world');
    });

    it('truncates large diffs', () => {
      const sessionId = 'diff-truncate-test';
      const createResult = gitService.createWorktree(repoDir, sessionId);
      const worktreePath = createResult.worktreePath!;

      // Create a large file
      const largeContent = 'x'.repeat(10000);
      fs.writeFileSync(path.join(worktreePath, 'large.txt'), largeContent);
      execSync('git add -A', { cwd: worktreePath, stdio: 'pipe' });

      const diff = gitService.getDiff(worktreePath, 100);

      expect(diff.length).toBeLessThanOrEqual(120); // 100 + truncation message
      expect(diff).toContain('truncated');
    });

    it('returns empty string for no changes', () => {
      const sessionId = 'diff-empty-test';
      const createResult = gitService.createWorktree(repoDir, sessionId);
      const worktreePath = createResult.worktreePath!;

      const diff = gitService.getDiff(worktreePath);

      expect(diff).toBe('');
    });
  });

  // ==========================================================================
  // Branch Utilities Tests
  // ==========================================================================

  describe('branchExists', () => {
    it('returns true for existing branch', () => {
      // main/master should exist
      const mainExists = gitService.branchExists(repoDir, 'main') || gitService.branchExists(repoDir, 'master');
      expect(mainExists).toBe(true);
    });

    it('returns false for non-existent branch', () => {
      expect(gitService.branchExists(repoDir, 'nonexistent-branch')).toBe(false);
    });
  });

  describe('ensureProjectBranch', () => {
    it('creates branch if it does not exist', () => {
      const projectId = 'new-ensure-project';
      expect(branchExists(repoDir, `project/${projectId}`)).toBe(false);

      const branch = gitService.ensureProjectBranch(repoDir, projectId);

      expect(branch).toBe(`project/${projectId}`);
      expect(branchExists(repoDir, `project/${projectId}`)).toBe(true);
    });

    it('returns existing branch without creating duplicate', () => {
      const projectId = 'existing-project';

      // Create the branch first
      execSync(`git branch project/${projectId}`, { cwd: repoDir, stdio: 'pipe' });

      const branch = gitService.ensureProjectBranch(repoDir, projectId);

      expect(branch).toBe(`project/${projectId}`);
    });
  });

  describe('listWorktrees', () => {
    it('lists all worktrees including main repo', () => {
      // Initially just the main repo
      const initialList = gitService.listWorktrees(repoDir);
      expect(initialList.length).toBeGreaterThanOrEqual(1);

      // Create a worktree
      gitService.createWorktree(repoDir, 'list-test-1');

      const afterCreate = gitService.listWorktrees(repoDir);
      expect(afterCreate.length).toBe(initialList.length + 1);
    });

    it('returns empty array for non-repo', () => {
      const nonGitDir = path.join(tempDir, 'non-git');
      fs.mkdirSync(nonGitDir);

      const list = gitService.listWorktrees(nonGitDir);

      expect(list).toEqual([]);
    });
  });

  // ==========================================================================
  // Singleton Tests
  // ==========================================================================

  describe('singleton', () => {
    it('getGitService returns same instance', () => {
      resetGitService();

      const instance1 = getGitService(dataDir);
      const instance2 = getGitService(dataDir);

      expect(instance1).toBe(instance2);
    });

    it('resetGitService clears the instance', () => {
      const instance1 = getGitService(dataDir);
      resetGitService();
      const instance2 = getGitService(dataDir);

      expect(instance1).not.toBe(instance2);
    });
  });

  // ==========================================================================
  // Edge Case Tests
  // ==========================================================================

  describe('edge cases', () => {
    it('handles repo with master instead of main', () => {
      // Create a repo with master as default
      const masterRepoDir = path.join(tempDir, 'master-repo');
      fs.mkdirSync(masterRepoDir);
      execSync('git init --initial-branch=master', { cwd: masterRepoDir, stdio: 'pipe' });
      execSync('git config user.email "test@test.com"', { cwd: masterRepoDir, stdio: 'pipe' });
      execSync('git config user.name "Test User"', { cwd: masterRepoDir, stdio: 'pipe' });
      fs.writeFileSync(path.join(masterRepoDir, 'README.md'), '# Test\n');
      execSync('git add -A', { cwd: masterRepoDir, stdio: 'pipe' });
      execSync('git commit -m "Initial"', { cwd: masterRepoDir, stdio: 'pipe' });

      const result = gitService.createWorktree(masterRepoDir, 'master-test');

      expect(result.success).toBe(true);
      expect(result.branch).toBe('dispatch/master-test');
    });

    it('handles concurrent worktree creation for same repo', () => {
      const results = [
        gitService.createWorktree(repoDir, 'concurrent-1'),
        gitService.createWorktree(repoDir, 'concurrent-2'),
        gitService.createWorktree(repoDir, 'concurrent-3'),
      ];

      for (const result of results) {
        expect(result.success).toBe(true);
        expect(fs.existsSync(result.worktreePath!)).toBe(true);
      }
    });
  });
});
