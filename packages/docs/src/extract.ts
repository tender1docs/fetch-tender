import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import mammoth from 'mammoth';
import * as XLSX from 'xlsx';

const run = promisify(execFile);
/** The most text kept from one file. A file this long has had its end cut off. */
export const MAX_TEXT = 2_000_000;
const SOFFICE = process.env.SOFFICE_PATH || 'soffice';

export interface ExtractedText {
  text: string | null;
  method: string;
  /** True for scans and photos, whose words need OCR or an AI that reads files. */
  needsOcr: boolean;
  error?: string;
}

export const extensionOf = (name: string) => /\.([a-z0-9]{1,8})$/i.exec(name)?.[1]!.toLowerCase() ?? '';

export async function extractText(name: string, data: Buffer): Promise<ExtractedText> {
  const ext = extensionOf(name);
  try {
    if (ext === 'pdf') return await fromPdf(data);
    if (['xls', 'xlsx', 'xlsm', 'ods'].includes(ext)) return done(fromSheet(data), 'sheet');
    if (ext === 'docx') {
      try {
        return done((await mammoth.extractRawText({ buffer: data })).value, 'docx');
      } catch {
        return done(await viaLibreOffice(ext, data), 'libreoffice');
      }
    }
    if (['doc', 'rtf', 'odt'].includes(ext)) return done(await viaLibreOffice(ext, data), 'libreoffice');
    if (['txt', 'csv'].includes(ext)) return done(data.toString('utf8'), 'plain');
    if (['jpg', 'jpeg', 'png', 'tif', 'tiff'].includes(ext)) return { text: null, method: 'image', needsOcr: true };
    return { text: null, method: 'unsupported', needsOcr: false };
  } catch (error) {
    return { text: null, method: 'failed', needsOcr: false, error: (error as Error).message.slice(0, 300) };
  }
}

const done = (text: string, method: string): ExtractedText => ({
  text: text.replace(/\0/g, '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim().slice(0, MAX_TEXT),
  method,
  needsOcr: false,
});

async function fromPdf(data: Buffer): Promise<ExtractedText> {
  const { getDocument, VerbosityLevel } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const task = getDocument({ data: new Uint8Array(data), verbosity: VerbosityLevel.ERRORS, isEvalSupported: false } as any);
  try {
    const pdf = await task.promise;
    const pages: string[] = [];
    let letters = 0;
    for (let n = 1; n <= pdf.numPages && letters < MAX_TEXT; n++) {
      const content = await (await pdf.getPage(n)).getTextContent();
      const text = content.items.map((i: any) => ('str' in i ? i.str + (i.hasEOL ? '\n' : '') : '')).join('');
      letters += text.replace(/\s/g, '').length;
      pages.push(`[page ${n}]\n${text}`);
    }
    // Almost no text per page means the pages are pictures.
    const needsOcr = letters / Math.max(1, pages.length) < 60;
    return { ...done(pages.join('\n\n'), 'pdf'), needsOcr };
  } finally {
    await task.destroy();
  }
}

function fromSheet(data: Buffer): string {
  const book = XLSX.read(data, { type: 'buffer' });
  let out = '';
  for (const name of book.SheetNames) {
    const csv = XLSX.utils.sheet_to_csv(book.Sheets[name]!, { blankrows: false }).replace(/,+$/gm, '');
    out += `[sheet ${name}]\n${csv}\n\n`;
    if (out.length > MAX_TEXT) break;
  }
  return out;
}

/** Converts old Word formats. LibreOffice runs without any window; it is not a web browser. */
async function viaLibreOffice(ext: string, data: Buffer): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'tender-doc-'));
  try {
    const input = join(dir, `input.${ext}`);
    await writeFile(input, data);
    await run(SOFFICE, [
      `-env:UserInstallation=${pathToFileURL(join(dir, 'profile'))}`,
      '--headless', '--norestore', '--convert-to', 'txt:Text (encoded):UTF8', '--outdir', dir, input,
    ], { timeout: 120_000, cwd: dir });
    return await readFile(join(dir, 'input.txt'), 'utf8');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
