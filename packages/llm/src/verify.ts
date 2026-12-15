import { findQuote } from './locate';
import type { Extraction } from './schema';
import type { SourceText } from './select';

/**
 * Text reduced to what must match: letters, digits, %, and a decimal point between two digits, so "1.5" is never
 * taken for "15". Vowel signs of Indian scripts are kept too.
 */
export const squash = (s: string) => s.normalize('NFKC').toLowerCase().replace(/(?<!\d)\.|\.(?!\d)/g, '').replace(/[^\p{L}\p{M}\p{N}%.]+/gu, '');

/**
 * Checks that each quote really is in the file it cites.
 * "unchecked" means the file was sent as a scan, so there is no text to compare with.
 */
export function verifyQuotes(result: Extraction, sources: SourceText[], scans: string[]) {
  const byName = new Map(sources.map((s) => [s.name, s.text]));
  const check = (file: string, quote: string): 'verified' | 'not-found' | 'unchecked' => {
    if (scans.includes(file)) return 'unchecked';
    const text = byName.get(file);
    return text !== undefined && findQuote(text, quote) >= 0 ? 'verified' : 'not-found';
  };
  const checks: Record<string, string> = {};
  for (const [key, value] of Object.entries(result)) {
    if (value && !Array.isArray(value) && typeof value === 'object') checks[key] = check(value.file, value.quote);
  }
  result.eligibility.forEach((e, i) => { checks[`eligibility.${i}`] = check(e.file, e.quote); });
  (result.contractTerms ?? []).forEach((c, i) => { checks[`contractTerms.${i}`] = check(c.file, c.quote); });
  (result.requiredDocuments ?? []).forEach((d: any, i: number) => { if (d && typeof d === 'object') checks[`requiredDocuments.${i}`] = check(d.file, d.quote); });
  return checks;
}

const WORD_NUMBERS: Record<string, string> = {
  one: '1', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9', ten: '10',
  eleven: '11', twelve: '12', fifteen: '15', twenty: '20',
};
/** "01.00" and "1" are the same number, and "1,50,000" is 150000. */
const canonical = (n: string) => {
  let s = n.replace(/,/g, '');
  if (s.includes('.')) s = s.replace(/0+$/, '').replace(/\.$/, '');
  return s.replace(/^0+(?=\d)/, '');
};
// Digits stuck to letters (an email name, a code like A4) are not amounts.
const NUMBER = /(?<![\p{L}\d])\d+(?:,\d+)*(?:\.\d+)?/gu;
const EMAIL = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g;
export const numbersIn = (text: string) => (text.match(NUMBER) ?? []).map(canonical);

/** What a quote states: its numbers, number words ("three"), and the short form of years ("2024" also gives "24"). */
function stated(quote: string) {
  const have = new Set(numbersIn(quote));
  for (const n of [...have]) if (/^(19|20)\d\d$/.test(n)) have.add(n.slice(2));
  for (const [word, digit] of Object.entries(WORD_NUMBERS)) if (new RegExp(`\\b${word}\\b`, 'i').test(quote)) have.add(digit);
  return have;
}

/** Numbers and email addresses in the AI's wording that its own quote does not contain. */
export function missingFromQuote(claim: string, quote: string): string[] {
  // Scans often read the digit 1 as a letter l ("l0 days", "Rs.l000").
  const have = stated(quote.replace(/(?<![\p{L}])l(?=\d)|(?<=\d)l(?![\p{L}])/gu, '1'));
  const lower = quote.toLowerCase();
  return [
    ...numbersIn(claim).filter((n) => !have.has(n)),
    ...(claim.match(EMAIL) ?? []).filter((email) => !lower.includes(email.toLowerCase())),
  ];
}

/**
 * The quote checks, plus one more: a found quote is downgraded to "beyond-quote" when the AI's wording
 * holds a number or email that the quote does not. Works on any saved reading, so old ones are covered too.
 */
export function claimChecks(result: any): Record<string, string> {
  const checks: Record<string, string> = { ...(result?.checks ?? {}) };
  const test = (key: string, claim: unknown, quote: unknown) => {
    if (checks[key] !== 'verified' || typeof claim !== 'string' || typeof quote !== 'string') return;
    if (missingFromQuote(claim, quote).length) checks[key] = 'beyond-quote';
  };
  (result?.eligibility ?? []).forEach((e: any, i: number) => test(`eligibility.${i}`, e?.requirement, e?.quote));
  (result?.contractTerms ?? []).forEach((c: any, i: number) => test(`contractTerms.${i}`, c?.term, c?.quote));
  (result?.requiredDocuments ?? []).forEach((d: any, i: number) => test(`requiredDocuments.${i}`, d?.item, d?.quote));
  for (const [key, fact] of Object.entries(result ?? {})) {
    if (fact && !Array.isArray(fact) && typeof fact === 'object' && 'quote' in fact) test(key, (fact as any).value, (fact as any).quote);
  }
  return checks;
}
