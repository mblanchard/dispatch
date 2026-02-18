/**
 * Zod validation schemas for Dispatch.
 *
 * These schemas validate work contracts at runtime and provide
 * type-safe parsing with detailed error messages.
 */

import { z } from 'zod';
import type {
  WorkContract,
  WorkInput,
  WorkConstraints,
  WorkAcceptance,
  WorkStatus,
  AgentType,
  WorkKind,
  WorkMode,
} from './types.js';

// ============================================================================
// Enum Schemas
// ============================================================================

/**
 * Schema for WorkStatus enum values.
 */
export const WorkStatusSchema = z.enum([
  'queued',
  'running',
  'completed',
  'failed',
  'cancelled',
]) satisfies z.ZodType<WorkStatus>;

/**
 * Schema for AgentType enum values.
 */
export const AgentTypeSchema = z.enum([
  'claude-code',
  'codex',
  'mock'
]) satisfies z.ZodType<AgentType>;

/**
 * Schema for WorkKind enum values.
 */
export const WorkKindSchema = z.enum([
  'plan',
  'implement',
  'refactor',
  'debug',
  'review',
  'verify',
  'doc',
  'research',
  'tests',
]) satisfies z.ZodType<WorkKind>;

/**
 * Schema for WorkMode enum values.
 */
export const WorkModeSchema = z.enum([
  'interactive',
  'automated',
]) satisfies z.ZodType<WorkMode>;

// ============================================================================
// Nested Object Schemas
// ============================================================================

/**
 * Schema for work input specification.
 */
export const WorkInputSchema = z.object({
  prompt: z.string().min(1, 'Prompt cannot be empty'),
  jira: z.string().url('Jira must be a valid URL').optional(),
  context: z.array(z.string()).optional(),
}) satisfies z.ZodType<WorkInput>;

/**
 * Schema for work constraints.
 */
export const WorkConstraintsSchema = z.object({
  timeout_minutes: z.number().positive('Timeout must be positive').optional(),
  additional_tools: z.array(z.string()).optional(),
}) satisfies z.ZodType<WorkConstraints>;

/**
 * Schema for acceptance criteria.
 */
export const WorkAcceptanceSchema = z.object({
  requirements: z.array(z.string()).optional(),
  tests: z.array(z.string()).optional(),
}) satisfies z.ZodType<WorkAcceptance>;

// ============================================================================
// Work Contract Schema
// ============================================================================

/**
 * Schema for validating work contracts.
 *
 * Provides runtime validation with:
 * - Required field validation
 * - Enum value validation
 * - URL format validation
 * - Nested object validation
 * - Default values for optional fields
 */
export const WorkContractSchema = z.object({
  // Identification
  task_id: z.string().min(1, 'task_id is required'),
  project_id: z.string().optional(),

  // Agent selection
  agent_type: AgentTypeSchema.optional().default('claude-code'),
  mode: WorkModeSchema,

  // Task classification
  kind: WorkKindSchema,

  // Workspace
  repo: z.string().min(1, 'repo path is required'),
  workspace: z.string().optional(),

  // Input
  input: WorkInputSchema,

  // Constraints
  constraints: WorkConstraintsSchema.optional(),

  // Acceptance
  acceptance: WorkAcceptanceSchema.optional(),

  // Notifications
  callback_url: z.string().url('callback_url must be a valid URL').optional(),
}) satisfies z.ZodType<WorkContract>;

// ============================================================================
// Type Inference Helpers
// ============================================================================

/**
 * Inferred type from WorkContractSchema.
 * Use this when you need the parsed/validated type.
 */
export type ValidatedWorkContract = z.infer<typeof WorkContractSchema>;

/**
 * Parse and validate a work contract.
 * Throws ZodError if validation fails.
 */
export function parseWorkContract(data: unknown): WorkContract {
  return WorkContractSchema.parse(data);
}

/**
 * Safely parse a work contract without throwing.
 * Returns a discriminated union with success/error.
 */
export function safeParseWorkContract(
  data: unknown
): z.SafeParseReturnType<unknown, WorkContract> {
  return WorkContractSchema.safeParse(data);
}
