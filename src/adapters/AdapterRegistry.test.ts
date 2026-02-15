/**
 * Tests for AdapterRegistry.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import type {
  AgentAdapter,
  AdapterCapability,
  SessionHandle,
  SessionStatus,
  HealthResult,
  PtyStream,
  AgentEvent,
} from './types.js';
import type { WorkContract } from '../types.js';
import {
  AdapterRegistry,
  getAdapterRegistry,
  setAdapterRegistry,
  resetAdapterRegistry,
} from './AdapterRegistry.js';

// ============================================================================
// Mock Adapters
// ============================================================================

/**
 * Create a mock adapter for testing.
 */
function createMockAdapter(
  options: {
    type?: string;
    capabilities?: AdapterCapability[];
    healthy?: boolean;
    healthError?: Error;
    dependencies?: { name: string; available: boolean; version?: string }[];
  } = {}
): AgentAdapter {
  const {
    type = 'mock-adapter',
    capabilities = ['automated'],
    healthy = true,
    healthError,
    dependencies = [{ name: 'mock-binary', available: healthy }],
  } = options;

  const adapter: AgentAdapter = {
    type,
    capabilities: new Set(capabilities),
    dependencies: dependencies.map((d) => d.name),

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
      if (healthError) {
        throw healthError;
      }
      return {
        healthy,
        message: healthy ? 'Adapter is ready' : 'Adapter unavailable',
        dependencies,
      };
    },
  };

  // Add optional methods based on capabilities
  if (capabilities.includes('interactive')) {
    adapter.attachPty = (_sessionId: string): PtyStream => {
      return {
        write: () => {},
        resize: () => {},
        onData: () => {},
        close: () => {},
      };
    };
  }

  if (capabilities.includes('jsonl_events')) {
    adapter.getEventStream = async function* (_sessionId: string): AsyncIterable<AgentEvent> {
      // Empty stream
    };
  }

  return adapter;
}

// ============================================================================
// Tests: Registration
// ============================================================================

