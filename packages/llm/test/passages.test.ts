import { describe, expect, it } from 'vitest';
import { findPassages, splitPassages } from '../src/passages';

const text = `[page 3]
ELIGIBILITY CRITERIA
1. The bidder should have an annual turnover of not less than Rs. 5 crore in each of the last 3 years.
2. The bidder must hold a valid GST registration and FSSAI licence.
a) Copy of PAN card

[page 4]
The portal is open from 9 am. Use Chrome to upload files.

Samples must be submitted within 7 days of the notice, failing which the bid will be rejected.`;

describe('passages', () => {
  it('gives the same passages every time', () => {
    expect(findPassages([{ name: 'a.pdf', text }])).toEqual(findPassages([{ name: 'a.pdf', text }]));
  });
  it('keeps each numbered item, each list item and each page apart', () => {
    const pieces = splitPassages(text);
    expect(pieces).toContain('1. The bidder should have an annual turnover of not less than Rs. 5 crore in each of the last 3 years.');
    expect(pieces.some((p) => p.startsWith('a) Copy of PAN card'))).toBe(true);
    expect(pieces.some((p) => /page \d/.test(p))).toBe(false);
  });
  it('keeps a short item or heading as its own passage, never joined across a page or blank line', () => {
    const pieces = splitPassages('ELIGIBILITY CRITERIA\n1. The bidder must hold a licence from the state.\n\n[page 2]\na) Copy of PAN card\n\n[page 3]\nNext page text.');
    expect(pieces).toEqual(['ELIGIBILITY CRITERIA', '1. The bidder must hold a licence from the state.', 'a) Copy of PAN card', 'Next page text.']);
  });
  it('hands out every passage of every file, numbered in order, whatever words it uses', () => {
    const odd = 'Bids from outsiders will go unread.';
    const passages = findPassages([{ name: 'a.pdf', text }, { name: 'b.pdf', text: odd }]);
    expect(passages.map((p) => p.id)).toEqual(passages.map((_, i) => i + 1));
    expect(passages).toHaveLength(splitPassages(text).length + 1);
    expect(passages.at(-1)).toMatchObject({ file: 'b.pdf', text: odd });
  });
  it('only ever hands out the documents own words', () => {
    const squash = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '');
    for (const p of findPassages([{ name: 'a.pdf', text }])) expect(squash(text)).toContain(squash(p.text));
  });
  it('splits a very long paragraph at sentence ends', () => {
    const long = Array.from({ length: 40 }, (_, i) => `Clause ${i} says the bidder must submit a certificate.`).join(' ');
    const pieces = splitPassages(long);
    expect(pieces.length).toBeGreaterThan(1);
    expect(pieces.every((p) => p.length <= 760)).toBe(true);
  });
  it('does not cut a long paragraph at "Rs." or at a list number', () => {
    const long = Array.from({ length: 30 }, () => 'The bidder must show turnover of Rs. 5 crore in year 1. Each year is checked by the auditor.').join(' ');
    const pieces = splitPassages(long);
    expect(pieces.length).toBeGreaterThan(1);
    expect(pieces.some((p) => /(Rs\.|year 1\.)$/.test(p))).toBe(false);
    expect(pieces.every((p) => /^The bidder|^Each year/.test(p))).toBe(true);
  });
});
