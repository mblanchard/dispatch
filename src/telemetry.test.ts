/**
 * Tests for telemetry configuration and initialization.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  getTelemetryConfig,
  initTelemetry,
  shutdownTelemetry,
  isTelemetryInitialized,
  getCurrentConfig,
  getTracer,
  getMeter,
} from './telemetry.js';

// Mock the logging module to suppress output during tests
vi.mock('./logging/index.js', () => ({
  createLogger: () => ({
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
    child: vi.fn(() => ({
      trace: vi.fn(),
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      fatal: vi.fn(),
    })),
  }),
}));

describe('telemetry', () => {
  const originalEnv = { ...process.env };

  beforeEach(async () => {
    // Reset environment
    process.env = { ...originalEnv };
    // Ensure SDK is shutdown before each test
    await shutdownTelemetry();
  });

  afterEach(async () => {
    // Cleanup
    await shutdownTelemetry();
    process.env = originalEnv;
  });

  describe('getTelemetryConfig', () => {
    it('should return default config when no env vars set', () => {
      delete process.env.OTEL_EXPORTER;
      delete process.env.OTEL_SERVICE_NAME;
      delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
      delete process.env.OTEL_METRIC_EXPORT_INTERVAL;
      delete process.env.OTEL_DEBUG;

      const config = getTelemetryConfig();

      expect(config.serviceName).toBe('dispatch');
      expect(config.exporterType).toBe('none');
      expect(config.otlpEndpoint).toBe('http://localhost:4318');
      expect(config.metricExportIntervalMs).toBe(60000);
      expect(config.debug).toBe(false);
    });

    it('should read OTEL_EXPORTER env var', () => {
      process.env.OTEL_EXPORTER = 'console';

      const config = getTelemetryConfig();

      expect(config.exporterType).toBe('console');
    });

    it('should read OTEL_SERVICE_NAME env var', () => {
      process.env.OTEL_SERVICE_NAME = 'my-service';

      const config = getTelemetryConfig();

      expect(config.serviceName).toBe('my-service');
    });

    it('should read OTEL_EXPORTER_OTLP_ENDPOINT env var', () => {
      process.env.OTEL_EXPORTER_OTLP_ENDPOINT = 'http://collector:4318';

      const config = getTelemetryConfig();

      expect(config.otlpEndpoint).toBe('http://collector:4318');
    });

    it('should read OTEL_METRIC_EXPORT_INTERVAL env var', () => {
      process.env.OTEL_METRIC_EXPORT_INTERVAL = '30000';

      const config = getTelemetryConfig();

      expect(config.metricExportIntervalMs).toBe(30000);
    });

    it('should read OTEL_DEBUG env var (true)', () => {
      process.env.OTEL_DEBUG = 'true';

      const config = getTelemetryConfig();

      expect(config.debug).toBe(true);
    });

    it('should read OTEL_DEBUG env var (1)', () => {
      process.env.OTEL_DEBUG = '1';

      const config = getTelemetryConfig();

      expect(config.debug).toBe(true);
    });

    it('should default invalid exporter to none', () => {
      process.env.OTEL_EXPORTER = 'invalid-exporter';

      const config = getTelemetryConfig();

      expect(config.exporterType).toBe('none');
    });

    it('should support otlp exporter type', () => {
      process.env.OTEL_EXPORTER = 'otlp';

      const config = getTelemetryConfig();

      expect(config.exporterType).toBe('otlp');
    });
  });

  describe('initTelemetry', () => {
    it('should initialize telemetry SDK', () => {
      expect(isTelemetryInitialized()).toBe(false);

      initTelemetry();

      expect(isTelemetryInitialized()).toBe(true);
    });

    it('should only initialize once', () => {
      initTelemetry();
      initTelemetry(); // Second call should be no-op

      expect(isTelemetryInitialized()).toBe(true);
    });

    it('should accept override config', () => {
      initTelemetry({
        serviceName: 'override-service',
        exporterType: 'none',
      });

      const config = getCurrentConfig();

      expect(config?.serviceName).toBe('override-service');
    });

    it('should store current config', () => {
      initTelemetry();

      const config = getCurrentConfig();

      expect(config).not.toBeNull();
      expect(config?.serviceName).toBe('dispatch');
    });

    it('should initialize with console exporter', () => {
      initTelemetry({ exporterType: 'console' });

      expect(isTelemetryInitialized()).toBe(true);
      const config = getCurrentConfig();
      expect(config?.exporterType).toBe('console');
      // Logging is handled by pino - behavior verified by config
    });

    it('should initialize with otlp exporter', () => {
      initTelemetry({ exporterType: 'otlp', otlpEndpoint: 'http://test:4318' });

      expect(isTelemetryInitialized()).toBe(true);
      const config = getCurrentConfig();
      expect(config?.exporterType).toBe('otlp');
      expect(config?.otlpEndpoint).toBe('http://test:4318');
      // Logging is handled by pino - behavior verified by config
    });
  });

  describe('shutdownTelemetry', () => {
    it('should shutdown telemetry SDK', async () => {
      initTelemetry();
      expect(isTelemetryInitialized()).toBe(true);

      await shutdownTelemetry();

      expect(isTelemetryInitialized()).toBe(false);
    });

    it('should clear current config', async () => {
      initTelemetry();
      expect(getCurrentConfig()).not.toBeNull();

      await shutdownTelemetry();

      expect(getCurrentConfig()).toBeNull();
    });

    it('should handle double shutdown gracefully', async () => {
      initTelemetry();

      await shutdownTelemetry();
      await shutdownTelemetry(); // Should not throw

      expect(isTelemetryInitialized()).toBe(false);
    });

    it('should handle shutdown without initialization', async () => {
      expect(isTelemetryInitialized()).toBe(false);

      await shutdownTelemetry(); // Should not throw

      expect(isTelemetryInitialized()).toBe(false);
    });
  });

  describe('isTelemetryInitialized', () => {
    it('should return false before initialization', () => {
      expect(isTelemetryInitialized()).toBe(false);
    });

    it('should return true after initialization', () => {
      initTelemetry();

      expect(isTelemetryInitialized()).toBe(true);
    });

    it('should return false after shutdown', async () => {
      initTelemetry();
      await shutdownTelemetry();

      expect(isTelemetryInitialized()).toBe(false);
    });
  });

  describe('getCurrentConfig', () => {
    it('should return null before initialization', () => {
      expect(getCurrentConfig()).toBeNull();
    });

    it('should return config after initialization', () => {
      initTelemetry();

      const config = getCurrentConfig();

      expect(config).not.toBeNull();
      expect(config).toHaveProperty('serviceName');
      expect(config).toHaveProperty('exporterType');
    });
  });

  describe('getTracer', () => {
    it('should return tracer with default name', () => {
      const tracer = getTracer();

      expect(tracer).toBeDefined();
    });

    it('should return tracer with custom name', () => {
      const tracer = getTracer('custom-tracer');

      expect(tracer).toBeDefined();
    });
  });

  describe('getMeter', () => {
    it('should return meter with default name', () => {
      const meter = getMeter();

      expect(meter).toBeDefined();
    });

    it('should return meter with custom name', () => {
      const meter = getMeter('custom-meter');

      expect(meter).toBeDefined();
    });
  });
});
