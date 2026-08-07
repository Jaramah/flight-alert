import { createProvider } from './adapters/provider/index.ts';
import { buildApp } from './api/server.ts';
import { loadConfig } from './config/config.ts';

/** Process entrypoint: load config, wire the provider, start the HTTP server. */
async function main(): Promise<void> {
  const config = loadConfig();
  const provider = createProvider(config);
  const app = await buildApp({ provider, logLevel: config.logLevel });

  await app.listen({ port: config.port, host: '0.0.0.0' });
  app.log.info(`flight-alert server listening on :${config.port} (provider=${provider.name})`);
}

main().catch((err) => {
  console.error('Fatal startup error:', err);
  process.exitCode = 1;
});
