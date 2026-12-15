import { describe, expect, it } from 'vitest';
import { citedNames, locateQuote, locateQuotes } from '../src/locate';

const pdf = '[page 1]\nNotice inviting tender\nWork: supply of rice\n\n[page 2]\nEligibility\nAverage annual turnover of\nRs. 50 lakhs in the last 3 years.\nSimilar works: 2 orders';

describe('where a quote is', () => {
  it('gives the page and the line on that page, even when the quote runs over two lines', () => {
    expect(locateQuote(pdf, 'Average annual turnover of Rs. 50 Lakhs')).toEqual({ page: 2, line: 2 });
    expect(locateQuote(pdf, 'supply of rice')).toEqual({ page: 1, line: 2 });
  });
  it('uses sheets for spreadsheets and plain lines for files without pages', () => {
    expect(locateQuote('[sheet BOQ]\nItem,Qty\nRice,100', 'Rice,100')).toEqual({ sheet: 'BOQ', line: 2 });
    expect(locateQuote('one\ntwo\nthree', 'three')).toEqual({ line: 3 });
  });
  it('finds nothing for a quote that is not there', () => {
    expect(locateQuote(pdf, 'solar panels')).toBeNull();
  });
  it('files each location under the same key as the quote check, and names repeated files apart', () => {
    const named = citedNames([{ externalDocId: '1', fileName: 'nit.pdf' }, { externalDocId: '2', fileName: 'nit.pdf' }]).map((n) => n.name);
    expect(named).toEqual(['nit.pdf', 'nit.pdf (2)']);
    const out = locateQuotes({ eligibility: [{ type: 'financial', requirement: 'x', file: 'nit.pdf (2)', quote: 'Similar works: 2 orders' }] } as any, new Map([['nit.pdf (2)', pdf]]));
    expect(out).toEqual({ 'eligibility.0': { page: 2, line: 4 } });
  });
});
