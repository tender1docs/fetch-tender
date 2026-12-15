// Shows where an AI answer came from: the file, the page and line, and whether the quote was found.
export const KINDS: [string, string][] = [['financial', 'Financial'], ['experience', 'Experience'], ['technical', 'Technical'], ['legal', 'Legal'], ['other', 'Other']];
const CHECKS: Record<string, string> = {
  verified: 'Quote found in the file',
  'not-found': 'Quote not found in the file, so check this one yourself',
  unchecked: 'Check this against the original file',
  'beyond-quote': 'Check this against the document',
};

export interface Where { page?: number; sheet?: string; line: number }

/** "page 12, line 8", "sheet BOQ, line 3" or "line 40". */
export const placeIn = (where?: Where) => where
  ? `${where.page ? `page ${where.page}, ` : where.sheet ? `sheet ${where.sheet}, ` : ''}line ${where.line}`
  : '';

export function Source({ file, quote, check, where }: { file: string; quote: string; check?: string; where?: Where }) {
  const name = file === 'website' ? 'Tender website' : file;
  return (
    <details className={`source ${check}`}>
      <summary>{check === 'verified' || check === 'unchecked' ? 'Source' : 'Check source'}{where && <span className="where"> · {placeIn(where)}</span>}</summary>
      <blockquote>{quote}</blockquote>
      <p>{name}{where ? `, ${placeIn(where)}` : ''}. {CHECKS[check ?? ''] ?? ''}</p>
    </details>
  );
}

/** One requirement or term. The document's own words come first; the AI's wording is only shown when it adds nothing to the quote. */
export function Claim({ text, file, quote, check, where, unsure, also }: { text: string; file: string; quote: string; check?: string; where?: Where; unsure?: boolean; also?: string[] }) {
  const same = text.replace(/\s+/g, ' ').trim() === quote.replace(/\s+/g, ' ').trim();
  const name = file === 'website' ? 'Tender website' : file;
  if (check === 'not-found') {
    return (
      <div className="claim not-found">
        <p className="problem">Not found in the file. Check the document yourself.</p>
        <details className="source not-found"><summary>Details</summary><p>{text}</p><blockquote>{quote}</blockquote><p>{name}</p></details>
      </div>
    );
  }
  return (
    <div className={`claim ${check}`}>
      {unsure && <p className="problem">Please check this one.</p>}
      <blockquote className="verbatim">{quote}</blockquote>
      <p className="where-line">{name}{where ? `, ${placeIn(where)}` : ''}{also?.length ? ` · Also in: ${also.join(', ')}` : ''}</p>
      {!same && <p className="gloss">{text}</p>}
    </div>
  );
}

/** A single fact the AI read (an amount, a date). Shown plainly only when its quote was found. */
export function AiValue({ fact, check, where }: { fact: { value: string; file: string; quote: string }; check?: string; where?: Where }) {
  const ok = check === 'verified' || check === 'unchecked';
  return (
    <>
      {ok ? fact.value : <span className="unverified">{fact.value}</span>}
      {!ok && <small className="problem">Not verified against the document</small>}
      <Source file={fact.file} quote={fact.quote} check={check} where={where} />
    </>
  );
}
