/**
 * Capability validation helpers for AgentAdapter interface.
 *
 * Provides utility functions to validate that adapters have the required
 * capabilities and methods for specific operations.
 */

import type { AgentAdapter, AdapterCapability } from './types.js';

// ============================================================================
// Error Classes
// ============================================================================

/**
 * Error thrown when an adapter doesn't support a required capability.
 */
export class CapabilityError extends Error {
  /** The adapter type that lacks the capability */
  readonly adapterType: string;

  /** The capability that was required */
  readonly capability: AdapterCapability;

  constructor(adapterType: string, capability: AdapterCapability) {
    super(`Adapter '${adapterType}' does not support '${capability}' capability`);
    this.name = 'CapabilityError';
    this.adapterType = adapterType;
    this.capability = capability;
  }
}

/**
 * Error thrown when an adapter is missing a method required by its capability.
 */
export class MethodNotImplementedError extends Error {
  /** The adapter type with the inconsistency */
  readonly adapterType: string;

  /** The capability that declares the method */
  readonly capability: AdapterCapability;

  /** The method that is missing */
  readonly method: string;

  constructor(adapterType: string, capability: AdapterCapability, method: string) {
    super(
      `Adapter '${adapterType}' declares '${capability}' capability but is missing '${method}' method`
    );
    this.name = 'MethodNotImplementedError';
    this.adapterType = adapterType;
    this.capability = capability;
    this.method = method;
  }
}

// ============================================================================
// Validation Functions
// ============================================================================

/**
 * Validate that an adapter supports a specific capability.
 *
 * Checks both the capability declaration and the presence of required methods.
 *
 * @param adapter - The adapter to validate
 * @param capability - The capability to check for
 * @throws CapabilityError if the adapter doesn't declare the capability
 * @throws MethodNotImplementedError if the adapter declares the capability but lacks the method
 *
 * @example
 * ```typescript
 * const adapter = new ClaudeCodeAdapter();
 *
 * // Validate before using interactive features
 * validateCapability(adapter, 'interactive');
 * const ptyStream = adapter.attachPty!(sessionId);
 *
 * // Or use hasCapability for conditional logic
 * if (hasCapability(adapter, 'jsonl_events')) {
 *   for await (const event of adapter.getEventStream!(sessionId)) {
 *     console.log(event);
 *   }
 * }
 * ```
 */
export function validateCapability(
  adapter: AgentAdapter,
  capability: AdapterCapability
): void {
  // Check if adapter declares the capability
  if (!adapter.capabilities.has(capability)) {
    throw new CapabilityError(adapter.type, capability);
  }

  // Verify the corresponding method exists
  if (capability === 'interactive' && !adapter.attachPty) {
    throw new MethodNotImplementedError(adapter.type, capability, 'attachPty');
  }

  if (capability === 'jsonl_events' && !adapter.getEventStream) {
    throw new MethodNotImplementedError(adapter.type, capability, 'getEventStream');
  }

  // 'automated' capability doesn't require additional methods beyond the base interface
}

/**
 * Check if an adapter supports a specific capability without throwing.
 *
 * This is a safer alternative to validateCapability() for conditional logic.
 *
 * @param adapter - The adapter to check
 * @param capability - The capability to check for
 * @returns true if the adapter fully supports the capability
 *
 * @example
 * ```typescript
 * if (hasCapability(adapter, 'interactive')) {
 *   const stream = adapter.attachPty!(sessionId);
 *   // Use the PTY stream...
 * } else {
 *   console.log('Interactive mode not supported');
 * }
 * ```
 */
export function hasCapability(
  adapter: AgentAdapter,
  capability: AdapterCapability
): boolean {
  // Check capability declaration
  if (!adapter.capabilities.has(capability)) {
    return false;
  }

  // Check method implementation
  if (capability === 'interactive' && !adapter.attachPty) {
    return false;
  }

  if (capability === 'jsonl_events' && !adapter.getEventStream) {
    return false;
  }

  return true;
}

/**
 * Validate that an adapter is fully compliant with its declared capabilities.
 *
 * Checks all capabilities the adapter claims to support and verifies the
 * corresponding methods are implemented.
 *
 * @param adapter - The adapter to validate
 * @returns An array of validation errors (empty if fully compliant)
 *
 * @example
 * ```typescript
 * const adapter = new ClaudeCodeAdapter();
 * const errors = validateAdapterCompliance(adapter);
 *
 * if (errors.length > 0) {
 *   console.error('Adapter has issues:', errors);
 * } else {
 *   console.log('Adapter is fully compliant');
 * }
 * ```
 */
export function validateAdapterCompliance(adapter: AgentAdapter): Error[] {
  const errors: Error[] = [];

  // Check each declared capability
  for (const capability of adapter.capabilities) {
    try {
      validateCapability(adapter, capability);
    } catch (error) {
      if (error instanceof Error) {
        errors.push(error);
      }
    }
  }

  return errors;
}

/**
 * Assert that an adapter is fully compliant with its declared capabilities.
 *
 * Similar to validateAdapterCompliance but throws on the first error.
 *
 * @param adapter - The adapter to validate
 * @throws MethodNotImplementedError if any capability is incomplete
 *
 * @example
 * ```typescript
 * // Use in tests or initialization
 * const adapter = new ClaudeCodeAdapter();
 * assertAdapterCompliance(adapter); // Throws if not compliant
 * ```
 */
export function assertAdapterCompliance(adapter: AgentAdapter): void {
  for (const capability of adapter.capabilities) {
    validateCapability(adapter, capability);
  }
}

/**
 * Type guard to check if an adapter has interactive capability with the method.
 *
 * Narrows the adapter type to include the attachPty method.
 *
 * @param adapter - The adapter to check
 * @returns true if adapter supports interactive mode with attachPty method
 */
export function isInteractiveAdapter(
  adapter: AgentAdapter
): adapter is AgentAdapter & { attachPty: NonNullable<AgentAdapter['attachPty']> } {
  return hasCapability(adapter, 'interactive');
}

/**
 * Type guard to check if an adapter has event streaming capability with the method.
 *
 * Narrows the adapter type to include the getEventStream method.
 *
 * @param adapter - The adapter to check
 * @returns true if adapter supports event streaming with getEventStream method
 */
export function isEventStreamAdapter(
  adapter: AgentAdapter
): adapter is AgentAdapter & { getEventStream: NonNullable<AgentAdapter['getEventStream']> } {
  return hasCapability(adapter, 'jsonl_events');
}

/**
 * Get a list of all capabilities an adapter supports.
 *
 * Useful for debugging and displaying adapter information.
 *
 * @param adapter - The adapter to query
 * @returns Array of capability names
 */
export function getAdapterCapabilities(adapter: AgentAdapter): AdapterCapability[] {
  return Array.from(adapter.capabilities);
}

/**
 * Get a list of missing capabilities for a given requirement.
 *
 * @param adapter - The adapter to check
 * @param required - The capabilities that are required
 * @returns Array of missing capability names
 *
 * @example
 * ```typescript
 * const missing = getMissingCapabilities(adapter, ['interactive', 'jsonl_events']);
 * if (missing.length > 0) {
 *   console.log('Missing:', missing.join(', '));
 * }
 * ```
 */
export function getMissingCapabilities(
  adapter: AgentAdapter,
  required: AdapterCapability[]
): AdapterCapability[] {
  return required.filter((cap) => !hasCapability(adapter, cap));
}
