// Keyword matching over whole words, so "road" never matches "broadband".

export interface KeywordRule {
  name: string;
  include: string[];
  exclude: string[];
}

export interface SearchField {
  field: string;
  text: string;
}

export interface Match {
  keywordSet: string;
  keyword: string;
  field: string;
  snippet: string;
}

interface Token {
  plain: string;
  original: string;
  start: number;
  end: number;
}

// Accents are dropped from English letters only. In Indian scripts the marks are the vowels, so they stay.
const strip = (s: string) => s.normalize('NFKD').replace(/(\p{Script=Latin})\p{M}+/gu, '$1').normalize('NFC');

/** Makes singular and plural forms compare equal ("pumps"/"pump", "batteries"/"battery"). */
function stem(word: string): string {
  if (word.length < 4 || !word.endsWith('s') || word.endsWith('ss')) return word;
  if (word.endsWith('ies')) return word.slice(0, -3) + 'y';
  if (/(ches|shes|xes|sses)$/.test(word)) return word.slice(0, -2);
  return word.slice(0, -1);
}

function tokenise(text: string): Token[] {
  return [...text.matchAll(/[\p{L}\p{M}\p{N}]+/gu)].map((m) => ({
    plain: stem(strip(m[0]).toLowerCase()),
    original: strip(m[0]),
    start: m.index,
    end: m.index + m[0].length,
  }));
}

/** Short capitalised words such as "IT" or "AI" must match in capitals, not the word "it". */
const isAcronym = (word: string) => word.length <= 3 && /^[A-Z]+$/.test(word);

function find(haystack: Token[], needle: Token[]): [Token, Token] | null {
  if (!needle.length) return null;
  for (let i = 0; i + needle.length <= haystack.length; i++) {
    const hit = needle.every((word, j) => {
      const other = haystack[i + j]!;
      return isAcronym(word.original) ? other.original === word.original : other.plain === word.plain;
    });
    if (hit) return [haystack[i]!, haystack[i + needle.length - 1]!];
  }
  return null;
}

function snippetAround(text: string, from: number, to: number): string {
  const start = Math.max(0, from - 60);
  const end = Math.min(text.length, to + 60);
  return `${start ? '…' : ''}${text.slice(start, end).replace(/\s+/g, ' ').trim()}${end < text.length ? '…' : ''}`;
}

/** Each field's words, worked out once however many keywords and exclude words are looked for in it. */
const tokenCache = new WeakMap<SearchField, ReturnType<typeof tokenise>>();
function tokensOf(field: SearchField) {
  let tokens = tokenCache.get(field);
  if (!tokens) tokenCache.set(field, tokens = tokenise(field.text ?? ''));
  return tokens;
}

/** True when one of the set's exclude words appears anywhere. */
export function isExcluded(fields: SearchField[], rule: KeywordRule): boolean {
  return rule.exclude.some((term) => {
    const needle = tokenise(term);
    return fields.some((f) => find(tokensOf(f), needle));
  });
}

/** One match per keyword. An exclude word found anywhere removes that whole keyword set. */
export function matchTender(fields: SearchField[], rules: KeywordRule[]): Match[] {
  const prepared = fields.map((f) => ({ ...f, tokens: tokensOf(f) }));
  const matches: Match[] = [];
  for (const rule of rules) {
    if (isExcluded(fields, rule)) continue;
    for (const keyword of rule.include) {
      const needle = tokenise(keyword);
      for (const f of prepared) {
        const hit = find(f.tokens, needle);
        if (hit) {
          matches.push({ keywordSet: rule.name, keyword, field: f.field, snippet: snippetAround(f.text, hit[0].start, hit[1].end) });
          break;
        }
      }
    }
  }
  return matches;
}
