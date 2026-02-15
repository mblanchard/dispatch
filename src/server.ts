/**
 * Dispatch server entry point.
 *
 * Initializes telemetry, creates the app using createApp factory,
 * registers signal handlers, and starts the server.
 */

import path from 'path';
import { initTelemetry, shutdownTelemetry } from './telemetry.js';
import { ConfigService, ConfigError } from './services/ConfigService.js';
import { registerShutdownHandlers } from './services/ShutdownService.js';
import { createApp } from './createApp.js';
import { createLogger } from './logging/index.js';

const log = createLogger('Server');

// Initialize telemetry before anything else
initTelemetry();

// Load configuration from the Dispatch project root (fails fast on invalid config)
const projectRoot = path.resolve(import.meta.dirname, '..');
const configService = new ConfigService(projectRoot);
let config;
try {
  config = configService.load();
} catch (err) {
  if (err instanceof ConfigError) {
    log.error({ err }, 'Configuration error');
    process.exit(1);
  }
  throw err;
}

// Create the application
const { httpServer, services, startup } = createApp({
  configService,
  additionalCleanup: [
    () => shutdownTelemetry(),
  ],
});

// Register signal handlers for graceful shutdown
registerShutdownHandlers(services.shutdownService);

// Startup function - performs recovery then starts listening
const runServer = async () => {
  // Run startup tasks (recovery, health checks)
  await startup();

  // Start server after startup completes
  httpServer.listen(config.port, () => {
    log.info({ port: config.port }, 'Dispatch server listening');
  });
};

// Run startup
runServer().catch((error) => {
  log.error({ err: error }, 'Startup failed');
  process.exit(1);
});

// Re-export createApp for use in tests
export { createApp } from './createApp.js';
export type { CreateAppOptions, AppInstance, AppServices } from './createApp.js';
