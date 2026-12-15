// Reads ONE tender with the real new code (readTender) and the app's own key, saves nothing, and checks the answer.
// Usage: npx tsx experiments/read-one/run.ts "<part of title>" --cap 10 [--send] [--vertex] [--save-golden]   (without --send: no AI call)
// With --save-golden the result is kept as the agreed answer for that tender (golden/<id>.json). Later runs print every difference from it.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { config, connectDb, disconnectDb, Extraction, Tender, TenderDocument } from '@tender/core';
import { createProvider, findPassages, citedNames, claimChecks } from '@tender/llm';
import { readTender } from '../../apps/worker/src/extract';

const args = process.argv.slice(2);
const cap = Number(args[args.indexOf('--cap') + 1]) || 10;
const RUPEES = (i: number, o: number) => ((i * 0.75 + o * 3.75) / 1e6) * 95;
await connectDb(config.MONGO_URL);
const tender: any = await Tender.findOne({ title: new RegExp(args[0]!, 'i') }).lean();
if (!tender) throw new Error('no such tender');
const documents = await TenderDocument.find({ tenderId: tender._id, removedAt: null }).sort({ externalDocId: 1, innerPath: 1 }).lean();
const texts = citedNames(documents).filter(({ doc }) => doc.text && !doc.needsOcr);
const passages = findPassages(texts.map(({ doc, name }) => ({ name, text: doc.text! })));
const flaggedTokens = passages.reduce((s, p) => s + p.text.length, 0) / 4;
console.log(`${tender.title.slice(0, 70)}\n${documents.length} files, ${passages.length} passages (~${Math.round(flaggedTokens)} tokens per pass).`);
console.log(`Likely cost: about ₹${(RUPEES(flaggedTokens * 3, 3000) + 4).toFixed(1)}. Cap ₹${cap}.`);
if (!args.includes('--send')) { console.log('Dry run, no AI call.'); await disconnectDb(); process.exit(0); }

const real = args.includes('--vertex')
  ? createProvider({ provider: 'vertex', model: config.LLM_MODEL, credentialsFile: process.env.VERTEX_CREDENTIALS, location: 'global' })
  : createProvider({ provider: 'gemini', model: config.LLM_MODEL, apiKey: config.LLM_API_KEY, location: config.LLM_LOCATION });
let spent = 0; let calls = 0;
const provider = { ...real, generateJson: async (request: any) => {
  if (spent >= cap) throw new Error(`Stopped: spent ₹${spent.toFixed(2)}, cap ₹${cap}.`);
  const out = await real.generateJson(request); calls++;
  spent += RUPEES(out.usage.inputTokens, out.usage.outputTokens);
  console.log(`call ${calls}: in ${out.usage.inputTokens}, out ${out.usage.outputTokens}, spent ₹${spent.toFixed(2)}`);
  return out;
} } as typeof real;

const started = Date.now();
const read = await readTender(provider, tender, documents);
const checks = claimChecks({ ...read.result });
const tally: Record<string, number> = {};
for (const v of Object.values(checks)) tally[v] = (tally[v] ?? 0) + 1;
const r: any = read.result;
console.log(`\nDone in ${Math.round((Date.now() - started) / 1000)}s, ${calls} AI calls, cost ₹${RUPEES(read.usage.inputTokens, read.usage.outputTokens).toFixed(2)}`);
console.log('Checks:', JSON.stringify(tally), '| passages:', JSON.stringify(r.passages));
console.log(`Found: ${r.eligibility.length} conditions (${r.eligibility.filter((e: any) => e.unsure).length} unsure), ${r.contractTerms.length} terms, ${r.requiredDocuments.length} documents to submit`);
const old: any = await Extraction.findOne({ tenderId: tender._id }).sort({ createdAt: -1 }).lean();
const squash = (s: string) => s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}%]+/gu, '');
const mine = [...r.eligibility, ...r.contractTerms].map((x: any) => squash(x.quote));
const earlier = [...(old?.result?.eligibility ?? []), ...(old?.result?.contractTerms ?? [])].filter((x: any, i: number) => x.file !== 'website');
const missing = earlier.filter((x: any) => { const q = squash(x.quote ?? ''); return q && !mine.some((m: string) => m.includes(q) || q.includes(m) || m.includes(q.slice(0, 40))); });
console.log(`Earlier reading had ${earlier.length} conditions and terms; the new one covers ${earlier.length - missing.length} of them.`);
for (const x of missing) console.log('  not in new reading:', String(x.quote).slice(0, 160));
for (const k of ['estimatedValue', 'bidSecurity', 'bidClosingDate', 'periodOfCompletion']) console.log(`${k}: ${r[k] ? `${r[k].value}  [${checks[k]}]` : 'null'}`);
// The agreed answer: what was found, with the passages as plain text so a person can read the file.
const snapshot = {
  conditions: r.eligibility.map((x: any) => x.quote).sort(), terms: r.contractTerms.map((x: any) => x.quote).sort(),
  documents: r.requiredDocuments.map((x: any) => x.item).sort(),
  facts: Object.fromEntries(['estimatedValue', 'tenderDocumentFee', 'bidSecurity', 'performanceSecurity', 'periodOfCompletion', 'bidClosingDate', 'bidValidity'].map((k) => [k, r[k]?.value ?? null])),
};
const goldenFile = new URL(`./golden/${tender.externalId}.json`, import.meta.url).pathname;
if (args.includes('--save-golden')) { mkdirSync(new URL('./golden', import.meta.url).pathname, { recursive: true }); writeFileSync(goldenFile, JSON.stringify(snapshot, null, 1)); console.log('Saved as the agreed answer:', goldenFile); }
else if (existsSync(goldenFile)) {
  const agreed = JSON.parse(readFileSync(goldenFile, 'utf8'));
  let differences = 0;
  for (const key of ['conditions', 'terms', 'documents'] as const) {
    for (const x of agreed[key]) if (!snapshot[key].includes(x)) { differences++; console.log(`MISSING from ${key}:`, x.slice(0, 140)); }
    for (const x of snapshot[key]) if (!agreed[key].includes(x)) { differences++; console.log(`NEW in ${key}:`, x.slice(0, 140)); }
  }
  for (const k of Object.keys(agreed.facts)) if (agreed.facts[k] !== (snapshot.facts as any)[k]) { differences++; console.log(`FACT ${k}: agreed ${agreed.facts[k]}, now ${(snapshot.facts as any)[k]}`); }
  console.log(differences ? `${differences} differences from the agreed answer.` : 'Identical to the agreed answer.');
}
writeFileSync('/tmp/opencode/read-one.json', JSON.stringify(read, null, 1));
await disconnectDb();
