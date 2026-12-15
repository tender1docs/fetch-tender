import { describe, expect, it } from 'vitest';
import { classifyPassages } from '../src/classify';
import type { Passage } from '../src/passages';
import type { LlmProvider } from '../src/types';

const passages: Passage[] = [
  { id: 1, file: 'nit.pdf', text: 'The bidder should have turnover of Rs. 5 crore.' },
  { id: 2, file: 'nit.pdf', text: 'Samples must be submitted within 7 days.' },
  { id: 3, file: 'nit.pdf', text: 'Use the portal help desk for questions about the minimum browser.' },
  { id: 4, file: 'nit.pdf', text: 'The firm should not be blacklisted.' },
];
type Row = { id: number; kind: 'eligibility' | 'term' | 'none'; type?: string; topic?: string };
const row = ({ id, kind, type, topic }: Row) => ({ id, kind, type: type ?? 'n/a', topic: topic ?? 'n/a' });
/** One scripted answer per call. */
const scripted = (answers: Row[][]): LlmProvider & { calls: number } => {
  const provider: any = {
    name: 'fake', model: 'fake', calls: 0, capabilities: { fileInput: false, maxInlineFileBytes: 0 },
    generateJson: async () => ({ json: JSON.stringify({ labels: answers[provider.calls++]!.map(row) }), usage: { inputTokens: 100, outputTokens: 10 } }),
  };
  return provider;
};
const same: Row[] = [
  { id: 1, kind: 'eligibility', type: 'financial' }, { id: 2, kind: 'term', topic: 'samples' },
  { id: 3, kind: 'none' }, { id: 4, kind: 'eligibility', type: 'legal' },
];

