import { geminiProvider } from './gemini';
import { vertexProvider } from './vertex';
import { ollamaProvider } from './ollama';
import type { LlmProvider, LlmSettings } from './types';

export * from './types';
export * from './schema';
export * from './select';
export * from './verify';
export * from './extractTender';
export * from './relevance';

const providers: Record<string, { needs?: 'apiKey' | 'credentialsFile'; make: (settings: LlmSettings) => LlmProvider }> = {
  gemini: { needs: 'apiKey', make: (settings) => geminiProvider(settings) },
  vertex: { needs: 'credentialsFile', make: vertexProvider },
  // Runs on this machine; needs no key.
  ollama: { make: (settings) => ollamaProvider(settings) },
};
const SETTING_NAMES = { apiKey: 'LLM_API_KEY', credentialsFile: 'LLM_CREDENTIALS_FILE' };

export function createProvider(settings: LlmSettings): LlmProvider {
  const provider = providers[settings.provider];
  if (!provider) throw new Error(`unknown LLM_PROVIDER "${settings.provider}" (available: ${Object.keys(providers).join(', ')})`);
  if (provider.needs && !settings[provider.needs]) throw new Error(`${SETTING_NAMES[provider.needs]} is not set in .env`);
  if (!settings.model) throw new Error('LLM_MODEL is not set in .env');
  return provider.make(settings);
}
export * from './locate';
export * from './passages';
export * from './classify';
export * from './ocr';
export { ollamaProvider } from './ollama';
