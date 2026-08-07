import type { AppConfig } from '../../config/config.ts';
import type { FlightDataProvider } from './FlightDataProvider.ts';
import { MockProvider } from './mock/MockProvider.ts';

/**
 * Select the concrete provider from config. `mock` is always available; the real vendor
 * (Ares's pick) is registered here as one additional case with zero changes elsewhere.
 */
export function createProvider(config: AppConfig): FlightDataProvider {
  switch (config.provider) {
    case 'mock':
      return new MockProvider();
    // case '<vendor>':
    //   return new VendorProvider({ apiKey: config.providerApiKey, baseUrl: config.providerBaseUrl });
    default:
      throw new Error(
        `Unknown PROVIDER "${config.provider}". Available: mock. ` +
          `Add the concrete adapter in adapters/provider/index.ts.`,
      );
  }
}
