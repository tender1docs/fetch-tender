// Finds where a quote sits in a file's text: the page (or sheet) and the line on that page.
import type { Extraction } from './schema';

export interface QuoteLocation {
  /** PDF page number, from the "[page N]" markers written when the text was taken out. */
  page?: number;
  /** Spreadsheet tab, from the "[sheet name]" markers. */
  sheet?: string;
  /** Line on that page or sheet; for files without pages, the line in the whole file. */
  line: number;
}

const KEEP = /[\p{L}\p{M}\p{N}%]/u;
const MARKER = /^\[(page (\d+)|sheet (.+))\]$/;

/** The text squashed the same way the quote check does it, with the original position of each kept character. */
function squashWithMap(text: string) {
  let squashed = '';
  const at: number[] = [];
  for (let i = 0; i < text.length; i++) {
    const piece = text[i]!.normalize('NFKC').toLowerCase();
    for (const ch of piece) {
      const decimal = ch === '.' && /\d/.test(text[i - 1] ?? '') && /\d/.test(text[i + 1] ?? '');
      if (decimal || KEEP.test(ch)) { squashed += ch; at.push(i); }
    }
  }
  return { squashed, at };
}
const squash = (s: string) => squashWithMap(s).squashed;

/**
 * Where the quote starts in the text, or -1. A match that cuts a number in two does not count: "5 crore" is not
 * found inside "15 crore" or "1.5 crore", and "50,000" is not found inside "1,50,000".
 */
export function findQuote(text: string, quote: string): number {
  const needle = squash(quote);
  if (needle.length < 3) return -1;
  const { squashed, at } = squashWithMap(text);
  for (let found = squashed.indexOf(needle); found >= 0; found = squashed.indexOf(needle, found + 1)) {
    const start = at[found]!;
    const end = at[found + needle.length - 1]!;
    if (/\d/.test(needle[0]!) && /\d[.,]?$/.test(text.slice(Math.max(0, start - 2), start))) continue;
    if (/\d/.test(needle.at(-1)!) && /^[.,]?\d/.test(text.slice(end + 1, end + 3))) continue;
    return start;
  }
  return -1;
}

export function locateQuote(text: string, quote: string): QuoteLocation | null {
  const start = findQuote(text, quote);
  if (start < 0) return null;
  const lines = text.slice(0, start + 1).split('\n');
  // Walk back to the nearest page or sheet marker; lines are counted from just after it.
  for (let i = lines.length - 2; i >= 0; i--) {
    const marker = MARKER.exec(lines[i]!.trim());
    if (!marker) continue;
    const line = lines.length - 1 - i;
    return marker[2] ? { page: Number(marker[2]), line } : { sheet: marker[3]!, line };
  }
  return { line: lines.length };
}

/** Locations for every cited quote, under the same keys as the quote checks. Files not given are skipped. */
export function locateQuotes(result: Pick<Extraction, 'eligibility'> & Partial<Extraction>, texts: Map<string, string>) {
  const out: Record<string, QuoteLocation> = {};
  const add = (key: string, file?: string, quote?: string) => {
    const text = file ? texts.get(file) : undefined;
    const where = text && quote ? locateQuote(text, quote) : null;
    if (where) out[key] = where;
  };
  for (const [key, value] of Object.entries(result)) {
    if (value && !Array.isArray(value) && typeof value === 'object' && 'quote' in value) add(key, (value as any).file, (value as any).quote);
  }
  (result.eligibility ?? []).forEach((e, i) => add(`eligibility.${i}`, e.file, e.quote));
  (result.contractTerms ?? []).forEach((c, i) => add(`contractTerms.${i}`, c.file, c.quote));
  ((result as any).requiredDocuments ?? []).forEach((d: any, i: number) => { if (d && typeof d === 'object') add(`requiredDocuments.${i}`, d.file, d.quote); });
  return out;
}

/** The names files are cited by: the file name, with a number added when two files share one. */
export function citedNames<T extends { fileName?: string | null; externalDocId: string }>(documents: T[]) {
  const used = new Map<string, number>();
  return documents.map((doc) => {
    const base = doc.fileName || doc.externalDocId;
    const count = (used.get(base) ?? 0) + 1;
    used.set(base, count);
    return { doc, name: count > 1 ? `${base} (${count})` : base };
  });
}
