// Can a model on this machine read eligibility as well as Gemini? Compared with the saved Gemini readings.
// Usage (from repo root): MONGO_URL=<a copy of the database> npx tsx experiments/local-llm/extract.ts [--model qwen2.5:3b] [--limit 22] [--budget 60000]
// Only reads the database. Same prompt and checks as the app (extractTender); scanned PDFs cannot be sent.
import { writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { config, connectDb, disconnectDb, Extraction, Tender, TenderDocument } from '../../packages/core/src/index';
import { citedNames, extractTender, ollamaProvider } from '../../packages/llm/src/index';
import { websiteText } from '../../apps/worker/src/extract';

const { values } = parseArgs({ options: { model: { type: 'string', default: 'qwen2.5:3b' }, limit: { type: 'string', default: '22' }, budget: { type: 'string', default: '60000' } } });
const here = new URL('.', import.meta.url).pathname;
const words = (s: string) => new Set(s.toLowerCase().normalize('NFKC').split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 2));
function similar(a: string, b: string) {
  const x = words(a), y = words(b);
  const shared = [...x].filter((w) => y.has(w)).length;
  return shared / Math.max(1, Math.min(x.size, y.size));
}
/** Two requirements are the same when their quoted words mostly overlap. */
const same = (a: any, b: any) => similar(`${a.requirement} ${a.quote}`, `${b.requirement} ${b.quote}`) >= 0.6;
const numbers = (v?: string | null) => (v ?? '').replace(/,/g, '').match(/\d+(\.\d+)?/g)?.map(Number).filter((n) => n >= 100) ?? [];
/** Same amount, or both found nothing. */
const sameAmount = (a: any, b: any) => (!a && !b) || (!!a && !!b && numbers(a.value).some((n) => numbers(b.value).includes(n)));

if (!process.env.MONGO_URL?.includes('127.0.0.1') && !process.env.MONGO_URL?.includes('localhost')) throw new Error('point MONGO_URL at a local copy of the database');
await connectDb(config.MONGO_URL);
const provider = ollamaProvider({ provider: 'ollama', model: values.model! });
const latest = await Extraction.aggregate([{ $sort: { createdAt: -1 } }, { $group: { _id: '$tenderId', doc: { $first: '$$ROOT' } } }, { $limit: Number(values.limit) }]);
const rows: any[] = [];
for (const { doc: saved } of latest) {
  const tender = await Tender.findById(saved.tenderId).lean();
  if (!tender) continue;
  const documents = await TenderDocument.find({ tenderId: tender._id, removedAt: null }).sort({ externalDocId: 1, innerPath: 1 }).lean();
  const texts = citedNames(documents).filter(({ doc }) => doc.text && !doc.needsOcr).map(({ doc, name }) => ({ name, text: doc.text! }));
  const scans = documents.filter((d) => d.needsOcr).map((d) => ({ name: d.fileName ?? '', data: Buffer.alloc(0) }));
  const gemini = saved.result;
  const started = Date.now();
  const row: any = { tender: `${tender.siteKey}:${tender.externalId}`, title: (tender.title ?? '').slice(0, 70), geminiItems: gemini.eligibility.length };
  try {
    const local = await extractTender(provider, { website: websiteText(tender), documents: texts, scans }, Number(values.budget));
    const mine = local.result.eligibility;
    const checks = Object.entries(local.checks).filter(([k]) => k.startsWith('eligibility.')).map(([, v]) => v);
    Object.assign(row, {
      seconds: Math.round((Date.now() - started) / 1000),
      localItems: mine.length,
      geminiFound: gemini.eligibility.filter((g: any) => mine.some((m) => same(g, m))).length,
      localAlsoInGemini: mine.filter((m) => gemini.eligibility.some((g: any) => same(g, m))).length,
      quotesFound: checks.filter((c) => c === 'verified').length,
      emdSame: sameAmount(gemini.bidSecurity, local.result.bidSecurity),
      valueSame: sameAmount(gemini.estimatedValue, local.result.estimatedValue),
      notRead: local.coverage.omitted.length,
      tokensIn: local.usage.inputTokens,
    });
  } catch (error) {
    Object.assign(row, { seconds: Math.round((Date.now() - started) / 1000), error: (error as Error).message.slice(0, 160) });
  }
  rows.push(row);
  console.log(JSON.stringify(row));
}
await disconnectDb();

const ok = rows.filter((r) => !r.error);
const sum = (k: string) => ok.reduce((n, r) => n + (r[k] ?? 0), 0);
const summary = {
  model: values.model, textBudget: Number(values.budget), tenders: rows.length, failed: rows.length - ok.length,
  eligibilityRecall: `${sum('geminiFound')} of ${sum('geminiItems')} Gemini requirements also found`,
  eligibilityPrecision: `${sum('localAlsoInGemini')} of ${sum('localItems')} local requirements also in Gemini`,
  quotesFoundInFile: `${sum('quotesFound')} of ${sum('localItems')}`,
  emdSame: `${ok.filter((r) => r.emdSame).length} of ${ok.length}`,
  valueSame: `${ok.filter((r) => r.valueSame).length} of ${ok.length}`,
  averageSeconds: Math.round(sum('seconds') / Math.max(1, ok.length)),
};
console.log(JSON.stringify(summary, null, 1));
writeFileSync(here + `extract-${values.model!.replace(/[:/]/g, '_')}.json`, JSON.stringify({ summary, rows }, null, 1));
