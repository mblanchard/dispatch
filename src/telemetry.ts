/**
 * OpenTelemetry configuration and initialization for Dispatch.
 *
 * Supports configurable exporters via environment variables:
 * - OTEL_EXPORTER: 'console' | 'otlp' | 'none' (default: 'none')
 * - OTEL_EXPORTER_OTLP_ENDPOINT: OTLP endpoint URL (default: 'http://localhost:4318')
 * - OTEL_SERVICE_NAME: Service name (default: 'dispatch')
 *
 * Provides both tracing and metrics capabilities.
 */

import { NodeSDK } from '@opentelemetry/sdk-node';
import { Resource } from '@opentelemetry/resources';
import { ATTR_SERVICE_NAME, ATTR_SERVICE_VERSION } from '@opentelemetry/semantic-conventions';
import {
  ConsoleSpanExporter,
  SimpleSpanProcessor,
  SpanProcessor,
} from '@opentelemetry/sdk-trace-node';
import {
  ConsoleMetricExporter,
  PeriodicExportingMetricReader,
  MetricReader,
} from '@opentelemetry/sdk-metrics';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-http';
import { diag, DiagConsoleLogger, DiagLogLevel, trace, metrics } from '@opentelemetry/api';
import { createLogger } from './logging/index.js';

const log = createLogger('Telemetry');

// ============================================================================
// Types
// ============================================================================

/**
 * Supported exporter types.
 */
export type ExporterType = 'console' | 'otlp' | 'none';

/**
 * Telemetry configuration options.
 */
export interface TelemetryConfig {
  /** Service name for resource identification */
  serviceName: string;
  /** Service version */
  serviceVersion: string;
  /** Exporter type for traces and metrics */
  exporterType: ExporterType;
  /** OTLP endpoint URL (when using otlp exporter) */
  otlpEndpoint: string;
  /** Metric export interval in milliseconds */
  metricExportIntervalMs: number;
  /** Enable debug logging for OTel */
  debug: boolean;
}

// ============================================================================
// Configuration
// ============================================================================

/**
 * Get telemetry configuration from environment variables.
 */
export function getTelemetryConfig(): TelemetryConfig {
  const exporterType = (process.env.OTEL_EXPORTER || 'none') as ExporterType;

  return {
    serviceName: process.env.OTEL_SERVICE_NAME || 'dispatch',
    serviceVersion: process.env.npm_package_version || '1.0.0',
    exporterType: ['console', 'otlp', 'none'].includes(exporterType) ? exporterType : 'none',
    otlpEndpoint: process.env.OTEL_EXPORTER_OTLP_ENDPOINT || 'http://localhost:4318',
    metricExportIntervalMs: parseInt(process.env.OTEL_METRIC_EXPORT_INTERVAL || '60000', 10),
    debug: process.env.OTEL_DEBUG === 'true' || process.env.OTEL_DEBUG === '1',
  };
}

// ============================================================================
// Exporter Factories
// ============================================================================

/**
 * Create span processor based on configuration.
 */
function createSpanProcessor(config: TelemetryConfig): SpanProcessor | undefined {
  switch (config.exporterType) {
    case 'console':
      return new SimpleSpanProcessor(new ConsoleSpanExporter());

    case 'otlp':
      return new SimpleSpanProcessor(
        new OTLPTraceExporter({
          url: `${config.otlpEndpoint}/v1/traces`,
        })
      );

    case 'none':
    default:
      return undefined;
  }
}

/**
 * Create metric reader based on configuration.
 */
function createMetricReader(config: TelemetryConfig): MetricReader | undefined {
  switch (config.exporterType) {
    case 'console':
      return new PeriodicExportingMetricReader({
        exporter: new ConsoleMetricExporter(),
        exportIntervalMillis: config.metricExportIntervalMs,
      });

    case 'otlp':
      return new PeriodicExportingMetricReader({
        exporter: new OTLPMetricExporter({
          url: `${config.otlpEndpoint}/v1/metrics`,
        }),
        exportIntervalMillis: config.metricExportIntervalMs,
      });

    case 'none':
    default:
      return undefined;
  }
}

// ============================================================================
// SDK Management
// ============================================================================

let sdk: NodeSDK | null = null;
let currentConfig: TelemetryConfig | null = null;

/**
 * Initialize OpenTelemetry with configurable exporters.
 *
 * Reads configuration from environment variables. Call this before
 * any other OTel operations.
 *
 * @param overrideConfig - Optional config to override environment variables
 */
export function initTelemetry(overrideConfig?: Partial<TelemetryConfig>): void {
  if (sdk) {
    return; // Already initialized
  }

  const config = { ...getTelemetryConfig(), ...overrideConfig };
  currentConfig = config;

  // Enable debug logging if requested
  if (config.debug) {
    diag.setLogger(new DiagConsoleLogger(), DiagLogLevel.DEBUG);
  }

  // Create resource with service information
  const resource = new Resource({
    [ATTR_SERVICE_NAME]: config.serviceName,
    [ATTR_SERVICE_VERSION]: config.serviceVersion,
  });

  // Build SDK options
  const sdkOptions: ConstructorParameters<typeof NodeSDK>[0] = {
    resource,
  };

  // Add span processor if configured
  const spanProcessor = createSpanProcessor(config);
  if (spanProcessor) {
    sdkOptions.spanProcessor = spanProcessor;
  }

  // Add metric reader if configured
  const metricReader = createMetricReader(config);
  if (metricReader) {
    sdkOptions.metricReader = metricReader;
  }

  sdk = new NodeSDK(sdkOptions);
  sdk.start();

  if (config.exporterType !== 'none') {
    log.info({ exporterType: config.exporterType }, 'Telemetry initialized');
    if (config.exporterType === 'otlp') {
      log.info({ otlpEndpoint: config.otlpEndpoint }, 'OTLP endpoint configured');
    }
  }
}

/**
 * Gracefully shutdown the OTel SDK.
 *
 * Should be called during server shutdown to flush pending data.
 */
export async function shutdownTelemetry(): Promise<void> {
  if (sdk) {
    try {
      await sdk.shutdown();
    } catch (err) {
      log.error({ err }, 'Error during telemetry shutdown');
    }
    sdk = null;
    currentConfig = null;
  }
}

/**
 * Check if telemetry is initialized.
 */
export function isTelemetryInitialized(): boolean {
  return sdk !== null;
}

/**
 * Get the current telemetry configuration.
 */
export function getCurrentConfig(): TelemetryConfig | null {
  return currentConfig;
}

// ============================================================================
// Convenience Exports
// ============================================================================

/**
 * Get the tracer for creating spans.
 *
 * @param name - Tracer name (typically component name)
 * @returns OpenTelemetry Tracer
 */
export function getTracer(name: string = 'dispatch') {
  return trace.getTracer(name);
}

/**
 * Get the meter for creating metrics.
 *
 * @param name - Meter name (typically component name)
 * @returns OpenTelemetry Meter
 */
export function getMeter(name: string = 'dispatch') {
  return metrics.getMeter(name);
}
