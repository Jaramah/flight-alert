import { createProvider } from './adapters/provider/index.ts';
import { buildApp } from './api/server.ts';
import { loadConfig } from './config/config.ts';
import { createPool } from './db/index.ts';
import { PgRepository } from './db/repository.ts';
import { loadAndVerifyApnsKey } from './push/apns.ts';

/** Process entrypoint: load config, verify APNs key usability, wire deps, start the server. */
async function main(): Promise<void> {
  const config = loadConfig();

  // If APNs is configured, prove the key is usable now — not at first push.
  if (config.apns.configured && config.apns.keyPath !== null) {
    loadAndVerifyApnsKey(config.apns.keyPath);
    console.log('APNs signing key verified.');
  }

  const provider = createProvider(config);
  const pool = createPool(config);
  const repository = new PgRepository(pool);
  const app = await buildApp({ provider, repository, logLevel: config.logLevel });

  await app.listen({ port: config.port, host: '0.0.0.0' });
  app.log.info(`flight-alert server listening on :${config.port} (provider=${provider.name})`);
}

main().catch((err) => {
  console.error('Fatal startup error:', err);
  process.exitCode = 1;
});
