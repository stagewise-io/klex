import './ai-sdk-warnings';
import './log-source-maps';

import {
  attachDiagnosticLogTransport,
  attachOtelTransport,
  createLogger,
} from '@stagewise/logger';

import { parseCliArgs } from '@/cli';
import { writeTerminationLog } from '@/error-diagnostics';
import { createLogStore } from '@/log-store';
import { createUpdateBootstrap } from '@/update-bootstrap';

const cli = parseCliArgs(process.argv.slice(2));
const logStore = createLogStore(500);
const logger = createLogger({
  name: 'klex',
  verbose: cli.verbose,
  // DEBUG feeds the diagnostics log; console and OTel keep their own minimums.
  minLevel: cli.telemetryLevel === 'debug' ? 'TRACE' : 'DEBUG',
  capture: cli.headless ? undefined : (entry) => logStore.add(entry),
  console: cli.headless,
  mask: { caseInsensitive: true },
});

// Runs before Node's default handler exits the process, for uncaught
// exceptions and unhandled rejections alike.
process.on('uncaughtExceptionMonitor', (error, origin) => {
  writeTerminationLog({
    kind:
      origin === 'unhandledRejection'
        ? 'unhandled_rejection'
        : 'process_crashed',
    component: 'process',
    error,
  });
});

async function main(): Promise<void> {
  if (cli.verifyNative) {
    const { runNativeVerification } = await import('@/release/verify-native');
    process.exit(await runNativeVerification());
  }
  const bootstrap = createUpdateBootstrap({
    logging: logger,
    cli,
    disposeLogging: () => logger[Symbol.asyncDispose](),
    onStartupFailure: () => {
      logger.settings.type = 'pretty';
    },
    loadApplication: async (updateManager, healthServer) => {
      // Keep application schemas, native modules and service imports out of the
      // update path, including in the single-file SEA bundle.
      const { createApplication } = await import('@/application');
      return createApplication({
        cli,
        logging: logger,
        logStore,
        updateManager,
        healthServer,
        attachTelemetryLogging: (options) =>
          attachOtelTransport(logger, options, cli.verbose),
        attachDiagnosticLog: (write) =>
          attachDiagnosticLogTransport(logger, write),
        closeInfrastructure: () => bootstrap.close(),
        disposeLogging: () => logger[Symbol.asyncDispose](),
      });
    },
  });
  await bootstrap.start();
}

main().catch(async (error: unknown) => {
  logger.settings.type = 'pretty';
  logger.fatal({ error }, 'Klex Bot startup failed');
  writeTerminationLog({
    kind: 'process_crashed',
    component: 'startup',
    error,
  });
  await logger[Symbol.asyncDispose]();
  process.exitCode = 1;
});
