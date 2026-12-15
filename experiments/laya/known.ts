// Scores every collected tender headline with Laya. Usage: tsx run.ts [limit]
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { Laya } from '@receptron/laya';

const COMPANY = 'a company that supplies sugar, spices, pulses, jaggery, grains and edible oil to government buyers';
// Three ways of asking, fixed before seeing any result. All three are reported.
const QUESTIONS = {
  yesno: { type: 'noul', instructions: `Is this tender relevant to ${COMPANY}?` },
  two: {
    type: 'choice', instructions: 'What is this tender buying?',
    criteria: ['food items such as sugar, spices, pulses, jaggery, grains or edible oil', 'something else'],
  },
  topics: {
    type: 'choice', instructions: 'What is this tender mainly about?',
    criteria: ['supply of food, groceries or cooking ingredients', 'construction or civil works',
      'electrical or mechanical equipment and spare parts', 'computers, software or electronics',
      'medical or laboratory supplies', 'hiring services, staff, vehicles or maintenance', 'something else'],
  },
} as const;
const food = {
  yesno: (a: any) => a.noul,
  two: (a: any) => a.probabilities[QUESTIONS.two.criteria[0]],
  topics: (a: any) => a.probabilities[QUESTIONS.topics.criteria[0]],
};

const wanted: string[] = JSON.parse(readFileSync('labels.json', 'utf8')).relevant;
const tenders = JSON.parse(readFileSync('tenders.json', 'utf8')).filter((t: any) => wanted.includes(t.id));
const limit = Number(process.argv[2]) || tenders.length;
const started = Date.now();
const laya = await Laya.load({ sessionOptions: { intraOpNumThreads: 8 } } as any);
const loadSeconds = (Date.now() - started) / 1000;
console.log('model loaded in', loadSeconds.toFixed(1), 's');
writeFileSync('scores-known.jsonl', '');
const begin = Date.now();
let peak = 0;
for (const [i, t] of tenders.slice(0, limit).entries()) {
  const result: any = await laya.systemOne({ title: t.title, department: t.department, category: t.category }, QUESTIONS as any);
  if (i === 0) console.log(JSON.stringify(result).slice(0, 700));
  const scores = Object.fromEntries(Object.keys(QUESTIONS).map((q) => [q, (food as any)[q](result.answers[q])]));
  appendFileSync('scores-known.jsonl', JSON.stringify({ id: t.id, ...scores, tokens: result.usage?.input_tokens }) + '\n');
  peak = Math.max(peak, process.memoryUsage().rss);
  if ((i + 1) % 100 === 0 || i + 1 === limit) console.log(`${i + 1}/${limit} avg ${((Date.now() - begin) / (i + 1)).toFixed(0)} ms per tender, peak memory ${(peak / 1e9).toFixed(1)} GB`);
}
writeFileSync('timing-known.json', JSON.stringify({ tenders: limit, loadSeconds, totalSeconds: (Date.now() - begin) / 1000, peakGB: peak / 1e9 }));
console.log('LAYA_DONE');
