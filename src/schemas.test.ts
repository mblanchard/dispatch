import { describe, it, expect } from 'vitest';
import {
  WorkContractSchema,
  parseWorkContract,
  safeParseWorkContract,
  WorkStatusSchema,
  WorkKindSchema,
  AgentTypeSchema,
} from './schemas.js';
import type { WorkContract } from './types.js';

describe('WorkContractSchema', () => {
  const validAutomatedContract: WorkContract = {
    task_id: 'TASK-123',
    mode: 'automated',
    kind: 'implement',
    repo: '/path/to/repo',
    input: {
      prompt: 'Implement a new feature',
    },
  };

  const validInteractiveContractWithAllFields: WorkContract = {
    task_id: 'TASK-456',
    project_id: 'PROJECT-001',
    agent_type: 'claude-code',
    mode: 'interactive',
    kind: 'debug',
    repo: '/path/to/another/repo',
    workspace: 'feature/my-branch',
    input: {
      prompt: 'Debug the authentication issue',
      jira: 'https://jira.example.com/browse/JIRA-789',
      context: ['User reports login failures', 'Started after last deploy'],
    },
    constraints: {
      timeout_minutes: 30,
      additional_tools: ['web', 'mcp-server'],
    },
    acceptance: {
      requirements: ['All tests pass', 'No security vulnerabilities'],
      tests: ['npm test', 'npm run lint'],
    },
    callback_url: 'https://webhook.example.com/dispatch/callback',
  };

  describe('valid contracts', () => {
    it('accepts a minimal automated contract', () => {
      const result = WorkContractSchema.safeParse(validAutomatedContract);
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.task_id).toBe('TASK-123');
        expect(result.data.mode).toBe('automated');
        expect(result.data.kind).toBe('implement');
        expect(result.data.agent_type).toBe('claude-code'); // default value
      }
    });

    it('accepts an interactive contract with all optional fields', () => {
      const result = WorkContractSchema.safeParse(
        validInteractiveContractWithAllFields
      );
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.task_id).toBe('TASK-456');
        expect(result.data.project_id).toBe('PROJECT-001');
        expect(result.data.mode).toBe('interactive');
        expect(result.data.kind).toBe('debug');
        expect(result.data.input.jira).toBe(
          'https://jira.example.com/browse/JIRA-789'
        );
        expect(result.data.constraints?.timeout_minutes).toBe(30);
        expect(result.data.acceptance?.tests).toEqual([
          'npm test',
          'npm run lint',
        ]);
        expect(result.data.callback_url).toBe(
          'https://webhook.example.com/dispatch/callback'
        );
      }
    });

    it('accepts all valid WorkKind values', () => {
      const kinds = [
        'plan',
        'implement',
        'refactor',
        'debug',
        'review',
        'verify',
        'doc',
        'research',
        'tests',
      ] as const;

      for (const kind of kinds) {
        const contract = { ...validAutomatedContract, kind };
        const result = WorkContractSchema.safeParse(contract);
        expect(result.success, `kind "${kind}" should be valid`).toBe(true);
      }
    });

    it('accepts all valid AgentType values', () => {
      const agents = ['claude-code', 'codex'] as const;

      for (const agent_type of agents) {
        const contract = { ...validAutomatedContract, agent_type };
        const result = WorkContractSchema.safeParse(contract);
        expect(result.success, `agent_type "${agent_type}" should be valid`).toBe(
          true
        );
      }
    });
  });

  describe('invalid contracts', () => {
    it('rejects missing task_id', () => {
      const { task_id: _, ...contractWithoutTaskId } = validAutomatedContract;
      const result = WorkContractSchema.safeParse(contractWithoutTaskId);
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.issues[0].path).toContain('task_id');
      }
    });

    it('rejects empty task_id', () => {
      const contract = { ...validAutomatedContract, task_id: '' };
      const result = WorkContractSchema.safeParse(contract);
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.issues[0].message).toContain('task_id is required');
      }
    });

    it('rejects invalid callback_url (not a URL)', () => {
      const contract = {
        ...validAutomatedContract,
        callback_url: 'not-a-valid-url',
      };
      const result = WorkContractSchema.safeParse(contract);
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.issues[0].path).toContain('callback_url');
        expect(result.error.issues[0].message).toContain('valid URL');
      }
    });

    it('rejects invalid kind enum value', () => {
      const contract = { ...validAutomatedContract, kind: 'invalid-kind' };
      const result = WorkContractSchema.safeParse(contract);
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.issues[0].path).toContain('kind');
      }
    });

    it('rejects empty prompt', () => {
      const contract = {
        ...validAutomatedContract,
        input: { prompt: '' },
      };
      const result = WorkContractSchema.safeParse(contract);
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.issues[0].message).toContain('Prompt cannot be empty');
      }
    });

    it('rejects invalid jira URL', () => {
      const contract = {
        ...validAutomatedContract,
        input: {
          prompt: 'Valid prompt',
          jira: 'not-a-url',
        },
      };
      const result = WorkContractSchema.safeParse(contract);
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.issues[0].path).toContain('jira');
      }
    });

    it('rejects negative timeout_minutes', () => {
      const contract = {
        ...validAutomatedContract,
        constraints: { timeout_minutes: -5 },
      };
      const result = WorkContractSchema.safeParse(contract);
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.issues[0].message).toContain('Timeout must be positive');
      }
    });

    it('rejects invalid agent_type', () => {
      const contract = {
        ...validAutomatedContract,
        agent_type: 'unknown-agent',
      };
      const result = WorkContractSchema.safeParse(contract);
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.issues[0].path).toContain('agent_type');
      }
    });

    it('rejects missing mode', () => {
      const { mode: _, ...contractWithoutMode } = validAutomatedContract;
      const result = WorkContractSchema.safeParse(contractWithoutMode);
      expect(result.success).toBe(false);
    });

    it('rejects missing repo', () => {
      const { repo: _, ...contractWithoutRepo } = validAutomatedContract;
      const result = WorkContractSchema.safeParse(contractWithoutRepo);
      expect(result.success).toBe(false);
    });
  });

  describe('parseWorkContract', () => {
    it('returns parsed contract for valid input', () => {
      const result = parseWorkContract(validAutomatedContract);
      expect(result.task_id).toBe('TASK-123');
      expect(result.agent_type).toBe('claude-code');
    });

    it('throws ZodError for invalid input', () => {
      expect(() => parseWorkContract({ invalid: 'data' })).toThrow();
    });
  });

  describe('safeParseWorkContract', () => {
    it('returns success result for valid input', () => {
      const result = safeParseWorkContract(validAutomatedContract);
      expect(result.success).toBe(true);
    });

    it('returns error result for invalid input', () => {
      const result = safeParseWorkContract({ invalid: 'data' });
      expect(result.success).toBe(false);
    });
  });
});

