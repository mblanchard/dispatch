/**
 * Tests for capability validation helpers.
 */

import { describe, it, expect } from 'vitest';
import type { AgentAdapter, AdapterCapability, SessionHandle, SessionStatus, HealthResult, PtyStream, AgentEvent } from './types.js';
import type { WorkContract } from '../types.js';
import {
  CapabilityError,
  MethodNotImplementedError,
  validateCapability,
  hasCapability,
  validateAdapterCompliance,
  assertAdapterCompliance,
  isInteractiveAdapter,
  isEventStreamAdapter,
  getAdapterCapabilities,
  getMissingCapabilities,
} from './validation.js';

// ============================================================================
// Mock Adapters
// ============================================================================

/**
 * Create a minimal mock adapter for testing.
 */
function createMockAdapter(
  options: {
    type?: string;
    capabilities?: AdapterCapability[];
    hasAttachPty?: boolean;
    hasGetEventStream?: boolean;
  } = {}
): AgentAdapter {
  const {
    type = 'mock-adapter',
    capabilities = [],
    hasAttachPty = false,
    hasGetEventStream = false,
  } = options;

  const adapter: AgentAdapter = {
    type,
    capabilities: new Set(capabilities),
    dependencies: ['mock-binary'],

    async start(_sessionId: string, _contract: WorkContract): Promise<SessionHandle> {
      throw new Error('Not implemented');
    },

    async stop(_sessionId: string, _graceful?: boolean): Promise<void> {
      // No-op
    },

    getStatus(_sessionId: string): SessionStatus | undefined {
      return undefined;
    },

    async checkHealth(): Promise<HealthResult> {
      return { healthy: true, dependencies: [] };
    },
  };

  if (hasAttachPty) {
    adapter.attachPty = (_sessionId: string): PtyStream => {
      return {
        write: () => {},
        resize: () => {},
        onData: () => {},
        close: () => {},
      };
    };
  }

  if (hasGetEventStream) {
    adapter.getEventStream = async function* (_sessionId: string): AsyncIterable<AgentEvent> {
      // Empty stream
    };
  }

  return adapter;
}

// ============================================================================
// Tests: CapabilityError
// ============================================================================

describe('CapabilityError', () => {
  it('should have correct properties', () => {
    const error = new CapabilityError('test-adapter', 'interactive');

    expect(error.name).toBe('CapabilityError');
    expect(error.adapterType).toBe('test-adapter');
    expect(error.capability).toBe('interactive');
    expect(error.message).toContain('test-adapter');
    expect(error.message).toContain('interactive');
  });

  it('should be instanceof Error', () => {
    const error = new CapabilityError('test', 'automated');
    expect(error).toBeInstanceOf(Error);
  });
});

describe('MethodNotImplementedError', () => {
  it('should have correct properties', () => {
    const error = new MethodNotImplementedError('test-adapter', 'interactive', 'attachPty');

    expect(error.name).toBe('MethodNotImplementedError');
    expect(error.adapterType).toBe('test-adapter');
    expect(error.capability).toBe('interactive');
    expect(error.method).toBe('attachPty');
    expect(error.message).toContain('test-adapter');
    expect(error.message).toContain('interactive');
    expect(error.message).toContain('attachPty');
  });

  it('should be instanceof Error', () => {
    const error = new MethodNotImplementedError('test', 'automated', 'someMethod');
    expect(error).toBeInstanceOf(Error);
  });
});

// ============================================================================
// Tests: validateCapability
// ============================================================================

