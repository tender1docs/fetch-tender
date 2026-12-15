import { describe, expect, it, vi } from 'vitest';
import type { LlmProvider } from '@tender/llm';

vi.mock('@tender/docs', async (original) => ({ ...(await original<object>()), fileStore: () => ({ read: async () => Buffer.from('pdf') }) }));
const { readTender } = await import('../src/extract');

const empty = {
  summary: '', eligibility: [], estimatedValue: null, tenderDocumentFee: null, transactionFee: null, bidSecurity: null, performanceSecurity: null,
  periodOfCompletion: null, bidStartDate: null, preBidMeetingDate: null, bidClosingDate: null, bidOpeningDate: null, bidValidity: null,
  jointVenture: null, contact: null, requiredDocuments: [], contractTerms: [], conflicts: [],
};
const scanText = 'The bidder shall have an annual turnover of not less than Rs. 5 crore in each of the last 3 years. '.repeat(3);

function fake(ocr: object | string) {
  const seen: string[] = [];
  const provider: LlmProvider = {
    name: 'fake', model: 'fake', capabilities: { fileInput: true, maxInlineFileBytes: 1_000_000 },
    generateJson: async (request) => {
      const kind = request.system.includes('Transcribe') ? 'ocr' : request.system.includes('label passages') ? 'labels' : 'main';
      seen.push(kind);
      const json = kind === 'ocr' ? (typeof ocr === 'string' ? ocr : JSON.stringify(ocr))
        : kind === 'labels' ? JSON.stringify({ labels: [{ id: 1, kind: 'eligibility', type: 'financial', topic: 'n/a' }] }) : JSON.stringify(empty);
      return { json, usage: { inputTokens: 10, outputTokens: 1 } };
    },
  };
  return { provider, seen };
}
const documents = [{ _id: 'd1', externalDocId: 'd1', fileName: 'scan.pdf', text: null, needsOcr: true, storagePath: 'x/scan.pdf' }];

describe('reading a scanned tender', () => {
  it('turns the scan into text first, then reads it like any other file, and never calls it checked', async () => {
    const { provider, seen } = fake({ pages: [{ page: 1, text: scanText }] });
    const read = await readTender(provider, { title: 'Rice', department: 'Food' }, documents);
    expect(seen).toEqual(['ocr', 'main', 'labels', 'labels', 'labels']);
    expect(read.transcribed.map((t) => t.name)).toEqual(['scan.pdf']);
    expect(read.result.eligibility).toHaveLength(1);
    expect(read.result.eligibility[0].quote).toContain('annual turnover');
    expect(read.result.checks['eligibility.0']).toBe('unchecked');
    expect(read.result.passages.scansRead).toBe(1);
  });
  it('saves the transcription at once, so a later failure does not lose what was paid for', async () => {
    const { provider } = fake({ pages: [{ page: 1, text: scanText }] });
    const failing: LlmProvider = { ...provider, generateJson: async (r) => { if (!r.system.includes('Transcribe')) throw new Error('down'); return provider.generateJson(r); } };
    const kept: string[] = [];
    await expect(readTender(failing, { title: 'Rice', department: 'Food' }, documents, undefined, undefined, async (id) => { kept.push(String(id)); })).rejects.toThrow('down');
    expect(kept).toEqual(['d1']);
  });
  it('falls back to showing the file to the AI when the transcription fails', async () => {
    const { provider, seen } = fake('{"pages":[{"page":1,"te');
    const read = await readTender(provider, { title: 'Rice', department: 'Food' }, documents);
    expect(seen).toEqual(['ocr', 'main']);
    expect(read.transcribed).toEqual([]);
  });
});
