import { loadConfig } from './config/config.ts';
import { ServerRuntime } from './runtime.ts';

/** Process entrypoint: build the runtime (validates APNs key, wires the delivery worker),
 * start it, and shut it down gracefully on signals. */
async function main(): Promise<void> {
  const config = loadConfig();
  const runtime = await ServerRuntime.create(config);
  try {
    await runtime.start(); // resource-transactional; self-cleans on failure
  } catch (err) {
    // Belt-and-suspenders: ensure nothing survives a partial start (idempotent).
    await runtime.stop().catch(() => undefined);
    throw err;
  }
  runtime.app.log.info(
    `flight-alert server listening on :${config.port} (provider=${config.provider}, ` +
      `deliveryWorker=${runtime.worker !== null ? 'on' : 'off'})`,
  );

  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    runtime.app.log.info(`received ${signal}, shutting down…`);
    runtime
      .stop()
      .then(() => process.exit(0))
      .catch((err) => {
        console.error('error during shutdown:', err);
        process.exit(1);
      });
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('Fatal startup error:', err);
  process.exitCode = 1;
});
