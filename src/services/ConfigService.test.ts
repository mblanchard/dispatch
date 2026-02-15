/**
 * Tests for ConfigService.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import {
  ConfigService,
  ConfigError,
  ENV_VARS,
  getConfigService,
  resetConfigService,
} from './ConfigService.js';

describe('ConfigService', () => {
  let tempDir: string;
  let configPath: string;
  let originalEnv: NodeJS.ProcessEnv;

  beforeEach(() => {
    // Save original environment
    originalEnv = { ...process.env };

    // Create temp directory for test config files
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-config-test-'));
    configPath = path.join(tempDir, 'config.json');

    // Clear all DISPATCH_ environment variables
    Object.values(ENV_VARS).forEach((envVar) => {
      delete process.env[envVar];
    });

    // Reset global service
    resetConfigService();
  });

  afterEach(() => {
    // Restore original environment
    process.env = originalEnv;

    // Clean up temp directory
    if (fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true });
    }
  });

  describe('load()', () => {
    it('returns defaults when no config file exists', () => {
      const service = new ConfigService(tempDir);
      const config = service.load();

      expect(config.port).toBe(3001);
      expect(config.max_concurrent_sessions).toBe(5);
      expect(config.max_queue_depth).toBe(100);
      expect(config.data_dir).toBe('./data');
      expect(config.claude_path).toBeUndefined();
      expect(config.default_timeout_minutes).toBe(60);
      expect(config.log_level).toBe('info');
    });

    it('loads values from config file', () => {
      fs.writeFileSync(
        configPath,
        JSON.stringify({
          port: 4000,
          max_concurrent_sessions: 10,
          max_queue_depth: 200,
          data_dir: '/custom/data',
          claude_path: '/usr/bin/claude',
          default_timeout_minutes: 120,
          log_level: 'debug',
        })
      );

      const service = new ConfigService(tempDir);
      const config = service.load();

      expect(config.port).toBe(4000);
      expect(config.max_concurrent_sessions).toBe(10);
      expect(config.max_queue_depth).toBe(200);
      expect(config.data_dir).toBe('/custom/data');
      expect(config.claude_path).toBe('/usr/bin/claude');
      expect(config.default_timeout_minutes).toBe(120);
      expect(config.log_level).toBe('debug');
    });

    it('merges file config with defaults for partial config', () => {
      fs.writeFileSync(
        configPath,
        JSON.stringify({
          port: 5000,
          log_level: 'warn',
        })
      );

      const service = new ConfigService(tempDir);
      const config = service.load();

      expect(config.port).toBe(5000);
      expect(config.log_level).toBe('warn');
      // Defaults for unspecified values
      expect(config.max_concurrent_sessions).toBe(5);
      expect(config.max_queue_depth).toBe(100);
    });
  });

  describe('environment variable overrides', () => {
    it('DISPATCH_PORT overrides file value', () => {
      fs.writeFileSync(configPath, JSON.stringify({ port: 4000 }));
      process.env[ENV_VARS.PORT] = '5000';

      const service = new ConfigService(tempDir);
      const config = service.load();

      expect(config.port).toBe(5000);
    });

    it('DISPATCH_MAX_CONCURRENT_SESSIONS overrides file value', () => {
      fs.writeFileSync(configPath, JSON.stringify({ max_concurrent_sessions: 10 }));
      process.env[ENV_VARS.MAX_CONCURRENT_SESSIONS] = '20';

      const service = new ConfigService(tempDir);
      const config = service.load();

      expect(config.max_concurrent_sessions).toBe(20);
    });

    it('DISPATCH_MAX_QUEUE_DEPTH overrides file value', () => {
      process.env[ENV_VARS.MAX_QUEUE_DEPTH] = '500';

      const service = new ConfigService(tempDir);
      const config = service.load();

      expect(config.max_queue_depth).toBe(500);
    });

    it('DISPATCH_DATA_DIR overrides file value', () => {
      fs.writeFileSync(configPath, JSON.stringify({ data_dir: '/file/path' }));
      process.env[ENV_VARS.DATA_DIR] = '/env/path';

      const service = new ConfigService(tempDir);
      const config = service.load();

      expect(config.data_dir).toBe('/env/path');
    });

    it('DISPATCH_CLAUDE_PATH overrides file value', () => {
      process.env[ENV_VARS.CLAUDE_PATH] = '/custom/claude';

      const service = new ConfigService(tempDir);
      const config = service.load();

      expect(config.claude_path).toBe('/custom/claude');
    });

    it('DISPATCH_DEFAULT_TIMEOUT_MINUTES overrides file value', () => {
      process.env[ENV_VARS.DEFAULT_TIMEOUT_MINUTES] = '30';

      const service = new ConfigService(tempDir);
      const config = service.load();

      expect(config.default_timeout_minutes).toBe(30);
    });

    it('DISPATCH_LOG_LEVEL overrides file value', () => {
      fs.writeFileSync(configPath, JSON.stringify({ log_level: 'info' }));
      process.env[ENV_VARS.LOG_LEVEL] = 'error';

      const service = new ConfigService(tempDir);
      const config = service.load();

      expect(config.log_level).toBe('error');
    });

    it('DISPATCH_DEBUG=1 sets log_level to debug', () => {
      fs.writeFileSync(configPath, JSON.stringify({ log_level: 'info' }));
      process.env[ENV_VARS.DEBUG] = '1';

      const service = new ConfigService(tempDir);
      const config = service.load();

      expect(config.log_level).toBe('debug');
    });

    it('DISPATCH_DEBUG=true sets log_level to debug', () => {
      process.env[ENV_VARS.DEBUG] = 'true';

      const service = new ConfigService(tempDir);
      const config = service.load();

      expect(config.log_level).toBe('debug');
    });

    it('DISPATCH_DEBUG takes precedence over DISPATCH_LOG_LEVEL', () => {
      process.env[ENV_VARS.DEBUG] = '1';
      process.env[ENV_VARS.LOG_LEVEL] = 'error';

      const service = new ConfigService(tempDir);
      const config = service.load();

      expect(config.log_level).toBe('debug');
    });

    it('DISPATCH_DEFAULT_REPO overrides file value', () => {
      fs.writeFileSync(configPath, JSON.stringify({ default_repo: '/file/repo' }));
      process.env[ENV_VARS.DEFAULT_REPO] = '/env/repo';

      const service = new ConfigService(tempDir);
      const config = service.load();

      expect(config.default_repo).toBe('/env/repo');
    });

    it('default_repo loads from config file', () => {
      fs.writeFileSync(configPath, JSON.stringify({ default_repo: '/path/to/repo' }));

      const service = new ConfigService(tempDir);
      const config = service.load();

      expect(config.default_repo).toBe('/path/to/repo');
    });

    it('default_repo is undefined when not configured', () => {
      const service = new ConfigService(tempDir);
      const config = service.load();

      expect(config.default_repo).toBeUndefined();
    });
  });

  describe('validation', () => {
    it('throws ConfigError for invalid port', () => {
      process.env[ENV_VARS.PORT] = '0';

      const service = new ConfigService(tempDir);

      expect(() => service.load()).toThrow(ConfigError);
      expect(() => service.load()).toThrow(/port must be between 1 and 65535/);
    });

    it('throws ConfigError for port > 65535', () => {
      process.env[ENV_VARS.PORT] = '70000';

      const service = new ConfigService(tempDir);

      expect(() => service.load()).toThrow(/port must be between 1 and 65535/);
    });

    it('throws ConfigError for non-numeric port', () => {
      process.env[ENV_VARS.PORT] = 'abc';

      const service = new ConfigService(tempDir);

      expect(() => service.load()).toThrow(/port must be between 1 and 65535/);
    });

    it('throws ConfigError for invalid max_concurrent_sessions', () => {
      process.env[ENV_VARS.MAX_CONCURRENT_SESSIONS] = '0';

      const service = new ConfigService(tempDir);

      expect(() => service.load()).toThrow(/max_concurrent_sessions must be a positive integer/);
    });

    it('throws ConfigError for invalid max_queue_depth', () => {
      process.env[ENV_VARS.MAX_QUEUE_DEPTH] = '-5';

      const service = new ConfigService(tempDir);

      expect(() => service.load()).toThrow(/max_queue_depth must be a positive integer/);
    });

    it('throws ConfigError for invalid default_timeout_minutes', () => {
      process.env[ENV_VARS.DEFAULT_TIMEOUT_MINUTES] = '0';

      const service = new ConfigService(tempDir);

      expect(() => service.load()).toThrow(/default_timeout_minutes must be a positive integer/);
    });

    it('throws ConfigError for invalid log_level', () => {
      process.env[ENV_VARS.LOG_LEVEL] = 'invalid';

      const service = new ConfigService(tempDir);

      expect(() => service.load()).toThrow(/log_level must be one of/);
    });

    it('throws ConfigError with multiple validation errors', () => {
      process.env[ENV_VARS.PORT] = '0';
      process.env[ENV_VARS.MAX_CONCURRENT_SESSIONS] = '-1';

      const service = new ConfigService(tempDir);

      expect(() => service.load()).toThrow(/port must be between/);
      expect(() => service.load()).toThrow(/max_concurrent_sessions must be/);
    });

    it('throws ConfigError for malformed JSON', () => {
      fs.writeFileSync(configPath, '{ invalid json }');

      const service = new ConfigService(tempDir);

      expect(() => service.load()).toThrow(ConfigError);
      expect(() => service.load()).toThrow(/Failed to parse config.json/);
    });
  });

  describe('caching', () => {
    it('returns cached config on subsequent calls', () => {
      fs.writeFileSync(configPath, JSON.stringify({ port: 4000 }));

      const service = new ConfigService(tempDir);
      const config1 = service.load();

      // Modify file after first load
      fs.writeFileSync(configPath, JSON.stringify({ port: 5000 }));

      const config2 = service.load();

      // Should return same cached instance
      expect(config1).toBe(config2);
      expect(config2.port).toBe(4000);
    });

    it('clearCache() forces reload', () => {
      fs.writeFileSync(configPath, JSON.stringify({ port: 4000 }));

      const service = new ConfigService(tempDir);
      const config1 = service.load();
      expect(config1.port).toBe(4000);

      // Modify file and clear cache
      fs.writeFileSync(configPath, JSON.stringify({ port: 5000 }));
      service.clearCache();

      const config2 = service.load();
      expect(config2.port).toBe(5000);
      expect(config1).not.toBe(config2);
    });
  });

  describe('getConfigPath()', () => {
    it('returns the config file path', () => {
      const service = new ConfigService(tempDir);

      expect(service.getConfigPath()).toBe(configPath);
    });
  });

  describe('global singleton', () => {
    it('getConfigService() returns singleton instance', () => {
      const service1 = getConfigService(tempDir);
      const service2 = getConfigService(tempDir);

      expect(service1).toBe(service2);
    });

    it('resetConfigService() clears singleton', () => {
      const service1 = getConfigService(tempDir);
      resetConfigService();
      const service2 = getConfigService(tempDir);

      expect(service1).not.toBe(service2);
    });
  });
});
