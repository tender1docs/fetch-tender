import { describe, expect, it } from 'vitest';
import type { LlmProvider } from '@tender/llm';
import { keepSheetItem, readTender } from '../src/extract';

const main = {
  summary: 'Supply of rice.',
  eligibility: [
    { type: 'other', requirement: 'Made up text about a licence', file: 'nit.pdf', quote: 'made up quote' },
    { type: 'other', requirement: 'Scanned file rule', file: 'scan.pdf', quote: 'x' },
  ],
  estimatedValue: null, tenderDocumentFee: null, transactionFee: null, bidSecurity: null, performanceSecurity: null,
  periodOfCompletion: null, bidStartDate: null, preBidMeetingDate: null, bidClosingDate: null, bidOpeningDate: null,
  bidValidity: null, jointVenture: null, contact: null, requiredDocuments: [], contractTerms: [], conflicts: [],
};
const text = `[page 1]
1. The bidder should have an annual turnover of not less than Rs. 5 crore in each of the last 3 years.

The portal is open from 9 am.

2. Samples must be submitted within 7 days of the notice.`;
const documents = [
  { externalDocId: 'd1', fileName: 'nit.pdf', text, needsOcr: false, storagePath: null },
  { externalDocId: 'd2', fileName: 'scan.pdf', text: null, needsOcr: false, storagePath: null },
];

/** Answers the labelling request and the main reading differently, like the real AI. */
function fake(labels: { id: number; kind: string; type: string; topic: string }[]): LlmProvider & { calls: string[] } {
  const provider: any = {
    name: 'fake', model: 'fake', calls: [], capabilities: { fileInput: true, maxInlineFileBytes: 1_000_000 },
    generateJson: async (request: { system: string }) => {
      const labelling = request.system.includes('label passages');
      provider.calls.push(labelling ? 'labels' : 'main');
      return { json: JSON.stringify(labelling ? { labels } : main), usage: { inputTokens: 100, outputTokens: 10 } };
    },
  };
  return provider;
}

