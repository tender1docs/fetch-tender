import { describe, expect, it } from 'vitest';
import { extractText, extractTextInBackground } from '../src';

describe('reading files in the background', () => {
  it('gives the same text as reading on the main thread', async () => {
    const data = Buffer.from('a,b\n1,2\n');
    expect(await extractTextInBackground('t.csv', data)).toEqual(await extractText('t.csv', data));
  });
  it('reads several files at once', async () => {
    const results = await Promise.all(['one', 'two', 'three'].map((w) => extractTextInBackground(`${w}.txt`, Buffer.from(w))));
    expect(results.map((r) => r.text)).toEqual(['one', 'two', 'three']);
  });
});
