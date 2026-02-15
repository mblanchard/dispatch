/**
 * Test utilities for dispatch end-to-end testing.
 *
 * @module test
 */

// Re-export all fixtures and utilities
export {
  // Types
  type TestRepoOptions,
  type TestRepo,
  // Repository management
  createTestRepo,
  cleanupTestRepo,
  // Prompt utilities
  simpleWritePrompt,
  // File waiting utilities
  waitForFile,
  waitForFileContent,
  // Git utilities
  gitCommand,
  branchExists,
  getCurrentBranch,
  getChangedFiles,
  getCommitCount,
  // CLI detection
  isCliAvailable,
  shouldSkipAgentTests,
  getSkipReason,
} from './fixtures.js';

// Re-export adapter compliance test utilities
export {
  createAdapterComplianceTests,
  createTestContract,
  validateSessionHandle,
  validateHealthResult,
  type AdapterTestOptions,
} from './adapter.compliance.js';
