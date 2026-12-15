import { describe, expect, it } from 'vitest';
import { matchTender, type KeywordRule } from '../src/matcher';

const run = (text: string, include: string[], exclude: string[] = []) =>
  matchTender([{ field: 'title', text }], [{ name: 's', include, exclude } as KeywordRule]).map((m) => m.keyword);

describe('matchTender', () => {
  it('matches whole words only, ignoring case, accents and punctuation', () => {
    expect(run('Laying of BROADBAND cable', ['road'])).toEqual([]);
    expect(run('Repair of C.C. Road, ward 4', ['road'])).toEqual(['road']);
    expect(run('Café renovation', ['cafe'])).toEqual(['cafe']);
  });
  it('handles plurals and phrases', () => {
    expect(run('Supply of pumps and batteries', ['pump', 'battery'])).toEqual(['pump', 'battery']);
    expect(run('Solar  Street-Lights at depot', ['solar street light'])).toEqual(['solar street light']);
    expect(run('Solar panels near the street light', ['solar street light'])).toEqual([]);
  });
  it('treats short acronyms as case-sensitive', () => {
    expect(run('Repair it and paint it', ['IT'])).toEqual([]);
    expect(run('Supply of IT hardware', ['IT'])).toEqual(['IT']);
  });
  it('lets an exclude word in any field cancel the keyword set', () => {
    const fields = [{ field: 'title', text: 'Software for billing' }, { field: 'category', text: 'WORKS' }];
    expect(matchTender(fields, [{ name: 's', include: ['software'], exclude: ['works'] }])).toEqual([]);
  });
  it('reports where it matched', () => {
    const [m] = matchTender(
      [{ field: 'title', text: 'Road' }, { field: 'department', text: 'AP Technology Services' }],
      [{ name: 'tech', include: ['technology'], exclude: [] }],
    );
    expect(m).toMatchObject({ keywordSet: 'tech', field: 'department', snippet: 'AP Technology Services' });
  });
});
