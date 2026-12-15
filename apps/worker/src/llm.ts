import { config } from '@tender/core';
import { createProvider, type LlmProvider } from '@tender/llm';
import { guardProvider } from './guards';

/** The stronger model for second opinions, or nothing when none is set. */
export const reviewProviderFromConfig = (): LlmProvider | undefined =>
  config.LLM_REVIEW_MODEL
    ? guardProvider(createProvider({
      provider: config.LLM_PROVIDER, model: config.LLM_REVIEW_MODEL, apiKey: config.LLM_API_KEY,
      credentialsFile: config.LLM_CREDENTIALS_FILE, location: config.LLM_LOCATION,
    }))
    : undefined;

export const providerFromConfig = (): LlmProvider =>
  guardProvider(createProvider({
    provider: config.LLM_PROVIDER, model: config.LLM_MODEL, apiKey: config.LLM_API_KEY,
    credentialsFile: config.LLM_CREDENTIALS_FILE, location: config.LLM_LOCATION,
  }));
