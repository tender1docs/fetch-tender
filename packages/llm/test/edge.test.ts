import { describe, expect, it } from 'vitest';
import { labelKey } from '../src/classify';
import { locateQuote } from '../src/locate';
import { transcribeScan } from '../src/ocr';
import { findPassages } from '../src/passages';
import type { LlmProvider } from '../src/types';
import { verifyQuotes } from '../src/verify';

const check = (quote: string, text: string) =>
  verifyQuotes({ eligibility: [{ file: 'a', quote }], contractTerms: [] } as any, [{ name: 'a', text }], [])['eligibility.0'];
const found = (text: string) => findPassages([{ name: 'a', text }]).length;

describe('edge cases', () => {
  it('never takes 15 crore for 1.5 crore, or 25% for 2.5%', () => {
    expect(check('turnover of Rs. 15 crore', 'turnover of Rs. 1.5 crore')).toBe('not-found');
    expect(check('turnover of Rs 1.5 Crore.', 'turnover of Rs. 1.5 crore')).toBe('verified');
    expect(labelKey('Penalty of 2.5% per week', 'm')).not.toBe(labelKey('Penalty of 25% per week', 'm'));
    expect(locateQuote('Penalty of 25% per day.\nPenalty of 2.5% per week.', 'Penalty of 2.5% per week')?.line).toBe(2);
  });
  it('hands text in Indian languages to the AI, and tells apart words that differ only in vowel signs', () => {
    expect(found('టెండరుదారుని వార్షిక టర్నోవర్ ఐదు కోట్ల రూపాయలు ఉండవలెను.')).toBe(1);
    expect(found('निविदाकार का वार्षिक कारोबार पांच करोड़ रुपये होना चाहिए।')).toBe(1);
    expect(check('काम', 'कम राशि')).toBe('not-found');
  });
  it('hands over plainly worded rules and words cut by a line break', () => {
    expect(found('Bids from firms older than five years only will be considered.')).toBe(1);
    expect(found('Annual turn-\nover of Rs. 5 crore.')).toBe(1);
  });
  it('does not use a transcription that skips a page', async () => {
    const text = 'The bidder must hold a valid trade licence and submit it with the bid. '.repeat(5);
    const provider: LlmProvider = {
      name: 'f', model: 'f', capabilities: { fileInput: true, maxInlineFileBytes: 1000 },
      generateJson: async () => ({ json: JSON.stringify({ pages: [{ page: 1, text }, { page: 3, text }] }), usage: { inputTokens: 1, outputTokens: 1 } }),
    };
    expect(await transcribeScan(provider, { name: 's', data: Buffer.from('x') }, [1, 2, 3])).toBeNull();
    expect(await transcribeScan(provider, { name: 's', data: Buffer.from('x') }, [1, 3])).not.toBeNull();
  });
});

describe('a quote that starts or ends in the middle of a number', () => {
  it('is not accepted', () => {
    expect(check('5 crore', 'turnover of 15 crore')).toBe('not-found');
    expect(check('5 crore', 'turnover of 1.5 crore')).toBe('not-found');
    expect(check('50,000', 'EMD of Rs. 1,50,000 only')).toBe('not-found');
    expect(check('turnover of 1', 'turnover of 15 crore')).toBe('not-found');
  });
  it('is accepted when the whole number is there, even after an earlier cut one', () => {
    expect(check('5 crore', 'fee 15 crore; turnover 5 crore')).toBe('verified');
    expect(check('50,000', 'EMD Rs.50,000/-')).toBe('verified');
    expect(locateQuote('15 crore\n5 crore', '5 crore')?.line).toBe(2);
  });
});
