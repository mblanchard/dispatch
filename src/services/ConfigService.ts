/**
 * Configuration service for Dispatch.
 *
 * Loads configuration from config.json with environment variable overrides.
 * Validates at startup and fails fast with clear error messages.
 *
 * Priority (highest to lowest):
 * 1. Environment variables (DISPATCH_*)
 * 2. config.json file
 * 3. Hardcoded defaults
 */

import fs from 'fs';
import path from 'path';
import type { AppConfig, LogLevel } from '../types.js';

/**
 * Environment variable names for configuration overrides.
 * These take precedence over config.json values.
 */
export const ENV_VARS = {
  PORT: 'DISPATCH_PORT',
  MAX_CONCURRENT_SESSIONS: 'DISPATCH_MAX_CONCURRENT_SESSIONS',
  MAX_QUEUE_DEPTH: 'DISPATCH_MAX_QUEUE_DEPTH',
  DATA_DIR: 'DISPATCH_DATA_DIR',
  CLAUDE_PATH: 'DISPATCH_CLAUDE_PATH',
  CODEX_PATH: 'DISPATCH_CODEX_PATH',
  DEFAULT_TIMEOUT_MINUTES: 'DISPATCH_DEFAULT_TIMEOUT_MINUTES',
  LOG_LEVEL: 'DISPATCH_LOG_LEVEL',
  DEBUG: 'DISPATCH_DEBUG',
  SHUTDOWN_TIMEOUT_SECONDS: 'DISPATCH_SHUTDOWN_TIMEOUT_SECONDS',
  DEFAULT_REPO: 'DISPATCH_DEFAULT_REPO',
} as const;

/**
 * Default configuration values.
 */
const DEFAULTS: AppConfig = {
  port: 3001,
  max_concurrent_sessions: 5,
  max_queue_depth: 100,
  data_dir: './data',
  default_timeout_minutes: 60,
  log_level: 'info',
};

/**
 * Valid log levels for validation.
 */
const VALID_LOG_LEVELS: LogLevel[] = ['debug', 'info', 'warn', 'error'];

/**
 * Error thrown when configuration validation fails.
 */
export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

/**
 * Configuration service with caching and environment variable overrides.
 */
export class ConfigService {
  private configPath: string;
  private cachedConfig: AppConfig | null = null;

  constructor(projectRoot: string) {
    this.configPath = path.join(projectRoot, 'config.json');
  }

  /**
   * Load and validate configuration.
   *
   * Configuration is loaded once and cached. Use clearCache() to force reload.
   *
   * @throws {ConfigError} If configuration is invalid
   */
  load(): AppConfig {
    if (this.cachedConfig) {
      return this.cachedConfig;
    }

    let fileConfig: Partial<AppConfig> = {};

    // Load config file if it exists
    if (fs.existsSync(this.configPath)) {
      try {
        const content = fs.readFileSync(this.configPath, 'utf-8');
        fileConfig = JSON.parse(content);
      } catch (err) {
        throw new ConfigError(
          `Failed to parse config.json: ${(err as Error).message}`
        );
      }
    }

    // Merge defaults, file config, and env overrides
    const config = this.mergeConfig(fileConfig);

    // Validate the merged config
    this.validate(config);

    this.cachedConfig = config;
    return config;
  }

