// Splits a large tender's documents into several requests, so no part of a file is cut away.
export interface SourceText {
  name: string;
  text: string;
}

const SIGNALS = [
  /eligib/gi, /qualif/gi, /turnover/gi, /similar works?/gi, /\bEMD\b/g, /earnest money/gi, /bid security/gi,
  /performance (security|guarantee)/gi, /period of completion/gi, /(tender|bid) (document )?(fee|cost)/gi,
  /pre.?bid/gi, /last date/gi, /notice inviting/gi, /joint venture/gi,
];
const NAME_HINTS = /nit|notice|rfp|rfq|eligib|qualif|corrigend|amendment|itb|volume.?1|vol.?1|bid.?doc|tender.?doc/i;
/** The most requests one tender may take. Anything beyond is reported as not read, never dropped silently. */
const MAX_GROUPS = 6;

const score = (text: string) => SIGNALS.reduce((n, pattern) => n + Math.min(8, text.match(pattern)?.length ?? 0), 0);

/** A piece of at most `size` characters, ending at a blank line or line end where possible. */
function pieces(text: string, size: number): string[] {
  const out: string[] = [];
  let at = 0;
  while (text.length - at > size) {
    const part = text.slice(at, at + size);
    const cut = Math.max(part.lastIndexOf('\n\n'), part.lastIndexOf('\n'));
    const end = at + (cut > size / 2 ? cut : size);
    out.push(text.slice(at, end));
    at = end;
  }
  out.push(text.slice(at));
  return out;
}

/** The documents in groups of at most `budget` characters each, the most telling files first. */
export function packText(sources: SourceText[], budget: number) {
  const ranked = sources
    .map((s) => ({ ...s, score: score(s.text) + (NAME_HINTS.test(s.name) ? 20 : 0) }))
    .sort((a, b) => b.score - a.score);
  const groups: SourceText[][] = [[]];
  const omitted: string[] = [];
  let left = budget;
  for (const source of ranked) {
    for (const text of pieces(source.text, budget)) {
      if (text.length > left && groups.at(-1)!.length) {
        if (groups.length >= MAX_GROUPS) { if (!omitted.includes(`${source.name} (part)`)) omitted.push(`${source.name} (part)`); continue; }
        groups.push([]);
        left = budget;
      }
      groups.at(-1)!.push({ name: source.name, text });
      left -= text.length;
    }
  }
  return { groups, omitted };
}
