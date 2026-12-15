// A model running on this machine through Ollama. Nothing leaves the computer and nothing is billed.
import { BadAnswer, type LlmProvider, type LlmSettings } from './types';

/** How much text the model is given room for, in tokens. Larger needs more graphics memory. */
const CONTEXT = Number(process.env.OLLAMA_CONTEXT) || 32_768;

export function ollamaProvider({ model }: LlmSettings, fetchFn: typeof fetch = fetch): LlmProvider {
  const base = (process.env.OLLAMA_URL || 'http://127.0.0.1:11434').replace(/\/$/, '');
  return {
    name: 'ollama',
    model,
    // Scanned PDFs cannot be sent; they are listed as not read.
    capabilities: { fileInput: false, maxInlineFileBytes: 0 },
    async generateJson({ system, parts, jsonSchema }) {
      const text = parts.map((p) => (p.type === 'text' ? p.text : '')).join('\n\n');
      const response = await fetchFn(`${base}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model, stream: false, format: jsonSchema,
          messages: [{ role: 'system', content: system }, { role: 'user', content: text }],
          options: { temperature: 0, num_ctx: CONTEXT },
        }),
        signal: AbortSignal.timeout(Number(process.env.AI_TIMEOUT_MS) || 900_000),
      });
      if (!response.ok) throw new Error(`ollama returned ${response.status}: ${(await response.text()).slice(0, 400)}`);
      const data: any = await response.json();
      const usage = { inputTokens: data.prompt_eval_count ?? 0, outputTokens: data.eval_count ?? 0 };
      // A prompt longer than the room given is cut silently, so it is treated as a failed answer.
      if (usage.inputTokens >= CONTEXT - 16) throw new BadAnswer(`the text was longer than the model's ${CONTEXT}-token limit`, usage);
      if (!data.message?.content) throw new BadAnswer('ollama sent an empty answer', usage);
      return { json: data.message.content, usage };
    },
  };
}
