import { extractionSchema, jsonSchema, SYSTEM_PROMPT, type Extraction } from './schema';
import { packText, type SourceText } from './select';
import { addUsage, BadAnswer, type LlmPart, type LlmProvider, type LlmUsage } from './types';
import { verifyQuotes } from './verify';

export interface TenderInput {
  /** Facts from the website, as text. Cited as the file "website". */
  website: string;
  documents: SourceText[];
  scans: { name: string; data: Buffer }[];
}

const FACTS = ['estimatedValue', 'tenderDocumentFee', 'transactionFee', 'bidSecurity', 'performanceSecurity', 'periodOfCompletion',
  'bidStartDate', 'preBidMeetingDate', 'bidClosingDate', 'bidOpeningDate', 'bidValidity', 'jointVenture', 'contact'] as const;
const LATER = /corrigend|amendment|addend/i;

/** Joins the answers for each part of a large tender. A later correction wins; any disagreement is reported. */
function merge(results: Extraction[]): Extraction {
  const out: Extraction = { ...results[0]! };
  for (const key of FACTS) {
    const found = results.flatMap((r) => (r[key] ? [r[key]!] : []));
    out[key] = found.find((f) => LATER.test(f.file)) ?? found[0] ?? null;
    const other = found.find((f) => f.value.replace(/\s+/g, '') !== out[key]!.value.replace(/\s+/g, ''));
    if (other) out.conflicts = [...out.conflicts, `${key}: ${out[key]!.value} (${out[key]!.file}) but ${other.value} (${other.file})`];
  }
  const seen = new Set<string>();
  out.requiredDocuments = results.flatMap((r) => r.requiredDocuments).filter((d) => {
    const id = d.item.toLowerCase().replace(/\W+/g, '');
    return seen.has(id) ? false : !!seen.add(id);
  });
  out.eligibility = results.flatMap((r) => r.eligibility);
  out.contractTerms = results.flatMap((r) => r.contractTerms);
  out.conflicts = [...new Set([...out.conflicts, ...results.slice(1).flatMap((r) => r.conflicts)])];
  return out;
}

/** `textBudget` is the most document text in one request. A larger tender takes several requests. */
export async function extractTender(provider: LlmProvider, input: TenderInput, textBudget: number) {
  const { groups, omitted } = packText(input.documents, textBudget);
  const website = { name: 'website', text: input.website };

  const sentScans: string[] = [];
  const scanParts: LlmPart[] = [];
  let fileBytes = 0;
  for (const scan of input.scans) {
    if (!provider.capabilities.fileInput || fileBytes + scan.data.length > provider.capabilities.maxInlineFileBytes) {
      omitted.push(scan.name);
      continue;
    }
    fileBytes += scan.data.length;
    sentScans.push(scan.name);
    scanParts.push({ type: 'file', mimeType: 'application/pdf', data: scan.data, name: scan.name });
  }

  const usage: LlmUsage = { inputTokens: 0, outputTokens: 0 };
  const ask = async (parts: LlmPart[]): Promise<Extraction> => {
    let problem = '';
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await provider.generateJson({ system: SYSTEM_PROMPT, parts, jsonSchema: jsonSchema(), thinking: 'low', temperature: 0, seed: 7 });
      addUsage(usage, response.usage);
      let parsed: unknown;
      try {
        parsed = JSON.parse(response.json);
      } catch {
        problem = 'answer was not JSON';
        continue;
      }
      const checked = extractionSchema.safeParse(parsed);
      if (checked.success) return checked.data;
      problem = checked.error.issues.slice(0, 3).map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    }
    throw new BadAnswer(`AI answer did not have the expected shape: ${problem}`, usage);
  };

  // Groups are asked a few at a time; results stay in group order for the merge below.
  const results: Extraction[] = new Array(groups.length);
  let next = 0;
  let failure: unknown;
  const worker = async () => {
    while (!failure && next < groups.length) {
      const index = next++;
      const parts: LlmPart[] = [website, ...groups[index]!].map((s) => ({ type: 'text', text: `=== FILE: ${s.name} ===\n${s.text}` }));
      try { results[index] = await ask(index === 0 ? [...parts, ...scanParts] : parts); }
      catch (error) { failure ??= error; }
    }
  };
  await Promise.all(Array.from({ length: Math.min(3, groups.length || 1) }, worker));
  if (failure) throw failure;
  const result = results.length === 1 ? results[0]! : merge(results);
  const checks = verifyQuotes(result, [website, ...input.documents], sentScans);
  return { result, checks, coverage: { shortened: [] as string[], omitted, scans: sentScans }, usage };
}
