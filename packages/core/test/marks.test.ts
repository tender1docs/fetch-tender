import { describe, expect, it } from 'vitest';
import { matchTender } from '../src/matcher';

const hits = (keyword: string, text: string) => matchTender([{ field: 'title', text }], [{ name: 'k', include: [keyword], exclude: [] }]).length;

describe('keyword matching and vowel marks', () => {
  it('keeps vowel marks in Indian languages, so different words stay different', () => {
    expect(hits('काम', 'कम दर')).toBe(0);
    expect(hits('काम', 'सड़क का काम')).toBe(1);
    expect(hits('పాలు', 'పలు వస్తువులు')).toBe(0);
  });
  it('still ignores accents on English letters', () => {
    expect(hits('cafe', 'Café supplies')).toBe(1);
  });
});
