/**
 * Adapter registry for managing multiple agent adapters.
 *
 * Handles registration, lookup, dependency validation, and capability checking
 * for agent adapters. Provides a central point for adapter management and
 * aggregated health monitoring.
 */

import type { AgentAdapter, AdapterCapability, HealthResult } from './types.js';

// ============================================================================
// Registry Types
// ============================================================================

/**
 * Result of dependency checking across all adapters.
 */
export interface DependencyCheckResult {
  /** Overall health - false if any required adapter is unhealthy */
  healthy: boolean;
  /** Per-adapter health results */
  results: Map<string, HealthResult>;
  /** Summary message */
  message: string;
}

/**
 * Result of capability validation.
 */
export interface CapabilityValidationResult {
  /** Whether the adapter supports the requested capability */
  valid: boolean;
  /** Error message if validation failed */
  error?: string;
}

/**
 * Options for AdapterRegistry.
 */
export interface AdapterRegistryOptions {
  /**
   * Adapter types that must be healthy for overall health check to pass.
   * Defaults to ['claude-code'].
   */
  requiredAdapters?: string[];
  /**
   * Default adapter type to return from getDefault().
   * Defaults to 'claude-code'.
   */
  defaultAdapterType?: string;
}

/**
 * Registry for managing agent adapters with registration, lookup,
 * health checking, and capability validation.
 */
export class AdapterRegistry {
  /** Registered adapters by type */
  private adapters = new Map<string, AgentAdapter>();

  /** Adapter types that must be healthy for overall health check */
  private requiredAdapters: Set<string>;

  /** Default adapter type */
  private defaultAdapterType: string;

  /**
   * Create a new adapter registry.
   *
   * @param options - Registry configuration options
   */
  constructor(options: AdapterRegistryOptions = {}) {
    const {
      requiredAdapters = ['claude-code'],
      defaultAdapterType = 'claude-code',
    } = options;

    this.requiredAdapters = new Set(requiredAdapters);
    this.defaultAdapterType = defaultAdapterType;
  }

  // ==========================================================================
  // Registration
  // ==========================================================================

  /**
   * Register an adapter.
   *
   * Replaces any existing adapter with the same type.
   *
   * @param adapter - The adapter to register
   */
  register(adapter: AgentAdapter): void {
    this.adapters.set(adapter.type, adapter);
  }

  /**
   * Unregister an adapter by type.
   *
   * @param type - The adapter type to remove
   * @returns true if an adapter was removed, false if not found
   */
  unregister(type: string): boolean {
    return this.adapters.delete(type);
  }

  /**
   * Clear all registered adapters.
   */
  clear(): void {
    this.adapters.clear();
  }

  // ==========================================================================
  // Lookup
  // ==========================================================================

  /**
   * Get an adapter by type.
   *
   * @param type - The adapter type to retrieve
   * @returns The adapter, or undefined if not found
   */
  get(type: string): AgentAdapter | undefined {
    return this.adapters.get(type);
  }

  /**
   * Get the default adapter.
   *
   * @returns The default adapter (claude-code by default), or undefined if not registered
   */
  getDefault(): AgentAdapter | undefined {
    return this.adapters.get(this.defaultAdapterType);
  }

  /**
   * Check if an adapter type is registered.
   *
   * @param type - The adapter type to check
   * @returns true if registered
   */
  has(type: string): boolean {
    return this.adapters.has(type);
  }

  /**
   * Get all registered adapters.
   *
   * @returns Array of all registered adapters
   */
  list(): AgentAdapter[] {
    return Array.from(this.adapters.values());
  }

  /**
   * Get all registered adapter types.
   *
   * @returns Array of adapter type strings
   */
  listTypes(): string[] {
    return Array.from(this.adapters.keys());
  }

  /**
   * Get the number of registered adapters.
   */
  get size(): number {
    return this.adapters.size;
  }

  // ==========================================================================
  // Health Checking
  // ==========================================================================

