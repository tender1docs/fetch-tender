import { describe, expect, it } from 'vitest';
import { extractTender } from '../src/extractTender';
import { geminiProvider } from '../src/gemini';
import { jsonSchema } from '../src/schema';
import { packText } from '../src/select';
import { createProvider } from '../src/index';
import { vertexUrl } from '../src/vertex';
import type { LlmProvider } from '../src/types';

const empty = Object.fromEntries(Object.keys((jsonSchema() as any).properties).map((k) => [k, null])) as any;
const answer = {
  ...empty, summary: 's', requiredDocuments: [], contractTerms: [], conflicts: [],
  bidSecurity: { value: 'Rs. 5 lakh', file: 'nit.pdf', quote: 'EMD of Rs. 5 lakh' },
  contact: { value: '999', file: 'nit.pdf', quote: 'call 999' },
  eligibility: [{ type: 'financial', requirement: 'Turnover 5 crore', file: 'nit.pdf', quote: 'turnover  of Rs 5 Crore' }],
};

const fake = (replies: string[]): LlmProvider => ({
  name: 'fake', model: 'fake', capabilities: { fileInput: false, maxInlineFileBytes: 0 },
  generateJson: async () => ({ json: replies.shift()!, usage: { inputTokens: 10, outputTokens: 2 } }),
});
const input = {
  website: 'Tender 1', scans: [{ name: 'scan.pdf', data: Buffer.from('x') }],
  documents: [{ name: 'nit.pdf', text: 'Bidders pay EMD of Rs. 5 lakh. Minimum turnover\nof Rs 5 crore.' }],
};

describe('extractTender', () => {
  it('flags a quote that is not in the cited file', async () => {
    const out = await extractTender(fake([JSON.stringify(answer)]), input, 100_000);
    expect(out.checks).toEqual({ bidSecurity: 'verified', contact: 'not-found', 'eligibility.0': 'verified' });
    expect(out.coverage.omitted).toEqual(['scan.pdf']);
  });
  it('retries once on a badly shaped answer, then gives up', async () => {
    const out = await extractTender(fake(['oops', JSON.stringify(answer)]), input, 100_000);
    expect(out.usage.inputTokens).toBe(20);
    await expect(extractTender(fake(['{}', '{}']), input, 100_000)).rejects.toThrow(/expected shape/);
  });
});

describe('a large tender', () => {
  it('is split into several requests with nothing cut away', () => {
    const long = 'filler line\n'.repeat(5_000) + 'ELIGIBILITY turnover\n' + 'filler line\n'.repeat(5_000);
    const out = packText([{ name: 'big.pdf', text: long }], 30_000);
    expect(out.groups.length).toBeGreaterThan(1);
    expect(out.groups.flat().map((s) => s.text).join('')).toBe(long);
    expect(out.groups.every((g) => g.reduce((n, s) => n + s.text.length, 0) <= 30_000)).toBe(true);
    expect(out.omitted).toEqual([]);
  });
  it('says what it could not read when it is bigger than the most allowed', () => {
    const out = packText([{ name: 'huge.pdf', text: 'x'.repeat(10_000) }], 1_000);
    expect(out.groups).toHaveLength(6);
    expect(out.omitted).toEqual(['huge.pdf (part)']);
  });
  it('joins the answers, lets a corrigendum win and reports the difference', async () => {
    const part = (value: string, file: string) => JSON.stringify({ ...answer, eligibility: [], contact: null,
      bidSecurity: { value, file, quote: value }, requiredDocuments: [{ item: 'PAN card', file, quote: 'PAN card' }] });
    const documents = [{ name: 'nit.pdf', text: 'eligibility EMD 5 lakh '.repeat(3) }, { name: 'corrigendum.pdf', text: 'EMD 6 lakh '.repeat(3) }];
    const out = await extractTender(fake([part('5 lakh', 'nit.pdf'), part('6 lakh', 'corrigendum.pdf')]), { website: 'w', documents, scans: [] }, 80);
    expect(out.result.bidSecurity?.value).toBe('6 lakh');
    expect(out.result.conflicts.join()).toContain('5 lakh');
    expect(out.result.requiredDocuments).toHaveLength(1);
    expect(out.usage.inputTokens).toBe(20);
  });
});

describe('gemini adapter', () => {
  it('sends the key in a header, retries when busy and reads the answer', async () => {
    const calls: any[] = [];
    const fetchFn = (async (url: string, init: any) => {
      calls.push({ url, init });
      if (calls.length === 1) return new Response('busy', { status: 429 });
      return Response.json({
        candidates: [{ finishReason: 'STOP', content: { parts: [{ text: '{"a":1}' }] } }],
        usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 3, thoughtsTokenCount: 2 },
      });
    }) as unknown as typeof fetch;
    const provider = geminiProvider({ provider: 'gemini', model: 'gemini-3.8-flash', apiKey: 'SECRET' }, fetchFn, 1);
    expect(await provider.generateJson({ system: 's', parts: [{ type: 'text', text: 't' }], jsonSchema: {} }))
      .toEqual({ json: '{"a":1}', usage: { inputTokens: 7, outputTokens: 5 } });
    expect(calls[1].url).not.toContain('SECRET');
    expect(calls[1].init.headers['x-goog-api-key']).toBe('SECRET');
  });

  it('reports the input Google served from its cache', async () => {
    const fetchFn = (async () => Response.json({
      candidates: [{ finishReason: 'STOP', content: { parts: [{ text: '{}' }] } }],
      usageMetadata: { promptTokenCount: 1000, cachedContentTokenCount: 800, candidatesTokenCount: 4 },
    })) as unknown as typeof fetch;
    const provider = geminiProvider({ provider: 'gemini', model: 'm', apiKey: 'k' }, fetchFn, 1);
    expect((await provider.generateJson({ system: 's', parts: [], jsonSchema: {} })).usage)
      .toEqual({ inputTokens: 1000, outputTokens: 4, cachedInputTokens: 800 });
  });
});

describe('vertex settings', () => {
  it('builds global and regional addresses', () => {
    expect(vertexUrl('p', 'global', 'm')).toBe('https://aiplatform.googleapis.com/v1/projects/p/locations/global/publishers/google/models/m:generateContent');
    expect(vertexUrl('p', 'asia-south1', 'm')).toContain('https://asia-south1-aiplatform.googleapis.com/');
  });
  it('says which setting is missing', () => {
    expect(() => createProvider({ provider: 'vertex', model: 'm' })).toThrow('LLM_CREDENTIALS_FILE');
    expect(() => createProvider({ provider: 'gemini', model: 'm' })).toThrow('LLM_API_KEY');
  });
});