describe('AdapterRegistry', () => {
  let registry: AdapterRegistry;

  beforeEach(() => {
    registry = new AdapterRegistry();
  });

  describe('register', () => {
    it('should register an adapter', () => {
      const adapter = createMockAdapter({ type: 'test' });
      registry.register(adapter);

      expect(registry.has('test')).toBe(true);
      expect(registry.get('test')).toBe(adapter);
    });

    it('should replace existing adapter with same type', () => {
      const adapter1 = createMockAdapter({ type: 'test', capabilities: ['automated'] });
      const adapter2 = createMockAdapter({ type: 'test', capabilities: ['interactive', 'automated'] });

      registry.register(adapter1);
      registry.register(adapter2);

      expect(registry.size).toBe(1);
      expect(registry.get('test')).toBe(adapter2);
    });

    it('should register multiple adapters', () => {
      const adapter1 = createMockAdapter({ type: 'adapter-1' });
      const adapter2 = createMockAdapter({ type: 'adapter-2' });

      registry.register(adapter1);
      registry.register(adapter2);

      expect(registry.size).toBe(2);
      expect(registry.has('adapter-1')).toBe(true);
      expect(registry.has('adapter-2')).toBe(true);
    });
  });

  describe('unregister', () => {
    it('should remove a registered adapter', () => {
      const adapter = createMockAdapter({ type: 'test' });
      registry.register(adapter);

      const removed = registry.unregister('test');

      expect(removed).toBe(true);
      expect(registry.has('test')).toBe(false);
    });

    it('should return false for non-existent adapter', () => {
      const removed = registry.unregister('non-existent');
      expect(removed).toBe(false);
    });
  });

  describe('clear', () => {
    it('should remove all adapters', () => {
      registry.register(createMockAdapter({ type: 'adapter-1' }));
      registry.register(createMockAdapter({ type: 'adapter-2' }));

      registry.clear();

      expect(registry.size).toBe(0);
      expect(registry.list()).toHaveLength(0);
    });
  });

  // ==========================================================================
  // Tests: Lookup
  // ==========================================================================

  describe('get', () => {
    it('should return adapter by type', () => {
      const adapter = createMockAdapter({ type: 'test' });
      registry.register(adapter);

      expect(registry.get('test')).toBe(adapter);
    });

    it('should return undefined for unknown type', () => {
      expect(registry.get('unknown')).toBeUndefined();
    });
  });

  describe('getDefault', () => {
    it('should return claude-code adapter by default', () => {
      const adapter = createMockAdapter({ type: 'claude-code' });
      registry.register(adapter);

      expect(registry.getDefault()).toBe(adapter);
    });

    it('should return undefined if default not registered', () => {
      registry.register(createMockAdapter({ type: 'other' }));
      expect(registry.getDefault()).toBeUndefined();
    });

    it('should respect custom default adapter type', () => {
      const customRegistry = new AdapterRegistry({ defaultAdapterType: 'custom' });
      const adapter = createMockAdapter({ type: 'custom' });
      customRegistry.register(adapter);

      expect(customRegistry.getDefault()).toBe(adapter);
    });
  });

  describe('has', () => {
    it('should return true for registered adapter', () => {
      registry.register(createMockAdapter({ type: 'test' }));
      expect(registry.has('test')).toBe(true);
    });

    it('should return false for unregistered adapter', () => {
      expect(registry.has('test')).toBe(false);
    });
  });

  describe('list', () => {
    it('should return all registered adapters', () => {
      const adapter1 = createMockAdapter({ type: 'adapter-1' });
      const adapter2 = createMockAdapter({ type: 'adapter-2' });

      registry.register(adapter1);
      registry.register(adapter2);

      const adapters = registry.list();
      expect(adapters).toHaveLength(2);
      expect(adapters).toContain(adapter1);
      expect(adapters).toContain(adapter2);
    });

    it('should return empty array when no adapters registered', () => {
      expect(registry.list()).toHaveLength(0);
    });
  });

  describe('listTypes', () => {
    it('should return all registered adapter types', () => {
      registry.register(createMockAdapter({ type: 'adapter-1' }));
      registry.register(createMockAdapter({ type: 'adapter-2' }));

      const types = registry.listTypes();
      expect(types).toHaveLength(2);
      expect(types).toContain('adapter-1');
      expect(types).toContain('adapter-2');
    });
  });

  describe('size', () => {
    it('should return the number of registered adapters', () => {
      expect(registry.size).toBe(0);

      registry.register(createMockAdapter({ type: 'test-1' }));
      expect(registry.size).toBe(1);

      registry.register(createMockAdapter({ type: 'test-2' }));
      expect(registry.size).toBe(2);
    });
  });

  // ==========================================================================
  // Tests: Health Checking
  // ==========================================================================

  describe('checkDependencies', () => {
    it('should return healthy when all adapters are healthy', async () => {
      registry.register(createMockAdapter({ type: 'claude-code', healthy: true }));
      registry.register(createMockAdapter({ type: 'other', healthy: true }));

      const result = await registry.checkDependencies();

      expect(result.healthy).toBe(true);
      expect(result.results.size).toBe(2);
      expect(result.message).toBe('All adapters healthy');
    });

    it('should return unhealthy when required adapter is unhealthy', async () => {
      registry.register(createMockAdapter({ type: 'claude-code', healthy: false }));

      const result = await registry.checkDependencies();

      expect(result.healthy).toBe(false);
      expect(result.message).toContain('claude-code');
      expect(result.results.get('claude-code')?.healthy).toBe(false);
    });

    it('should stay healthy when optional adapter is unhealthy', async () => {
      registry.register(createMockAdapter({ type: 'claude-code', healthy: true }));
      registry.register(createMockAdapter({ type: 'optional', healthy: false }));

      const result = await registry.checkDependencies();

      expect(result.healthy).toBe(true);
      expect(result.message).toContain('optional');
      expect(result.message).toContain('Optional adapters unavailable');
    });

    it('should handle health check exceptions as unhealthy', async () => {
      const errorAdapter = createMockAdapter({
        type: 'claude-code',
        healthError: new Error('Check failed'),
      });
      registry.register(errorAdapter);

      const result = await registry.checkDependencies();

      expect(result.healthy).toBe(false);
      expect(result.results.get('claude-code')?.healthy).toBe(false);
      expect(result.results.get('claude-code')?.message).toContain('Check failed');
    });

    it('should run health checks in parallel', async () => {
      const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));
      const checkTimes: number[] = [];

      // Create adapters with delayed health checks
      const adapter1: AgentAdapter = {
        ...createMockAdapter({ type: 'adapter-1' }),
        async checkHealth() {
          checkTimes.push(Date.now());
          await delay(50);
          return { healthy: true, dependencies: [] };
        },
      };

      const adapter2: AgentAdapter = {
        ...createMockAdapter({ type: 'adapter-2' }),
        async checkHealth() {
          checkTimes.push(Date.now());
          await delay(50);
          return { healthy: true, dependencies: [] };
        },
      };

      registry.register(adapter1);
      registry.register(adapter2);

      const start = Date.now();
      await registry.checkDependencies();
      const duration = Date.now() - start;

      // If run in parallel, should complete in ~50ms, not ~100ms
      expect(duration).toBeLessThan(100);
      // Check times should be very close together
      expect(Math.abs(checkTimes[0] - checkTimes[1])).toBeLessThan(20);
    });

    it('should return empty results when no adapters registered', async () => {
      const result = await registry.checkDependencies();

      expect(result.healthy).toBe(true);
      expect(result.results.size).toBe(0);
    });

    it('should respect custom required adapters', async () => {
      const customRegistry = new AdapterRegistry({ requiredAdapters: ['custom-required'] });

      customRegistry.register(createMockAdapter({ type: 'claude-code', healthy: false }));
      customRegistry.register(createMockAdapter({ type: 'custom-required', healthy: true }));

      const result = await customRegistry.checkDependencies();

      // claude-code unhealthy but not required, should still be healthy
      expect(result.healthy).toBe(true);
    });
  });

  describe('getAdapterHealth', () => {
    it('should return health for specific adapter', async () => {
      registry.register(createMockAdapter({ type: 'test', healthy: true }));

      const health = await registry.getAdapterHealth('test');

      expect(health?.healthy).toBe(true);
    });

    it('should return undefined for unknown adapter', async () => {
      const health = await registry.getAdapterHealth('unknown');
      expect(health).toBeUndefined();
    });
  });

  // ==========================================================================
  // Tests: Capability Validation
  // ==========================================================================

  describe('validateCapability', () => {
    it('should return valid for supported mode', () => {
      registry.register(createMockAdapter({
        type: 'test',
        capabilities: ['automated', 'interactive'],
      }));

      const result = registry.validateCapability('test', 'automated');
      expect(result.valid).toBe(true);
      expect(result.error).toBeUndefined();
    });

    it('should return invalid for unsupported mode', () => {
      registry.register(createMockAdapter({
        type: 'test',
        capabilities: ['automated'],
      }));

      const result = registry.validateCapability('test', 'interactive');

      expect(result.valid).toBe(false);
      expect(result.error).toContain('test');
      expect(result.error).toContain('interactive');
    });

    it('should return invalid for unknown agent type', () => {
      const result = registry.validateCapability('unknown', 'automated');

      expect(result.valid).toBe(false);
      expect(result.error).toContain('Unknown agent type');
      expect(result.error).toContain('unknown');
    });
  });

  describe('hasCapability', () => {
    it('should return true for supported capability', () => {
      registry.register(createMockAdapter({
        type: 'test',
        capabilities: ['automated', 'jsonl_events'],
      }));

      expect(registry.hasCapability('test', 'automated')).toBe(true);
      expect(registry.hasCapability('test', 'jsonl_events')).toBe(true);
    });

    it('should return false for unsupported capability', () => {
      registry.register(createMockAdapter({
        type: 'test',
        capabilities: ['automated'],
      }));

      expect(registry.hasCapability('test', 'interactive')).toBe(false);
    });

    it('should return false for unknown adapter', () => {
      expect(registry.hasCapability('unknown', 'automated')).toBe(false);
    });
  });

  describe('getAdaptersWithCapability', () => {
    it('should return adapters with specified capability', () => {
      const adapter1 = createMockAdapter({
        type: 'adapter-1',
        capabilities: ['automated', 'interactive'],
      });
      const adapter2 = createMockAdapter({
        type: 'adapter-2',
        capabilities: ['automated'],
      });
      const adapter3 = createMockAdapter({
        type: 'adapter-3',
        capabilities: ['interactive'],
      });

      registry.register(adapter1);
      registry.register(adapter2);
      registry.register(adapter3);

      const interactiveAdapters = registry.getAdaptersWithCapability('interactive');
      expect(interactiveAdapters).toHaveLength(2);
      expect(interactiveAdapters).toContain(adapter1);
      expect(interactiveAdapters).toContain(adapter3);

      const automatedAdapters = registry.getAdaptersWithCapability('automated');
      expect(automatedAdapters).toHaveLength(2);
      expect(automatedAdapters).toContain(adapter1);
      expect(automatedAdapters).toContain(adapter2);
    });

    it('should return empty array when no adapters have capability', () => {
      registry.register(createMockAdapter({
        type: 'test',
        capabilities: ['automated'],
      }));

      const adapters = registry.getAdaptersWithCapability('jsonl_events');
      expect(adapters).toHaveLength(0);
    });
  });

  // ==========================================================================
  // Tests: Configuration
  // ==========================================================================

  describe('setRequiredAdapters', () => {
    it('should update required adapters', async () => {
      registry.register(createMockAdapter({ type: 'claude-code', healthy: true }));
      registry.register(createMockAdapter({ type: 'custom', healthy: false }));

      // Initially healthy (custom not required)
      let result = await registry.checkDependencies();
      expect(result.healthy).toBe(true);

      // Make custom required
      registry.setRequiredAdapters(['claude-code', 'custom']);

      // Now unhealthy
      result = await registry.checkDependencies();
      expect(result.healthy).toBe(false);
    });
  });

  describe('getRequiredAdapters', () => {
    it('should return required adapter types', () => {
      const required = registry.getRequiredAdapters();
      expect(required).toContain('claude-code');
    });
  });

  describe('setDefaultAdapterType', () => {
    it('should update default adapter type', () => {
      registry.register(createMockAdapter({ type: 'custom' }));

      expect(registry.getDefault()).toBeUndefined();

      registry.setDefaultAdapterType('custom');
      expect(registry.getDefault()?.type).toBe('custom');
    });
  });

  describe('getDefaultAdapterType', () => {
    it('should return default adapter type', () => {
      expect(registry.getDefaultAdapterType()).toBe('claude-code');

      registry.setDefaultAdapterType('custom');
      expect(registry.getDefaultAdapterType()).toBe('custom');
    });
  });
});

