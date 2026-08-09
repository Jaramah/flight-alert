import type { AppConfig } from '../../config/config.ts';
import type { FlightDataProvider } from './FlightDataProvider.ts';
import { MockProvider } from './mock/MockProvider.ts';
import { AeroDataBoxProvider } from './aerodatabox/AeroDataBoxProvider.ts';

/**
 * Select the concrete provider from config. `mock` is always available; real vendors are
 * registered here as one additional case each, with zero changes elsewhere.
 */
export function createProvider(config: AppConfig): FlightDataProvider {
  switch (config.provider) {
    case 'mock':
      return new MockProvider();
    case 'aerodatabox':
      if (config.providerApiKey === null) {
        throw new Error(
          'PROVIDER=aerodatabox requires PROVIDER_API_KEY. ' +
            'Set PROVIDER_BASE_URL too if you use a non-RapidAPI (direct/API.Market) endpoint.',
        );
      }
      return new AeroDataBoxProvider({
        apiKey: config.providerApiKey,
        baseUrl: config.providerBaseUrl,
      });
    default:
      throw new Error(
        `Unknown PROVIDER "${config.provider}". Available: mock, aerodatabox. ` +
          `Add the concrete adapter in adapters/provider/index.ts.`,
      );
  }
}
