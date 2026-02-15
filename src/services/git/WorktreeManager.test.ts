/**
 * Tests for WorktreeManager, focusing on retry behavior during removal.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import { execSync } from 'child_process';
import { WorktreeManager } from './WorktreeManager.js';

// Mock fs and child_process
vi.mock('fs');
vi.mock('child_process');

describe('WorktreeManager', () => {
  let manager: WorktreeManager;
  const dataDir = '/test/data';

  beforeEach(() => {
    vi.resetAllMocks();
    manager = new WorktreeManager(dataDir);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('removeWorktree', () => {
    describe('retry behavior', () => {
      it('succeeds immediately when rmSync works on first try', () => {
        const worktreePath = '/test/worktree';

        // Not a git worktree (getGitDir returns null)
        vi.mocked(execSync).mockImplementation(() => {
          throw new Error('Not in git repo');
        });
        vi.mocked(fs.existsSync).mockReturnValue(true);
        vi.mocked(fs.rmSync).mockReturnValue(undefined);

        const result = manager.removeWorktree(worktreePath);

        expect(result.success).toBe(true);
        expect(fs.rmSync).toHaveBeenCalledTimes(1);
        expect(fs.rmSync).toHaveBeenCalledWith(worktreePath, {
          recursive: true,
          force: true,
        });
      });

      it('retries on EBUSY error and succeeds', () => {
        const worktreePath = '/test/worktree';
        const ebusyError = new Error('EBUSY: resource busy or locked');
        (ebusyError as NodeJS.ErrnoException).code = 'EBUSY';

        // Not a git worktree
        vi.mocked(execSync).mockImplementation(() => {
          throw new Error('Not in git repo');
        });
        vi.mocked(fs.existsSync).mockReturnValue(true);

        // Fail twice with EBUSY, then succeed
        vi.mocked(fs.rmSync)
          .mockImplementationOnce(() => { throw ebusyError; })
          .mockImplementationOnce(() => { throw ebusyError; })
          .mockReturnValue(undefined);

        const result = manager.removeWorktree(worktreePath);

        expect(result.success).toBe(true);
        expect(fs.rmSync).toHaveBeenCalledTimes(3);
      });

      it('retries on EPERM error and succeeds', () => {
        const worktreePath = '/test/worktree';
        const epermError = new Error('EPERM: operation not permitted');
        (epermError as NodeJS.ErrnoException).code = 'EPERM';

        vi.mocked(execSync).mockImplementation(() => {
          throw new Error('Not in git repo');
        });
        vi.mocked(fs.existsSync).mockReturnValue(true);

        // Fail once with EPERM, then succeed
        vi.mocked(fs.rmSync)
          .mockImplementationOnce(() => { throw epermError; })
          .mockReturnValue(undefined);

        const result = manager.removeWorktree(worktreePath);

        expect(result.success).toBe(true);
        expect(fs.rmSync).toHaveBeenCalledTimes(2);
      });

      it('retries on ENOTEMPTY error and succeeds', () => {
        const worktreePath = '/test/worktree';
        const enotemptyError = new Error('ENOTEMPTY: directory not empty');
        (enotemptyError as NodeJS.ErrnoException).code = 'ENOTEMPTY';

        vi.mocked(execSync).mockImplementation(() => {
          throw new Error('Not in git repo');
        });
        vi.mocked(fs.existsSync).mockReturnValue(true);

        // Fail once, then succeed
        vi.mocked(fs.rmSync)
          .mockImplementationOnce(() => { throw enotemptyError; })
          .mockReturnValue(undefined);

        const result = manager.removeWorktree(worktreePath);

        expect(result.success).toBe(true);
        expect(fs.rmSync).toHaveBeenCalledTimes(2);
      });

      it('gives up after max retries on persistent EBUSY', () => {
        const worktreePath = '/test/worktree';
        const ebusyError = new Error('EBUSY: resource busy or locked');
        (ebusyError as NodeJS.ErrnoException).code = 'EBUSY';

        vi.mocked(execSync).mockImplementation(() => {
          throw new Error('Not in git repo');
        });
        vi.mocked(fs.existsSync).mockReturnValue(true);

        // Always fail with EBUSY
        vi.mocked(fs.rmSync).mockImplementation(() => { throw ebusyError; });

        const result = manager.removeWorktree(worktreePath);

        expect(result.success).toBe(false);
        expect(result.error).toContain('EBUSY');
        // 1 initial + 4 retries = 5 attempts
        expect(fs.rmSync).toHaveBeenCalledTimes(5);
      });

      it('does not retry on non-retryable error (EACCES)', () => {
        const worktreePath = '/test/worktree';
        const eaccesError = new Error('EACCES: permission denied');
        (eaccesError as NodeJS.ErrnoException).code = 'EACCES';

        vi.mocked(execSync).mockImplementation(() => {
          throw new Error('Not in git repo');
        });
        vi.mocked(fs.existsSync).mockReturnValue(true);

        vi.mocked(fs.rmSync).mockImplementation(() => { throw eaccesError; });

        const result = manager.removeWorktree(worktreePath);

        expect(result.success).toBe(false);
        expect(result.error).toContain('EACCES');
        // Only 1 attempt - no retry for non-retryable errors
        expect(fs.rmSync).toHaveBeenCalledTimes(1);
      });

      it('succeeds immediately if directory does not exist', () => {
        const worktreePath = '/test/worktree';

        vi.mocked(execSync).mockImplementation(() => {
          throw new Error('Not in git repo');
        });
        vi.mocked(fs.existsSync).mockReturnValue(false);

        const result = manager.removeWorktree(worktreePath);

        expect(result.success).toBe(true);
        expect(fs.rmSync).not.toHaveBeenCalled();
      });
    });

    describe('git worktree remove fallback', () => {
      it('uses git worktree remove when worktree is valid', () => {
        const worktreePath = '/test/worktree';
        const mainRepo = '/test/repo';
        const dotGitPath = path.join(worktreePath, '.git');

        // Mock git commands
        vi.mocked(execSync).mockImplementation((cmd: string) => {
          if (cmd.includes('rev-parse --git-dir')) {
            return '.git';
          }
          if (cmd.includes('worktree remove')) {
            return '';
          }
          throw new Error(`Unexpected command: ${cmd}`);
        });

        // Mock file system for getMainRepoFromWorktree
        vi.mocked(fs.existsSync).mockImplementation((p) => {
          if (p === dotGitPath) return true;
          return false;
        });
        vi.mocked(fs.statSync).mockReturnValue({ isDirectory: () => false } as fs.Stats);
        vi.mocked(fs.readFileSync).mockReturnValue(
          `gitdir: ${mainRepo}/.git/worktrees/session-123`
        );

        const result = manager.removeWorktree(worktreePath);

        expect(result.success).toBe(true);
        // git worktree remove should be called
        expect(execSync).toHaveBeenCalledWith(
          expect.stringContaining('worktree remove'),
          expect.any(Object)
        );
      });

      it('falls back to manual removal with retry when git worktree remove fails', () => {
        const worktreePath = '/test/worktree';
        const mainRepo = '/test/repo';
        const dotGitPath = path.join(worktreePath, '.git');
        const ebusyError = new Error('EBUSY');
        (ebusyError as NodeJS.ErrnoException).code = 'EBUSY';

        let worktreeRemoveCalled = false;

        vi.mocked(execSync).mockImplementation((cmd: string) => {
          if (cmd.includes('rev-parse --git-dir')) {
            return '.git';
          }
          if (cmd.includes('worktree remove')) {
            worktreeRemoveCalled = true;
            throw new Error('git worktree remove failed');
          }
          if (cmd.includes('worktree prune')) {
            return '';
          }
          throw new Error(`Unexpected command: ${cmd}`);
        });

        vi.mocked(fs.existsSync).mockImplementation((p) => {
          if (p === dotGitPath) return true;
          if (p === worktreePath) return true;
          return false;
        });
        vi.mocked(fs.statSync).mockReturnValue({ isDirectory: () => false } as fs.Stats);
        vi.mocked(fs.readFileSync).mockReturnValue(
          `gitdir: ${mainRepo}/.git/worktrees/session-123`
        );

        // rmSync fails once with EBUSY, then succeeds
        vi.mocked(fs.rmSync)
          .mockImplementationOnce(() => { throw ebusyError; })
          .mockReturnValue(undefined);

        const result = manager.removeWorktree(worktreePath);

        expect(worktreeRemoveCalled).toBe(true);
        expect(result.success).toBe(true);
        // Fallback rmSync should retry
        expect(fs.rmSync).toHaveBeenCalledTimes(2);
      });

      it('prunes stale worktree entries after manual removal', () => {
        const worktreePath = '/test/worktree';
        const mainRepo = '/test/repo';
        const dotGitPath = path.join(worktreePath, '.git');

        let pruneCalled = false;

        vi.mocked(execSync).mockImplementation((cmd: string) => {
          if (cmd.includes('rev-parse --git-dir')) {
            return '.git';
          }
          if (cmd.includes('worktree remove')) {
            throw new Error('git worktree remove failed');
          }
          if (cmd.includes('worktree prune')) {
            pruneCalled = true;
            return '';
          }
          throw new Error(`Unexpected command: ${cmd}`);
        });

        vi.mocked(fs.existsSync).mockImplementation((p) => {
          if (p === dotGitPath) return true;
          if (p === worktreePath) return true;
          return false;
        });
        vi.mocked(fs.statSync).mockReturnValue({ isDirectory: () => false } as fs.Stats);
        vi.mocked(fs.readFileSync).mockReturnValue(
          `gitdir: ${mainRepo}/.git/worktrees/session-123`
        );
        vi.mocked(fs.rmSync).mockReturnValue(undefined);

        const result = manager.removeWorktree(worktreePath);

        expect(result.success).toBe(true);
        expect(pruneCalled).toBe(true);
      });
    });
  });

  describe('getWorktreePath', () => {
    it('returns correct path for session ID', () => {
      const sessionId = 'abc-123';
      // Use path.join to get platform-specific path
      const expected = path.join(dataDir, 'worktrees', sessionId);

      expect(manager.getWorktreePath(sessionId)).toBe(expected);
    });
  });
});