// ============================================================================
// Tests: Singleton Functions
// ============================================================================

describe('Singleton functions', () => {
  beforeEach(() => {
    resetAdapterRegistry();
  });

  describe('getAdapterRegistry', () => {
    it('should return a registry instance', () => {
      const registry = getAdapterRegistry();
      expect(registry).toBeInstanceOf(AdapterRegistry);
    });

    it('should return same instance on multiple calls', () => {
      const registry1 = getAdapterRegistry();
      const registry2 = getAdapterRegistry();
      expect(registry1).toBe(registry2);
    });
  });

  describe('setAdapterRegistry', () => {
    it('should set the global registry', () => {
      const customRegistry = new AdapterRegistry({ defaultAdapterType: 'custom' });
      setAdapterRegistry(customRegistry);

      expect(getAdapterRegistry()).toBe(customRegistry);
    });
  });

  describe('resetAdapterRegistry', () => {
    it('should reset the global registry', () => {
      const registry1 = getAdapterRegistry();
      resetAdapterRegistry();
      const registry2 = getAdapterRegistry();

      expect(registry1).not.toBe(registry2);
    });
  });
});

// ============================================================================
// Tests: Integration Scenarios
// ============================================================================

describe('Integration scenarios', () => {
  let registry: AdapterRegistry;

  beforeEach(() => {
    registry = new AdapterRegistry();
  });

  it('should support typical startup validation flow', async () => {
    // Register adapters
    registry.register(createMockAdapter({
      type: 'claude-code',
      capabilities: ['automated', 'interactive', 'jsonl_events'],
      healthy: true,
    }));
    registry.register(createMockAdapter({
      type: 'codex',
      capabilities: ['automated'],
      healthy: true,
    }));

    // Validate dependencies at startup
    const { healthy, results, message: _message } = await registry.checkDependencies();
    expect(healthy).toBe(true);
    expect(results.size).toBe(2);

    // Get default adapter for work without explicit agent_type
    const defaultAdapter = registry.getDefault();
    expect(defaultAdapter?.type).toBe('claude-code');

    // Validate capabilities before starting work
    const automatedValid = registry.validateCapability('claude-code', 'automated');
    expect(automatedValid.valid).toBe(true);

    const interactiveValid = registry.validateCapability('claude-code', 'interactive');
    expect(interactiveValid.valid).toBe(true);

    // Codex doesn't support interactive
    const codexInteractive = registry.validateCapability('codex', 'interactive');
    expect(codexInteractive.valid).toBe(false);
  });

  it('should fail fast on missing required dependencies', async () => {
    // Register unhealthy required adapter
    registry.register(createMockAdapter({
      type: 'claude-code',
      healthy: false,
      dependencies: [{ name: 'claude', available: false }],
    }));

    const { healthy, results } = await registry.checkDependencies();

    expect(healthy).toBe(false);
    expect(results.get('claude-code')?.healthy).toBe(false);
    expect(results.get('claude-code')?.dependencies[0].available).toBe(false);
  });

  it('should handle work contract routing', () => {
    registry.register(createMockAdapter({ type: 'claude-code' }));
    registry.register(createMockAdapter({ type: 'codex' }));

    // Route to specific adapter
    const claudeAdapter = registry.get('claude-code');
    expect(claudeAdapter?.type).toBe('claude-code');

    const codexAdapter = registry.get('codex');
    expect(codexAdapter?.type).toBe('codex');

    // Fallback to default for undefined agent_type
    const defaultAdapter = registry.get(undefined as unknown as string) ?? registry.getDefault();
    expect(defaultAdapter?.type).toBe('claude-code');
  });
});