  /**
   * Merge configuration from defaults, file, and environment variables.
   */
  private mergeConfig(fileConfig: Partial<AppConfig>): AppConfig {
    const envPort = process.env[ENV_VARS.PORT];
    const envMaxSessions = process.env[ENV_VARS.MAX_CONCURRENT_SESSIONS];
    const envMaxQueue = process.env[ENV_VARS.MAX_QUEUE_DEPTH];
    const envDataDir = process.env[ENV_VARS.DATA_DIR];
    const envClaudePath = process.env[ENV_VARS.CLAUDE_PATH];
    const envCodexPath = process.env[ENV_VARS.CODEX_PATH];
    const envTimeout = process.env[ENV_VARS.DEFAULT_TIMEOUT_MINUTES];
    const envLogLevel = process.env[ENV_VARS.LOG_LEVEL];
    const envDebug = process.env[ENV_VARS.DEBUG];
    const envShutdownTimeout = process.env[ENV_VARS.SHUTDOWN_TIMEOUT_SECONDS];
    const envDefaultRepo = process.env[ENV_VARS.DEFAULT_REPO];

    // DISPATCH_DEBUG=1 sets log_level to 'debug'
    let logLevel: LogLevel = DEFAULTS.log_level;
    if (envDebug === '1' || envDebug?.toLowerCase() === 'true') {
      logLevel = 'debug';
    } else if (envLogLevel) {
      logLevel = envLogLevel as LogLevel;
    } else if (fileConfig.log_level) {
      logLevel = fileConfig.log_level;
    }

    return {
      port: envPort ? parseInt(envPort, 10) : (fileConfig.port ?? DEFAULTS.port),
      max_concurrent_sessions: envMaxSessions
        ? parseInt(envMaxSessions, 10)
        : (fileConfig.max_concurrent_sessions ?? DEFAULTS.max_concurrent_sessions),
      max_queue_depth: envMaxQueue
        ? parseInt(envMaxQueue, 10)
        : (fileConfig.max_queue_depth ?? DEFAULTS.max_queue_depth),
      data_dir: envDataDir ?? fileConfig.data_dir ?? DEFAULTS.data_dir,
      claude_path: envClaudePath ?? fileConfig.claude_path,
      codex_path: envCodexPath ?? fileConfig.codex_path,
      default_timeout_minutes: envTimeout
        ? parseInt(envTimeout, 10)
        : (fileConfig.default_timeout_minutes ?? DEFAULTS.default_timeout_minutes),
      log_level: logLevel,
      shutdown_timeout_seconds: envShutdownTimeout
        ? parseInt(envShutdownTimeout, 10)
        : fileConfig.shutdown_timeout_seconds,
      default_repo: envDefaultRepo ?? fileConfig.default_repo,
    };
  }

  /**
   * Validate configuration values.
   *
   * @throws {ConfigError} If any value is invalid
   */
  private validate(config: AppConfig): void {
    const errors: string[] = [];

    // Port validation
    if (!Number.isFinite(config.port) || config.port < 1 || config.port > 65535) {
      errors.push(`port must be between 1 and 65535, got: ${config.port}`);
    }

    // Max concurrent sessions validation
    if (!Number.isFinite(config.max_concurrent_sessions) || config.max_concurrent_sessions < 1) {
      errors.push(
        `max_concurrent_sessions must be a positive integer, got: ${config.max_concurrent_sessions}`
      );
    }

    // Max queue depth validation
    if (!Number.isFinite(config.max_queue_depth) || config.max_queue_depth < 1) {
      errors.push(`max_queue_depth must be a positive integer, got: ${config.max_queue_depth}`);
    }

    // Timeout validation
    if (
      !Number.isFinite(config.default_timeout_minutes) ||
      config.default_timeout_minutes < 1
    ) {
      errors.push(
        `default_timeout_minutes must be a positive integer, got: ${config.default_timeout_minutes}`
      );
    }

    // Log level validation
    if (!VALID_LOG_LEVELS.includes(config.log_level)) {
      errors.push(
        `log_level must be one of: ${VALID_LOG_LEVELS.join(', ')}, got: ${config.log_level}`
      );
    }

    // Shutdown timeout validation (optional, but must be positive if set)
    if (
      config.shutdown_timeout_seconds !== undefined &&
      (!Number.isFinite(config.shutdown_timeout_seconds) || config.shutdown_timeout_seconds < 0)
    ) {
      errors.push(
        `shutdown_timeout_seconds must be a non-negative integer, got: ${config.shutdown_timeout_seconds}`
      );
    }

    if (errors.length > 0) {
      throw new ConfigError(`Invalid configuration:\n  - ${errors.join('\n  - ')}`);
    }
  }

  /**
   * Clear cached configuration.
   * Next call to load() will reload from file and environment.
   */
  clearCache(): void {
    this.cachedConfig = null;
  }

  /**
   * Get configuration file path.
   */
  getConfigPath(): string {
    return this.configPath;
  }
}

/**
 * Singleton instance for global configuration access.
 * Initialized with the current working directory.
 */
let globalConfigService: ConfigService | null = null;

/**
 * Get the global ConfigService instance.
 *
 * @param projectRoot - Optional project root path. Uses cwd if not provided.
 */
export function getConfigService(projectRoot?: string): ConfigService {
  if (!globalConfigService) {
    globalConfigService = new ConfigService(projectRoot ?? process.cwd());
  }
  return globalConfigService;
}

/**
 * Reset the global ConfigService instance.
 * Useful for testing.
 */
export function resetConfigService(): void {
  globalConfigService = null;
}