describe('validateCapability', () => {
  it('should pass for adapter with capability and method', () => {
    const adapter = createMockAdapter({
      capabilities: ['interactive'],
      hasAttachPty: true,
    });

    expect(() => validateCapability(adapter, 'interactive')).not.toThrow();
  });

  it('should throw CapabilityError when capability not declared', () => {
    const adapter = createMockAdapter({
      capabilities: ['automated'],
    });

    expect(() => validateCapability(adapter, 'interactive')).toThrow(CapabilityError);
  });

  it('should throw MethodNotImplementedError when method missing', () => {
    const adapter = createMockAdapter({
      capabilities: ['interactive'],
      hasAttachPty: false, // Declares capability but missing method
    });

    expect(() => validateCapability(adapter, 'interactive')).toThrow(MethodNotImplementedError);
  });

  it('should validate jsonl_events capability', () => {
    const adapterWithMethod = createMockAdapter({
      capabilities: ['jsonl_events'],
      hasGetEventStream: true,
    });
    expect(() => validateCapability(adapterWithMethod, 'jsonl_events')).not.toThrow();

    const adapterWithoutMethod = createMockAdapter({
      capabilities: ['jsonl_events'],
      hasGetEventStream: false,
    });
    expect(() => validateCapability(adapterWithoutMethod, 'jsonl_events')).toThrow(MethodNotImplementedError);
  });

  it('should pass for automated capability without additional methods', () => {
    const adapter = createMockAdapter({
      capabilities: ['automated'],
    });

    expect(() => validateCapability(adapter, 'automated')).not.toThrow();
  });
});

// ============================================================================
// Tests: hasCapability
// ============================================================================

describe('hasCapability', () => {
  it('should return true for fully supported capability', () => {
    const adapter = createMockAdapter({
      capabilities: ['interactive'],
      hasAttachPty: true,
    });

    expect(hasCapability(adapter, 'interactive')).toBe(true);
  });

  it('should return false when capability not declared', () => {
    const adapter = createMockAdapter({
      capabilities: ['automated'],
    });

    expect(hasCapability(adapter, 'interactive')).toBe(false);
  });

  it('should return false when method missing', () => {
    const adapter = createMockAdapter({
      capabilities: ['interactive'],
      hasAttachPty: false,
    });

    expect(hasCapability(adapter, 'interactive')).toBe(false);
  });

  it('should return true for automated without extra methods', () => {
    const adapter = createMockAdapter({
      capabilities: ['automated'],
    });

    expect(hasCapability(adapter, 'automated')).toBe(true);
  });

  it('should handle jsonl_events capability', () => {
    const withMethod = createMockAdapter({
      capabilities: ['jsonl_events'],
      hasGetEventStream: true,
    });
    expect(hasCapability(withMethod, 'jsonl_events')).toBe(true);

    const withoutMethod = createMockAdapter({
      capabilities: ['jsonl_events'],
      hasGetEventStream: false,
    });
    expect(hasCapability(withoutMethod, 'jsonl_events')).toBe(false);
  });
});

// ============================================================================
// Tests: validateAdapterCompliance
// ============================================================================

describe('validateAdapterCompliance', () => {
  it('should return empty array for compliant adapter', () => {
    const adapter = createMockAdapter({
      capabilities: ['interactive', 'automated', 'jsonl_events'],
      hasAttachPty: true,
      hasGetEventStream: true,
    });

    const errors = validateAdapterCompliance(adapter);
    expect(errors).toHaveLength(0);
  });

  it('should return errors for non-compliant adapter', () => {
    const adapter = createMockAdapter({
      capabilities: ['interactive', 'jsonl_events'],
      hasAttachPty: false,
      hasGetEventStream: false,
    });

    const errors = validateAdapterCompliance(adapter);
    expect(errors).toHaveLength(2);
    expect(errors.every(e => e instanceof MethodNotImplementedError)).toBe(true);
  });

  it('should return empty array for adapter with no capabilities', () => {
    const adapter = createMockAdapter({
      capabilities: [],
    });

    const errors = validateAdapterCompliance(adapter);
    expect(errors).toHaveLength(0);
  });
});

// ============================================================================
// Tests: assertAdapterCompliance
// ============================================================================

describe('assertAdapterCompliance', () => {
  it('should not throw for compliant adapter', () => {
    const adapter = createMockAdapter({
      capabilities: ['interactive', 'automated'],
      hasAttachPty: true,
    });

    expect(() => assertAdapterCompliance(adapter)).not.toThrow();
  });

  it('should throw on first non-compliant capability', () => {
    const adapter = createMockAdapter({
      capabilities: ['interactive'],
      hasAttachPty: false,
    });

    expect(() => assertAdapterCompliance(adapter)).toThrow(MethodNotImplementedError);
  });
});

