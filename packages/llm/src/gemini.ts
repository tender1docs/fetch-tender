import { BadAnswer, type LlmProvider, type LlmSettings } from './types';

const API = 'https://generativelanguage.googleapis.com/v1beta/models';

/** Where to send the request and how to sign in: the only things that differ between Google's two APIs. */
export interface GoogleEndpoint {
  name: string;
  url: string;
  headers(): Promise<Record<string, string>>;
}

export function geminiProvider({ model, apiKey }: LlmSettings, fetchFn: typeof fetch = fetch, waitMs = 5000): LlmProvider {
  return googleProvider(model, {
    name: 'gemini',
    url: `${API}/${encodeURIComponent(model)}:generateContent`,
    // The key goes in a header so it never appears in logged addresses.
    headers: async () => ({ 'x-goog-api-key': apiKey! }),
  }, fetchFn, waitMs);
}

export function googleProvider(model: string, endpoint: GoogleEndpoint, fetchFn: typeof fetch = fetch, waitMs = 5000): LlmProvider {
  return {
    name: endpoint.name,
    model,
    capabilities: { fileInput: true, maxInlineFileBytes: 15_000_000 },
    async generateJson({ system, parts, jsonSchema, thinking, temperature, seed }) {
      const body = JSON.stringify({
        systemInstruction: { parts: [{ text: system }] },
        contents: [{
          role: 'user',
          parts: parts.flatMap((p) => p.type === 'text'
            ? [{ text: p.text }]
            : [{ text: `The next attachment is the file "${p.name}".` }, { inlineData: { mimeType: p.mimeType, data: p.data.toString('base64') } }]),
        }],
        generationConfig: { responseMimeType: 'application/json', responseJsonSchema: jsonSchema, maxOutputTokens: 32_768, ...(temperature !== undefined ? { temperature } : {}), ...(seed !== undefined ? { seed } : {}), ...(thinking ? { thinkingConfig: { thinkingLevel: 'LOW' } } : {}) },
      });
      for (let attempt = 0; ; attempt++) {
        const response = await fetchFn(endpoint.url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...(await endpoint.headers()) },
          body,
          signal: AbortSignal.timeout(Number(process.env.AI_TIMEOUT_MS) || 300_000),
        });
        if ((response.status === 429 || response.status >= 500) && attempt < (Number(process.env.AI_RETRIES) || 3)) {
          // Waits longer each time, with a little random spread so many retries do not all land at once.
          await new Promise((r) => setTimeout(r, waitMs * 2 ** attempt * (0.8 + Math.random() * 0.4)));
          continue;
        }
        if (!response.ok) throw new Error(`${endpoint.name} returned ${response.status}: ${(await response.text()).slice(0, 400)}`);
        const data: any = await response.json();
        const candidate = data.candidates?.[0];
        const counted = data.usageMetadata ?? {};
        const usage = {
          inputTokens: counted.promptTokenCount ?? 0,
          outputTokens: (counted.candidatesTokenCount ?? 0) + (counted.thoughtsTokenCount ?? 0),
          // Part of the input above, served from Google's cache when the start of a request repeats.
          ...(counted.cachedContentTokenCount ? { cachedInputTokens: counted.cachedContentTokenCount as number } : {}),
        };
        if (!candidate || (candidate.finishReason && candidate.finishReason !== 'STOP')) {
          throw new BadAnswer(`${endpoint.name} gave no complete answer (${candidate?.finishReason ?? data.promptFeedback?.blockReason ?? 'empty'})`, usage);
        }
        const json = (candidate.content?.parts ?? []).filter((p: any) => !p.thought).map((p: any) => p.text ?? '').join('').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '');
        return { json, usage };
      }
    },
  };
}