describe('readTender', () => {
  const labels = [
    { id: 1, kind: 'eligibility', type: 'financial', topic: 'n/a' },
    { id: 3, kind: 'term', type: 'n/a', topic: 'samples' },
  ];
  it('builds the conditions and terms from the documents own passages, not from what the main reading wrote', async () => {
    const provider = fake(labels);
    const { result, usage, usageParts } = await readTender(provider, { title: 'Rice', department: 'Food' }, documents);
    expect(provider.calls).toEqual(['main', 'labels', 'labels', 'labels']);
    expect(result.eligibility.map((e: any) => e.quote)).toEqual(['1. The bidder should have an annual turnover of not less than Rs. 5 crore in each of the last 3 years.']);
    expect(result.contractTerms.map((c: any) => [c.topic, c.quote])).toEqual([['samples', '2. Samples must be submitted within 7 days of the notice.']]);
    expect(result.checks['eligibility.0']).toBe('verified');
    expect(result.checks['contractTerms.0']).toBe('verified');
    expect(result.passages).toEqual({ passages: 3, confirmed: 2, unsure: 0, dropped: 1, reused: 0, reviewed: 0, scansRead: 0 });
    expect(usage).toEqual({ inputTokens: 400, outputTokens: 40 });
    expect(usageParts).toEqual({
      facts: { inputTokens: 100, outputTokens: 10 }, labels: { inputTokens: 300, outputTokens: 30 },
      review: { inputTokens: 0, outputTokens: 0 }, scans: { inputTokens: 0, outputTokens: 0 },
    });
  });
  it('drops an item the main reading made up for a text file, so only passages from the documents remain', async () => {
    const { result } = await readTender(fake(labels), { title: 'Rice', department: 'Food' }, documents);
    expect(JSON.stringify(result.eligibility)).not.toContain('made up');
  });
  it('gives the same reading every time for the same answers', async () => {
    const a = await readTender(fake(labels), { title: 'Rice', department: 'Food' }, documents);
    const b = await readTender(fake(labels), { title: 'Rice', department: 'Food' }, documents);
    expect(b.result).toEqual(a.result);
  });
  it('reuses a saved decision, so the same wording is read the same way and no AI call is needed', async () => {
    const saved = new Map<string, any>();
    const cache = {
      get: async (keys: string[]) => new Map(keys.filter((k) => saved.has(k)).map((k) => [k, saved.get(k)])),
      set: async (entries: Map<string, any>) => { for (const [k, d] of entries) saved.set(k, d); },
    };
    const first = await readTender(fake(labels), { title: 'Rice', department: 'Food' }, documents, cache);
    const provider = fake([{ id: 1, kind: 'term', type: 'n/a', topic: 'other' }]); // would give other answers if asked
    const second = await readTender(provider, { title: 'Rice', department: 'Food' }, documents, cache);
    expect(provider.calls).toEqual(['main']);
    expect(second.result.eligibility).toEqual(first.result.eligibility);
    expect(second.result.contractTerms).toEqual(first.result.contractTerms);
    expect(second.result.passages.reused).toBe(3);
  });
  it('shows an estimated value of zero as not stated, and drops rows from the websites own document table', async () => {
    const odd = { ...main, estimatedValue: { value: '₹ 0', file: 'website', quote: 'Estimated Contract Value: ₹ 0' }, requiredDocuments: [
      { item: 'As per tender document | 1 | COMMON | Mandatory', file: 'website', quote: 'x' }, { item: 'PAN card copy', file: 'nit.pdf', quote: 'x' }] };
    const provider: any = fake(labels);
    const base = provider.generateJson;
    provider.generateJson = async (r: any) => (r.system.includes('label passages') ? base(r) : { json: JSON.stringify(odd), usage: { inputTokens: 1, outputTokens: 1 } });
    const { result } = await readTender(provider, { title: 'Rice', department: 'Food' }, documents);
    expect(result.estimatedValue).toBeNull();
    expect(result.requiredDocuments.map((d: any) => d.item)).toEqual(['PAN card copy']);
  });
  it('keeps a genuine condition written in an Excel sheet but drops shredded price-schedule rows from it', async () => {
    const sheetText = `[sheet BoQ1]
The bidder shall have minimum 3 years of experience in supply of foodgrains to government agencies.

item3,Full Conversion,INR,0.00,,,Excess(+),Nos,Per Mtr`;
    const docs = [{ externalDocId: 'd9', fileName: 'BOQ_1.xlsx', text: sheetText, textMethod: 'sheet', needsOcr: false, storagePath: null }];
    const sheetLabels = [
      { id: 1, kind: 'eligibility', type: 'experience', topic: 'n/a' },
      { id: 2, kind: 'eligibility', type: 'financial', topic: 'n/a' },
    ];
    const { result } = await readTender(fake(sheetLabels), { title: 'Rice', department: 'Food' }, docs);
    expect(result.eligibility.map((e: any) => e.requirement)).toEqual([
      'The bidder shall have minimum 3 years of experience in supply of foodgrains to government agencies.',
    ]);
  });
});

describe('sheet items', () => {
  it('keeps a genuine condition from a sheet, drops price-schedule boilerplate and shredded rows', () => {
    expect(keepSheetItem('The bidder shall have minimum 3 years of experience in supply of foodgrains to government agencies.')).toBe(true);
    expect(keepSheetItem('Name of the Bidder : "PRICE SCHEDULE (DOMESTIC TENDERS - RATES ARE TO GIVEN IN RUPEES (INR) ONLY) (This BOQ template must not be modified, else the bidder is liable to be rejected for this tender."')).toBe(false);
    expect(keepSheetItem('item3,Full Conversion,INR,0.00,,,Excess(+),Nos,Per Mtr')).toBe(false);
  });
});

describe('what could not be read', () => {
  it('is listed: unreadable files, photos and pages without text', async () => {
    const full = `[page 1]\n${text.split('\n').slice(1).join(' ')}\n\n[page 2]\n \n\n[page 3]\nSamples must be submitted within 7 days.`;
    const docs = [
      { externalDocId: 'd1', fileName: 'nit.pdf', text: full, textMethod: 'pdf', needsOcr: false, storagePath: null },
      { externalDocId: 'd2', fileName: 'annex.rar', text: null, needsOcr: false, storagePath: null },
      { externalDocId: 'd3', fileName: 'photo.jpg', text: null, needsOcr: true, storagePath: null },
    ];
    const { result } = await readTender(fake([]), { title: 'Rice', department: 'Food' }, docs);
    expect(result.coverage.omitted).toEqual(['nit.pdf (no readable text on page 2)', 'annex.rar (could not be read)', 'photo.jpg (could not be read)']);
  });
});