// ============================================================================
// Tests: isInteractiveAdapter
// ============================================================================

describe('isInteractiveAdapter', () => {
  it('should return true for interactive adapter with method', () => {
    const adapter = createMockAdapter({
      capabilities: ['interactive'],
      hasAttachPty: true,
    });

    expect(isInteractiveAdapter(adapter)).toBe(true);
  });

  it('should return false for adapter without interactive capability', () => {
    const adapter = createMockAdapter({
      capabilities: ['automated'],
    });

    expect(isInteractiveAdapter(adapter)).toBe(false);
  });

  it('should narrow type correctly', () => {
    const adapter = createMockAdapter({
      capabilities: ['interactive'],
      hasAttachPty: true,
    });

    if (isInteractiveAdapter(adapter)) {
      // TypeScript should know attachPty is defined
      expect(typeof adapter.attachPty).toBe('function');
    }
  });
});

// ============================================================================
// Tests: isEventStreamAdapter
// ============================================================================

describe('isEventStreamAdapter', () => {
  it('should return true for adapter with jsonl_events and method', () => {
    const adapter = createMockAdapter({
      capabilities: ['jsonl_events'],
      hasGetEventStream: true,
    });

    expect(isEventStreamAdapter(adapter)).toBe(true);
  });

  it('should return false for adapter without jsonl_events capability', () => {
    const adapter = createMockAdapter({
      capabilities: ['automated'],
    });

    expect(isEventStreamAdapter(adapter)).toBe(false);
  });

  it('should narrow type correctly', () => {
    const adapter = createMockAdapter({
      capabilities: ['jsonl_events'],
      hasGetEventStream: true,
    });

    if (isEventStreamAdapter(adapter)) {
      // TypeScript should know getEventStream is defined
      expect(typeof adapter.getEventStream).toBe('function');
    }
  });
});

// ============================================================================
// Tests: getAdapterCapabilities
// ============================================================================

describe('getAdapterCapabilities', () => {
  it('should return all capabilities as array', () => {
    const adapter = createMockAdapter({
      capabilities: ['interactive', 'automated', 'jsonl_events'],
      hasAttachPty: true,
      hasGetEventStream: true,
    });

    const caps = getAdapterCapabilities(adapter);
    expect(caps).toHaveLength(3);
    expect(caps).toContain('interactive');
    expect(caps).toContain('automated');
    expect(caps).toContain('jsonl_events');
  });

  it('should return empty array for adapter with no capabilities', () => {
    const adapter = createMockAdapter({
      capabilities: [],
    });

    const caps = getAdapterCapabilities(adapter);
    expect(caps).toHaveLength(0);
  });
});

// ============================================================================
// Tests: getMissingCapabilities
// ============================================================================

describe('getMissingCapabilities', () => {
  it('should return empty array when all capabilities present', () => {
    const adapter = createMockAdapter({
      capabilities: ['interactive', 'jsonl_events'],
      hasAttachPty: true,
      hasGetEventStream: true,
    });

    const missing = getMissingCapabilities(adapter, ['interactive', 'jsonl_events']);
    expect(missing).toHaveLength(0);
  });

  it('should return missing capabilities', () => {
    const adapter = createMockAdapter({
      capabilities: ['automated'],
    });

    const missing = getMissingCapabilities(adapter, ['interactive', 'jsonl_events']);
    expect(missing).toHaveLength(2);
    expect(missing).toContain('interactive');
    expect(missing).toContain('jsonl_events');
  });

  it('should include capabilities with missing methods', () => {
    const adapter = createMockAdapter({
      capabilities: ['interactive'],
      hasAttachPty: false, // Declares but doesn't implement
    });

    const missing = getMissingCapabilities(adapter, ['interactive']);
    expect(missing).toHaveLength(1);
    expect(missing).toContain('interactive');
  });

  it('should return empty array for empty requirements', () => {
    const adapter = createMockAdapter({
      capabilities: ['automated'],
    });

    const missing = getMissingCapabilities(adapter, []);
    expect(missing).toHaveLength(0);
  });
});