  /**
   * Check dependencies for all registered adapters.
   *
   * Runs health checks on all adapters in parallel and aggregates results.
   * Overall health is false if any required adapter is unhealthy.
   *
   * @returns Aggregated health check results
   */
  async checkDependencies(): Promise<DependencyCheckResult> {
    const results = new Map<string, HealthResult>();
    let overallHealthy = true;
    const unhealthyRequired: string[] = [];
    const unhealthyOptional: string[] = [];

    // Run health checks in parallel
    const healthChecks = Array.from(this.adapters.entries()).map(
      async ([type, adapter]) => {
        try {
          const health = await adapter.checkHealth();
          results.set(type, health);

          if (!health.healthy) {
            if (this.requiredAdapters.has(type)) {
              overallHealthy = false;
              unhealthyRequired.push(type);
            } else {
              unhealthyOptional.push(type);
            }
          }
        } catch (error) {
          // Health check itself failed - treat as unhealthy
          const health: HealthResult = {
            healthy: false,
            message: `Health check failed: ${error instanceof Error ? error.message : String(error)}`,
            dependencies: [],
          };
          results.set(type, health);

          if (this.requiredAdapters.has(type)) {
            overallHealthy = false;
            unhealthyRequired.push(type);
          } else {
            unhealthyOptional.push(type);
          }
        }
      }
    );

    await Promise.all(healthChecks);

    // Build summary message
    let message: string;
    if (overallHealthy) {
      if (unhealthyOptional.length > 0) {
        message = `All required adapters healthy. Optional adapters unavailable: ${unhealthyOptional.join(', ')}`;
      } else {
        message = 'All adapters healthy';
      }
    } else {
      message = `Required adapters unavailable: ${unhealthyRequired.join(', ')}`;
      if (unhealthyOptional.length > 0) {
        message += `. Optional adapters also unavailable: ${unhealthyOptional.join(', ')}`;
      }
    }

    return { healthy: overallHealthy, results, message };
  }

  /**
   * Get health status for a specific adapter.
   *
   * @param type - The adapter type to check
   * @returns Health result, or undefined if adapter not found
   */
  async getAdapterHealth(type: string): Promise<HealthResult | undefined> {
    const adapter = this.adapters.get(type);
    if (!adapter) {
      return undefined;
    }
    return adapter.checkHealth();
  }

  // ==========================================================================
  // Capability Validation
  // ==========================================================================

  /**
   * Validate that an adapter supports a specific mode.
   * Maps work contract modes to adapter capabilities.
   */
  validateCapability(
    agentType: string,
    mode: 'interactive' | 'automated'
  ): CapabilityValidationResult {
    const adapter = this.adapters.get(agentType);

    if (!adapter) {
      return {
        valid: false,
        error: `Unknown agent type: ${agentType}`,
      };
    }

    // Map mode to capability
    const requiredCapability: AdapterCapability = mode;

    if (!adapter.capabilities.has(requiredCapability)) {
      return {
        valid: false,
        error: `Adapter '${agentType}' does not support '${mode}' mode`,
      };
    }

    return { valid: true };
  }

  /**
   * Check if an adapter supports a specific capability.
   *
   * @param agentType - The agent type to check
   * @param capability - The capability to check for
   * @returns true if the adapter supports the capability
   */
  hasCapability(agentType: string, capability: AdapterCapability): boolean {
    const adapter = this.adapters.get(agentType);
    if (!adapter) {
      return false;
    }
    return adapter.capabilities.has(capability);
  }

  /**
   * Get all adapters that support a specific capability.
   *
   * @param capability - The capability to filter by
   * @returns Array of adapters supporting the capability
   */
  getAdaptersWithCapability(capability: AdapterCapability): AgentAdapter[] {
    return this.list().filter((adapter) => adapter.capabilities.has(capability));
  }

  // ==========================================================================
  // Configuration
  // ==========================================================================

  /**
   * Set which adapters are required for overall health.
   *
   * @param types - Adapter types that must be healthy
   */
  setRequiredAdapters(types: string[]): void {
    this.requiredAdapters = new Set(types);
  }

  /**
   * Get the required adapter types.
   *
   * @returns Array of required adapter type strings
   */
  getRequiredAdapters(): string[] {
    return Array.from(this.requiredAdapters);
  }

  /**
   * Set the default adapter type.
   *
   * @param type - The default adapter type
   */
  setDefaultAdapterType(type: string): void {
    this.defaultAdapterType = type;
  }

  /**
   * Get the default adapter type.
   */
  getDefaultAdapterType(): string {
    return this.defaultAdapterType;
  }
}

// ============================================================================
// Singleton
// ============================================================================

let globalRegistry: AdapterRegistry | null = null;

/**
 * Get the global adapter registry instance.
 *
 * Creates a new instance on first call.
 */
export function getAdapterRegistry(): AdapterRegistry {
  if (!globalRegistry) {
    globalRegistry = new AdapterRegistry();
  }
  return globalRegistry;
}

/**
 * Set the global adapter registry instance.
 *
 * Useful for testing or custom configuration.
 */
export function setAdapterRegistry(registry: AdapterRegistry): void {
  globalRegistry = registry;
}

/**
 * Reset the global adapter registry instance.
 *
 * Useful for testing.
 */
export function resetAdapterRegistry(): void {
  globalRegistry = null;
}
