// Can a model on this machine sort tender headlines as well as Gemini? Same prompt as the app (findRelated).
// Usage (from repo root): npx tsx experiments/local-llm/sort.ts [--model qwen2.5:3b] [--all]
// Default: the same 100 tenders Gemini was given in ../relevance (16 of 17 found there; 17 of 17 with full headlines).
// --batch n: headlines per request (the app sends 100).
// --all: every one of the 2,771 headlines, 100 per request, as the app sends them.
import { readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { findRelated, ollamaProvider } from '../../packages/llm/src/index';

const { values } = parseArgs({ options: { model: { type: 'string', default: 'qwen2.5:3b' }, all: { type: 'boolean' }, batch: { type: 'string', default: '100' } } });
const BATCH = Number(values.batch);
const here = new URL('.', import.meta.url).pathname;
const read = (f: string) => JSON.parse(readFileSync(here + f, 'utf8'));
const all: { id: string; title: string; department: string }[] = read('../laya/tenders.json');
const expected = new Set<string>(read('../meaning/expected.json').food);
const gemini = read('../relevance/result.json');
const byId = new Map(all.map((t) => [t.id, t]));
const sample = values.all ? all : (gemini.sample as string[]).map((id) => byId.get(id)!);
// What Gemini flagged on the 100, to compare like with like.
const geminiPicked = new Set<number>(JSON.parse(gemini.response.candidates[0].content.parts.filter((p: any) => !p.thought).map((p: any) => p.text ?? '').join('')).related);
const geminiFlagged = new Set(sample.filter((_, i) => geminiPicked.has(i + 1)).map((t) => t.id));

const provider = ollamaProvider({ provider: 'ollama', model: values.model! });
const flagged = new Set<string>();
const started = Date.now();
let failed = 0;
for (let at = 0; at < sample.length; at += BATCH) {
  const batch = sample.slice(at, at + BATCH);
  try {
    const { related } = await findRelated(provider, ['food'], batch);
    for (const i of related) flagged.add(batch[i]!.id);
  } catch (error) {
    failed++;
    console.error(`batch at ${at} failed: ${(error as Error).message}`);
  }
  process.stdout.write(`\r${Math.min(at + BATCH, sample.length)}/${sample.length}`);
}
const seconds = (Date.now() - started) / 1000;
const known = sample.filter((t) => expected.has(t.id));
const found = known.filter((t) => flagged.has(t.id));
const extra = [...flagged].filter((id) => !expected.has(id));
const result = {
  model: values.model, perRequest: BATCH, tenders: sample.length, knownFood: known.length, found: found.length, flagged: flagged.size,
  notOnKnownList: extra.length, failedBatches: failed, seconds: Math.round(seconds),
  ...(values.all ? {} : { agreesWithGemini: sample.filter((t) => flagged.has(t.id) === geminiFlagged.has(t.id)).length }),
  missed: known.filter((t) => !flagged.has(t.id)).map((t) => `${t.id} ${t.title.slice(0, 90)}`),
  extra: extra.map((id) => `${id} ${byId.get(id)!.title.slice(0, 90)}`),
};
console.log('\n' + JSON.stringify(result, null, 1));
writeFileSync(here + `sort-${values.all ? 'all' : 'sample'}-${values.model!.replace(/[:/]/g, '_')}-${BATCH}.json`, JSON.stringify(result, null, 1));
