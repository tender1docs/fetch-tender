import { describe, expect, it } from 'vitest';
import { missingFromQuote } from '../src/verify';

describe('digits misread by a scan', () => {
  it('reads a letter l stuck to digits as 1', () => {
    expect(missingFromQuote('10 days', 'Within l0 days from the date')).toEqual([]);
    expect(missingFromQuote('Rs.1000', 'Rs.l000/- in favour')).toEqual([]);
  });
  it('still rejects a number the quote does not have', () => {
    expect(missingFromQuote('15 days', 'Within l0 days')).toEqual(['15']);
  });
});
