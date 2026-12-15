import { describe, expect, it } from 'vitest';
import { transcribeScan } from '../src/ocr';
import type { LlmProvider } from '../src/types';

const provider = (json: string, fileInput = true): LlmProvider => ({
  name: 'f', model: 'f', capabilities: { fileInput, maxInlineFileBytes: 1000 },
  generateJson: async () => ({ json, usage: { inputTokens: 10, outputTokens: 5 } }),
});
const long = 'The bidder must hold a valid trade licence and submit it with the bid. '.repeat(5);
const scan = { name: 'scan.pdf', data: Buffer.from('x') };

describe('transcribeScan', () => {
  it('returns the pages in the same page-marked layout as other files', async () => {
    const out = await transcribeScan(provider(JSON.stringify({ pages: [{ page: 1, text: long }, { page: 2, text: ' ' }, { page: 3, text: long }] })), scan);
    expect(out?.text.startsWith('[page 1]\n')).toBe(true);
    expect(out?.text).toContain('[page 3]\n');
    expect(out?.text).not.toContain('[page 2]');
    expect(out?.usage).toEqual({ inputTokens: 10, outputTokens: 5 });
  });
  it('gives up, so the file is looked at directly, when the answer is cut off, tiny, or too big to send', async () => {
    expect(await transcribeScan(provider('{"pages":[{"page":1,"te'), scan)).toBeNull();
    expect(await transcribeScan(provider(JSON.stringify({ pages: [{ page: 1, text: 'hello' }] })), scan)).toBeNull();
    expect(await transcribeScan(provider('{}', false), scan)).toBeNull();
    expect(await transcribeScan(provider('{}'), { name: 'big.pdf', data: Buffer.alloc(5000) })).toBeNull();
  });
});
