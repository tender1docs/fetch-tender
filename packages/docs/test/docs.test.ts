import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as XLSX from 'xlsx';
import { extractText, extractTextInBackground, storedFilePath, unpack } from '../src/index';

const dir = mkdtempSync(join(tmpdir(), 'docs-test-'));
const make = (ext: string) => readFileSync(join(dir, `sample.${ext}`));

const hasTools = (() => {
  try {
    execFileSync('soffice', ['--version'], { stdio: 'ignore' });
    execFileSync('zip', ['-v'], { stdio: 'ignore' });
    return true;
  } catch { return false; }
})();

beforeAll(() => {
  if (!hasTools) return; // no LibreOffice on this machine (e.g. CI): the suite below is skipped instead of failing
  // Real sample files in each format, produced by LibreOffice and zip.
  writeFileSync(join(dir, 'sample.txt'), 'Eligibility: minimum turnover of Rs 5 crore in any one of the last three years.\n');
  for (const to of ['doc', 'docx', 'pdf']) {
    execFileSync('soffice', ['--headless', '--convert-to', to, '--outdir', dir, join(dir, 'sample.txt')], { stdio: 'ignore' });
  }
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([['Item', 'EMD'], ['Pump', 5000]]), 'BOQ');
  for (const type of ['xls', 'xlsx'] as const) {
    writeFileSync(join(dir, `sample.${type}`), XLSX.write(book, { type: 'buffer', bookType: type === 'xls' ? 'biff8' : 'xlsx' }));
  }
  execFileSync('zip', ['-q', 'inner.zip', 'sample.doc', 'sample.pdf'], { cwd: dir });
  execFileSync('zip', ['-q', 'outer.zip', 'inner.zip', 'sample.docx', 'sample.xlsx'], { cwd: dir });
}, 180_000);
afterAll(() => rmSync(dir, { recursive: true, force: true }));

(hasTools ? describe : describe.skip)('reading documents', () => {
  it.each(['pdf', 'xlsx', 'docx'])('reads %s in a background thread exactly as on the main thread', async (ext) => {
    expect(await extractTextInBackground(`a.${ext}`, make(ext))).toEqual(await extractText(`a.${ext}`, make(ext)));
  });
  it('gives up on a file that takes too long, and keeps working afterwards', async () => {
    // Long enough that reading it can never finish within the 1 ms allowed.
    writeFileSync(join(dir, 'long.txt'), Array.from({ length: 4000 }, (_, i) => `Line ${i} of a long tender document.`).join('\n'));
    execFileSync('soffice', ['--headless', '--convert-to', 'pdf', '--outdir', dir, join(dir, 'long.txt')], { stdio: 'ignore' });
    expect(await extractTextInBackground('a.pdf', readFileSync(join(dir, 'long.pdf')), 1)).toMatchObject({ text: null, method: 'failed', error: expect.stringContaining('longer than') });
    expect((await extractTextInBackground('a.pdf', make('pdf'))).text).toContain('turnover');
  }, 60_000);

  it.each(['doc', 'docx', 'pdf'])('reads %s', async (ext) => {
    const result = await extractText(`a.${ext}`, make(ext));
    expect(result.text).toContain('minimum turnover');
    expect(result.error).toBeUndefined();
  }, 60_000);
  it.each(['xls', 'xlsx'])('reads %s', async (ext) => {
    expect((await extractText(`a.${ext}`, make(ext))).text).toContain('Pump,5000');
  });
  it('reports a broken file instead of throwing', async () => {
    expect(await extractText('a.pdf', Buffer.from('not a pdf'))).toMatchObject({ text: null, method: 'failed' });
  });
  it('opens zips inside zips without treating Office files as zips', async () => {
    const { files, problems } = await unpack('outer.zip', readFileSync(join(dir, 'outer.zip')));
    expect(problems).toEqual([]);
    expect(files.map((f) => f.innerPath).sort()).toEqual(['inner.zip/sample.doc', 'inner.zip/sample.pdf', 'sample.docx', 'sample.xlsx']);
  });
  it('stops at the size and count limits', async () => {
    const zip = readFileSync(join(dir, 'outer.zip'));
    expect((await unpack('o.zip', zip, { maxFiles: 600, maxTotalBytes: 100, maxDepth: 4 })).problems.join()).toMatch(/too large/);
    expect((await unpack('o.zip', zip, { maxFiles: 1, maxTotalBytes: 1e9, maxDepth: 4 })).problems.join()).toMatch(/too many/);
  });
  it('refuses paths outside the storage folder', () => {
    expect(() => storedFilePath('/srv/storage', '../etc/passwd')).toThrow();
  });
});
