import { loadLLMConfig, PROVIDER_API_KEY_ENV, resolveApiKey } from '../client.js';
import { MistralBatchClient } from './mistral-batch.js';
import { OpenRouterBatchClient } from './openrouter-batch.js';
import type { BatchClient, BatchProvider } from './types.js';

export * from './types.js';
export * from './models.js';
export { MistralBatchClient } from './mistral-batch.js';
export { OpenRouterBatchClient } from './openrouter-batch.js';

export function createBatchClient(
  provider: BatchProvider,
  options?: { apiKey?: string; maxRequestsPerBatch?: number }
): BatchClient {
  const storedConfig = loadLLMConfig();
  const storedKey = storedConfig?.provider === provider ? storedConfig.apiKey : undefined;
  const apiKey = options?.apiKey ?? resolveApiKey(provider, storedKey);

  if (!apiKey) {
    const envVar = PROVIDER_API_KEY_ENV[provider] ?? `${provider.toUpperCase()}_API_KEY`;
    throw new Error(
      `Missing API key for ${provider} batch processing. Set ${envVar} or configure ${provider} via \`code-insights config llm\`.`
    );
  }

  if (provider === 'mistral') {
    return new MistralBatchClient({
      apiKey,
      maxRequestsPerBatch: options?.maxRequestsPerBatch,
    });
  }

  return new OpenRouterBatchClient({
    apiKey,
    maxRequestsPerBatch: options?.maxRequestsPerBatch,
  });
}
