// Re-reads the tenders that already have an AI reading, with the current instructions, and compares how many
// of the answers hold up against the documents. Saves nothing to the database.
// Usage (repo root):
//   npx tsx experiments/prompt-check/run.ts                                   (dry run: lists tenders and the likely cost, no AI call)
//   VERTEX_CREDENTIALS=<service account file> npx tsx experiments/prompt-check/run.ts --send [--cap 10]
//   npx tsx experiments/prompt-check/run.ts --send --env-key                 (uses LLM_API_KEY from .env)
import { writeFileSync } from 'node:fs';
import { config, connectDb, disconnectDb, Extraction, Tender, TenderDocument } from '@tender/core';
import { fileStore } from '@tender/docs';
import { citedNames, claimChecks, createProvider, extractTender, PROMPT_VERSION } from '@tender/llm';
import { websiteText } from '../../apps/worker/src/extract';

const args = process.argv.slice(2);
const send = args.includes('--send');
const capRupees = Number(args[args.indexOf('--cap') + 1]) || 10;
const RUPEES = (i: number, o: number) => ((i * 0.75 + o * 3.75) / 1e6) * 95;

await connectDb(config.MONGO_URL);
const latest = new Map<string, any>();
for (const e of await Extraction.find({}).sort({ createdAt: -1 }).lean()) if (!latest.has(String(e.tenderId))) latest.set(String(e.tenderId), e);
// A tender is only read if its likely cost still fits under the cap: the earlier reading's cost, plus 50% for the longer instructions.
const likely = (e: any) => (e.usage?.inputTokens ? RUPEES(e.usage.inputTokens, e.usage.outputTokens ?? 0) * 1.5 : 6);
const plan: [string, any][] = [...latest].sort((a, b) => likely(a[1]) - likely(b[1]));
let planned = 0; const willRun = new Set<string>();
for (const [id, e] of plan) if (planned + likely(e) <= capRupees) { planned += likely(e); willRun.add(id); }
console.log(`${latest.size} tenders have a reading. Instructions version ${PROMPT_VERSION}. Cap ₹${capRupees}: ${willRun.size} tenders fit (cheapest first), likely ₹${planned.toFixed(1)} in total.`);
if (!send) { console.log('Dry run: no AI call made. Add --send to run.'); await disconnectDb(); process.exit(0); }

const provider = args.includes('--env-key')
  ? createProvider({ provider: 'gemini', model: config.LLM_MODEL, apiKey: config.LLM_API_KEY, location: config.LLM_LOCATION })
  : createProvider({ provider: 'vertex', model: config.LLM_MODEL, credentialsFile: process.env.VERTEX_CREDENTIALS, location: 'global' });

const tally = (checks: Record<string, string>) => {
  const t = { claims: 0, verified: 0, beyond: 0, notFound: 0, scan: 0 };
  for (const v of Object.values(checks)) { t.claims++; if (v === 'verified') t.verified++; else if (v === 'beyond-quote') t.beyond++; else if (v === 'not-found') t.notFound++; else t.scan++; }
  return t;
};
const rows: any[] = []; const answers: Record<string, unknown> = {}; let spent = 0;
for (const [id, old] of plan) {
  if (!willRun.has(id)) continue;
  // Whatever the estimate said, never start a tender that could cross the cap.
  if (spent + likely(old) > capRupees) { console.log(`Stopped: spent ₹${spent.toFixed(1)}, cap ₹${capRupees}.`); break; }
  const tender: any = await Tender.findById(id).lean();
  if (!tender) continue;
  const documents = await TenderDocument.find({ tenderId: tender._id, removedAt: null }).sort({ externalDocId: 1, innerPath: 1 }).lean();
  const named = citedNames(documents);
  const scans = await Promise.all(named.filter(({ doc }) => doc.needsOcr && doc.storagePath && /\.pdf$/i.test(doc.fileName ?? ''))
    .map(async ({ doc, name }) => ({ name, data: await fileStore(config).read(doc.storagePath!) })));
  const texts = named.filter(({ doc }) => doc.text && !doc.needsOcr).map(({ doc, name }) => ({ name, text: doc.text! }));
  // The old website text is kept only on new readings, so a tender whose page was lost is read from its documents alone.
  const website = tender.details?.fields?.length ? websiteText(tender) : `Title: ${tender.title}\nDepartment: ${tender.department}`;
  try {
    const out = await extractTender(provider, { website, documents: texts, scans }, config.LLM_TEXT_BUDGET);
    const cost = RUPEES(out.usage.inputTokens, out.usage.outputTokens); spent += cost;
    const now = tally(claimChecks({ ...out.result, checks: out.checks }));
    const before = tally(claimChecks(old.result));
    rows.push({ tender: tender.title.slice(0, 60), rupees: +cost.toFixed(2), eligibilityBefore: old.result.eligibility?.length, eligibilityNow: out.result.eligibility.length, before, now });
    console.log(`${tender.title.slice(0, 50)} | ₹${cost.toFixed(2)} | eligibility ${old.result.eligibility?.length} -> ${out.result.eligibility.length} | claims before ${before.verified}/${before.claims} clean, now ${now.verified}/${now.claims} clean (beyond ${now.beyond}, not found ${now.notFound})`);
    answers[tender.title] = { result: out.result, checks: claimChecks({ ...out.result, checks: out.checks }) };
    writeFileSync(new URL('./answers.json', import.meta.url), JSON.stringify(answers, null, 1));
  } catch (error) { console.log(`${tender.title.slice(0, 50)} | FAILED: ${(error as Error).message.slice(0, 120)}`); }
}
const sum = (f: (r: any) => number) => rows.reduce((s, r) => s + f(r), 0);
console.log(`\nTENDERS ${rows.length} | spent ₹${spent.toFixed(1)}`);
console.log(`CLAIMS BEFORE: ${sum((r) => r.before.verified)}/${sum((r) => r.before.claims)} clean, ${sum((r) => r.before.beyond)} beyond, ${sum((r) => r.before.notFound)} not found`);
console.log(`CLAIMS NOW   : ${sum((r) => r.now.verified)}/${sum((r) => r.now.claims)} clean, ${sum((r) => r.now.beyond)} beyond, ${sum((r) => r.now.notFound)} not found`);
console.log(`ELIGIBILITY ITEMS: before ${sum((r) => r.eligibilityBefore)}, now ${sum((r) => r.eligibilityNow)}`);
writeFileSync(new URL('./result.json', import.meta.url), JSON.stringify({ promptVersion: PROMPT_VERSION, model: config.LLM_MODEL, rows }, null, 1));
await disconnectDb();