describe('WorkStatusSchema', () => {
  it('accepts all valid status values', () => {
    const statuses = [
      'queued',
      'running',
      'completed',
      'failed',
      'cancelled',
    ] as const;

    for (const status of statuses) {
      const result = WorkStatusSchema.safeParse(status);
      expect(result.success, `status "${status}" should be valid`).toBe(true);
    }
  });

  it('rejects invalid status', () => {
    const result = WorkStatusSchema.safeParse('invalid-status');
    expect(result.success).toBe(false);
  });
});

describe('WorkKindSchema', () => {
  it('accepts all valid kind values', () => {
    const kinds = [
      'plan',
      'implement',
      'refactor',
      'debug',
      'review',
      'verify',
      'doc',
      'research',
      'tests',
    ] as const;

    for (const kind of kinds) {
      const result = WorkKindSchema.safeParse(kind);
      expect(result.success, `kind "${kind}" should be valid`).toBe(true);
    }
  });

  it('rejects invalid kind', () => {
    const result = WorkKindSchema.safeParse('invalid-kind');
    expect(result.success).toBe(false);
  });
});

describe('AgentTypeSchema', () => {
  it('accepts claude-code', () => {
    const result = AgentTypeSchema.safeParse('claude-code');
    expect(result.success).toBe(true);
  });

  it('accepts codex', () => {
    const result = AgentTypeSchema.safeParse('codex');
    expect(result.success).toBe(true);
  });

  it('rejects invalid agent type', () => {
    const result = AgentTypeSchema.safeParse('gemini');
    expect(result.success).toBe(false);
  });
});
