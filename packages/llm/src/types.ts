export type LlmPart =
  | { type: 'text'; text: string }
  | { type: 'file'; mimeType: string; data: Buffer; name: string };

export interface LlmRequest {
  system: string;
  parts: LlmPart[];
  jsonSchema: Record<string, unknown>;
  /** Simple jobs ask for little thinking, which is billed like answer text. */
  thinking?: 'low';
  /** 0 asks for the most repeatable answer. */
  temperature?: number;
  /** The same seed with the same request gives the same answer more often. */
  seed?: number;
}

export interface LlmResponse {
  /** Raw JSON text returned by the model. */
  json: string;
  /** `cachedInputTokens` is the part of the input the provider served from its cache (billed at a discount). */
  usage: { inputTokens: number; outputTokens: number; cachedInputTokens?: number };
}

export type LlmUsage = LlmResponse['usage'];

/** Adds `from` into `into`. The cached count only appears once some input was actually served from the cache. */
export function addUsage(into: LlmUsage, from: LlmUsage): LlmUsage {
  into.inputTokens += from.inputTokens;
  into.outputTokens += from.outputTokens;
  if (from.cachedInputTokens) into.cachedInputTokens = (into.cachedInputTokens ?? 0) + from.cachedInputTokens;
  return into;
}

/** `total` minus `before`: what was used in between. */
export const usageSince = (total: LlmUsage, before: LlmUsage): LlmUsage => {
  const cached = (total.cachedInputTokens ?? 0) - (before.cachedInputTokens ?? 0);
  return { inputTokens: total.inputTokens - before.inputTokens, outputTokens: total.outputTokens - before.outputTokens, ...(cached ? { cachedInputTokens: cached } : {}) };
};

/** The AI replied, and was paid for, but the reply cannot be used. Asking again may well fail again. */
export class BadAnswer extends Error {
  constructor(message: string, public usage: LlmUsage = { inputTokens: 0, outputTokens: 0 }) { super(message); }
}

/** The only surface the rest of the system knows. A new AI vendor means one new file that implements it. */
export interface LlmProvider {
  name: string;
  model: string;
  capabilities: { fileInput: boolean; maxInlineFileBytes: number };
  generateJson(request: LlmRequest): Promise<LlmResponse>;
}

export interface LlmSettings {
  provider: string;
  model: string;
  /** For providers that use an API key. */
  apiKey?: string;
  /** For Vertex: path to a service account JSON file, and the region ("global" by default). */
  credentialsFile?: string;
  location?: string;
}
