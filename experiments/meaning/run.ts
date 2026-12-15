// One keyword in, every tender ranked by how close its headline is in meaning. All local models.
import { readFileSync, writeFileSync } from 'node:fs';
import { AutoModelForSequenceClassification, AutoTokenizer, env, pipeline } from '@huggingface/transformers';

env.cacheDir = './cache';
const tenders: any[] = JSON.parse(readFileSync('../laya/tenders.json', 'utf8'));
const expected = JSON.parse(readFileSync('expected.json', 'utf8'));
const queries: string[] = ['food', 'groceries', ...expected.unlabelled];
const text = (t: any) => `${t.title}. ${t.department}`.replace(/\s+/g, ' ').slice(0, 600);

function report(model: string, query: string, ranked: { id: string; score: number }[]) {
  const wanted: string[] = expected[query];
  if (!wanted) return console.log(model, `"${query}" top 5:`, ranked.slice(0, 5).map((r) => tenders.find((t) => t.id === r.id).title.replace(/\s+/g, ' ').slice(0, 70)));
  // A tender missing from the list counts as missed, never as rank 0.
  const ranks = wanted.map((id) => ranked.findIndex((r) => r.id === id) + 1 || Infinity).sort((a, b) => a - b);
  const within = (n: number) => ranks.filter((r) => r <= n).length;
  console.log(model, `"${query}" of ${wanted.length}: in top 25=${within(25)} top 50=${within(50)} top 100=${within(100)} top 200=${within(200)} | ranks ${ranks.join(',')}`);
}

const MODELS = [
  { name: 'Xenova/bge-small-en-v1.5', q: 'Represent this sentence for searching relevant passages: ', p: '', pooling: 'cls' },
  { name: 'Xenova/bge-base-en-v1.5', q: 'Represent this sentence for searching relevant passages: ', p: '', pooling: 'cls' },
  { name: 'Xenova/multilingual-e5-small', q: 'query: ', p: 'passage: ', pooling: 'mean' },
] as const;

const results: Record<string, any> = {};
const firstStage: Record<string, Set<string>> = {};
for (const m of MODELS) {
  const embed: any = await pipeline('feature-extraction', m.name, { dtype: 'fp32' });
  const encode = async (list: string[]) => (await embed(list, { pooling: m.pooling, normalize: true })).tolist() as number[][];
  let started = Date.now();
  const vectors: number[][] = [];
  for (let i = 0; i < tenders.length; i += 16) vectors.push(...(await encode(tenders.slice(i, i + 16).map((t) => m.p + text(t)))));
  console.log(m.name, 'prepared', vectors.length, 'tenders in', ((Date.now() - started) / 1000).toFixed(0), 's');
  for (const query of queries) {
    started = Date.now();
    const [v] = await encode([m.q + query]);
    const ranked = vectors.map((d, i) => ({ id: tenders[i].id, score: d.reduce((s, x, j) => s + x * v![j]!, 0) })).sort((a, b) => b.score - a.score);
    results[`${m.name}|${query}`] = { ms: Date.now() - started, ranked };
    report(m.name, query, ranked);
    ranked.slice(0, 200).forEach((r) => (firstStage[query] ??= new Set()).add(r.id));
  }
  writeFileSync('results.json', JSON.stringify(results));
}

// Second step: a slower model reads keyword and headline together, only for the shortlist.
const name = 'Xenova/bge-reranker-base';
const tokenizer = await AutoTokenizer.from_pretrained(name);
const model: any = await AutoModelForSequenceClassification.from_pretrained(name, { dtype: 'fp32' });
for (const query of queries) {
  const started = Date.now();
  const shortlist = [...firstStage[query]!].map((id) => tenders.find((t) => t.id === id));
  const ranked: { id: string; score: number }[] = [];
  for (let i = 0; i < shortlist.length; i += 8) {
    const batch = shortlist.slice(i, i + 8);
    const inputs = tokenizer(batch.map(() => query), { text_pair: batch.map(text), padding: true, truncation: true });
    const { logits } = await model(inputs);
    logits.sigmoid().tolist().forEach((s: number[], j: number) => ranked.push({ id: batch[j].id, score: s[0]! }));
  }
  ranked.sort((a, b) => b.score - a.score);
  results[`rerank|${query}`] = { ms: Date.now() - started, ranked };
  console.log('rerank shortlist', shortlist.length, 'took', ((Date.now() - started) / 1000).toFixed(0), 's');
  report('rerank', query, ranked);
  writeFileSync('results.json', JSON.stringify(results));
}
console.log('MEANING_DONE');