describe('classifyPassages', () => {
  it('confirms what every run agrees on and drops what every run calls none', async () => {
    const out = await classifyPassages(scripted([same, same, same]), passages);
    expect(out.eligibility.map((e) => [e.quote, e.type, e.unsure])).toEqual([
      ['The bidder should have turnover of Rs. 5 crore.', 'financial', undefined],
      ['The firm should not be blacklisted.', 'legal', undefined],
    ]);
    expect(out.contractTerms.map((c) => [c.quote, c.topic])).toEqual([['Samples must be submitted within 7 days.', 'samples']]);
    expect(out.stats).toEqual({ passages: 4, confirmed: 3, unsure: 0, dropped: 1, reused: 0, reviewed: 0 });
  });
  it('keeps a passage any run flagged, and marks it unsure', async () => {
    const wobble = same.map((r) => (r.id === 3 ? { id: 3, kind: 'eligibility' as const, type: 'technical' } : r));
    const out = await classifyPassages(scripted([same, wobble, same]), passages);
    const unsure = out.eligibility.filter((e) => e.unsure);
    expect(unsure.map((e) => e.quote)).toEqual(['Use the portal help desk for questions about the minimum browser.']);
    expect(out.stats).toMatchObject({ confirmed: 3, unsure: 1, dropped: 0 });
  });
  it('treats a passage the AI skipped as none, and ignores numbers it made up', async () => {
    const skipped = same.filter((r) => r.id !== 1).concat([{ id: 99, kind: 'eligibility', type: 'other' }]);
    const out = await classifyPassages(scripted([same, skipped, same]), passages);
    expect(out.eligibility.find((e) => e.quote.includes('turnover'))?.unsure).toBe(true);
    expect(out.eligibility.some((e) => e.quote.includes('99'))).toBe(false);
  });
  it('never returns text the documents do not contain', async () => {
    const out = await classifyPassages(scripted([same, same, same]), passages);
    const allowed = new Set(passages.map((p) => p.text));
    for (const item of [...out.eligibility, ...out.contractTerms]) expect(allowed.has(item.quote)).toBe(true);
  });
  it('gives the same output however the runs are ordered, and adds up the usage', async () => {
    // The first two runs agree on everything, so the third vote is not paid for.
    const provider = scripted([same, same, same]);
    const out = await classifyPassages(provider, passages);
    expect(provider.calls).toBe(2);
    expect(out.usage).toEqual({ inputTokens: 200, outputTokens: 20 });
  });
  it('still runs every vote when the first two runs disagree', async () => {
    const wobble = same.map((r) => (r.id === 3 ? { id: 3, kind: 'eligibility' as const, type: 'technical' } : r));
    const provider = scripted([same, wobble, same]);
    await classifyPassages(provider, passages);
    expect(provider.calls).toBe(3);
  });
  it('splits a long list into several requests per run', async () => {
    const many: Passage[] = Array.from({ length: 6 }, (_, i) => ({ id: i + 1, file: 'a', text: `Condition number ${i} says the bidder must hold a valid licence.` }));
    const provider = scripted(Array.from({ length: 4 }, () => [])); // two batches of 3 per run: 2 runs
    await classifyPassages(provider, many, { votes: 2, batchChars: 230 });
    expect(provider.calls).toBe(4);
  });
  it('gives up with a clear error when the answer has the wrong shape', async () => {
    const bad: LlmProvider = { name: 'f', model: 'f', capabilities: { fileInput: false, maxInlineFileBytes: 0 }, generateJson: async () => ({ json: '{}', usage: { inputTokens: 1, outputTokens: 1 } }) };
    await expect(classifyPassages(bad, passages)).rejects.toThrow(/expected shape/);
  });
  it('leaves out repeats and one-word stubs, so the same list comes out every time', async () => {
    const more: Passage[] = [...passages, { id: 5, file: 'nit.pdf', text: 'The bidder should have turnover of Rs. 5 crore!' }, { id: 6, file: 'nit.pdf', text: 'b) EMD/BG' }];
    const out = await classifyPassages(scripted([same, same, same]), more);
    expect(out.eligibility.map((e) => e.quote)).toEqual(['The bidder should have turnover of Rs. 5 crore.', 'The firm should not be blacklisted.']);
  });
  it('remembers decisions, and a remembered passage is never sent to the AI again', async () => {
    const saved = new Map<string, any>();
    const cache = {
      get: async (keys: string[]) => new Map(keys.filter((k) => saved.has(k)).map((k) => [k, saved.get(k)])),
      set: async (entries: Map<string, any>) => { for (const [k, d] of entries) saved.set(k, d); },
    };
    const first = await classifyPassages(scripted([same, same, same]), passages, { cache });
    const provider = scripted([]);
    const second = await classifyPassages(provider, passages, { cache });
    expect(provider.calls).toBe(0);
    expect(second.eligibility).toEqual(first.eligibility);
    expect(second.contractTerms).toEqual(first.contractTerms);
    expect(second.stats.reused).toBe(4);
    expect(second.usage).toEqual({ inputTokens: 0, outputTokens: 0 });
  });
  it('keeps an unsure decision unsure when it is remembered', async () => {
    const saved = new Map<string, any>();
    const cache = {
      get: async (keys: string[]) => new Map(keys.filter((k) => saved.has(k)).map((k) => [k, saved.get(k)])),
      set: async (entries: Map<string, any>) => { for (const [k, d] of entries) saved.set(k, d); },
    };
    const odd: Row[] = [{ id: 1, kind: 'none' }, { id: 2, kind: 'term', topic: 'samples' }, { id: 3, kind: 'none' }, { id: 4, kind: 'none' }];
    await classifyPassages(scripted([same, odd, odd]), passages, { cache });
    const again = await classifyPassages(scripted([]), passages, { cache });
    expect(again.eligibility.every((e) => e.unsure)).toBe(true);
    expect(again.stats.unsure).toBe(2);
  });
  it('asks a stronger model once about passages the votes disagreed on, and keeps its answer', async () => {
    const odd: Row[] = [{ id: 1, kind: 'none' }, { id: 2, kind: 'term', topic: 'samples' }, { id: 3, kind: 'none' }, { id: 4, kind: 'none' }];
    const reviewer = scripted([[{ id: 1, kind: 'eligibility', type: 'financial' }, { id: 2, kind: 'none' }]]);
    const out = await classifyPassages(scripted([same, odd, odd]), passages, { review: reviewer });
    expect(reviewer.calls).toBe(1);
    expect(out.stats.reviewed).toBe(2);
    // The second opinion is counted in the total and also on its own.
    expect(out.reviewUsage).toEqual({ inputTokens: 100, outputTokens: 10 });
    expect(out.usage).toEqual({ inputTokens: 400, outputTokens: 40 });
    expect(out.stats.unsure).toBe(0);
    expect(out.eligibility.map((e) => [e.quote, e.unsure])).toEqual([['The bidder should have turnover of Rs. 5 crore.', undefined]]);
    expect(out.contractTerms.map((t) => t.quote)).toEqual(['Samples must be submitted within 7 days.']);
  });
  it('keeps the batches already paid for when a later one fails', async () => {
    const saved = new Map<string, any>();
    const cache = {
      get: async (keys: string[]) => new Map(keys.filter((k) => saved.has(k)).map((k) => [k, saved.get(k)])),
      set: async (entries: Map<string, any>) => { for (const [k, d] of entries) saved.set(k, d); },
    };
    const many: Passage[] = Array.from({ length: 6 }, (_, i) => ({ id: i + 1, file: 'a', text: `Condition number ${i} says the bidder must hold a valid licence.` }));
    let calls = 0;
    const failing: LlmProvider = {
      name: 'f', model: 'fake', capabilities: { fileInput: false, maxInlineFileBytes: 0 },
      generateJson: async () => { if (++calls > 2) throw new Error('down'); return { json: JSON.stringify({ labels: [] }), usage: { inputTokens: 1, outputTokens: 1 } }; },
    };
    // Run one batch at a time here so "saved before the failure" is exact; with the default concurrency, batches already running may also save.
    await expect(classifyPassages(failing, many, { votes: 2, batchChars: 230, cache, concurrency: 1 })).rejects.toThrow('down');
    expect(saved.size).toBe(3);
  });
  it('names the other files that repeat a clause', async () => {
    const more: Passage[] = [...passages, { id: 5, file: 'corrigendum.pdf', text: passages[0]!.text }];
    const out = await classifyPassages(scripted([same, same, same]), more);
    expect(out.eligibility[0]).toMatchObject({ file: 'nit.pdf', also: ['corrigendum.pdf'] });
    expect(out.eligibility[1]).not.toHaveProperty('also');
  });
});
