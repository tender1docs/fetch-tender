// Full AI reading of one tender with the app's own extraction code: website details + every file.
// Usage (repo root): VERTEX_CREDENTIALS=<file> npx tsx experiments/single-tender/run.ts [--send]
// Run fetch.ts first. Nothing is written to the database.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { JWT } from 'google-auth-library';
import { config } from '@tender/core';
import { createProvider, extractTender } from '@tender/llm';

const MODEL = 'gemini-3.8-flash';
const PRICE_IN = 0.75, PRICE_OUT = 3.75, RUPEES = 95;
const rupees = (i: number, o: number) => ((i * PRICE_IN + o * PRICE_OUT) / 1e6) * RUPEES;
const here = new URL('.', import.meta.url).pathname;
const send = process.argv.includes('--send');
if (send && existsSync(here + 'result.json')) throw new Error('result.json exists, not paying twice');

const t = JSON.parse(readFileSync(here + 'files/tender.json', 'utf8'));
// Same website text as apps/worker/src/extract.ts builds.
const website = [`Title: ${t.title}`, `Department: ${t.department}`,
  ...(t.details.fields ?? []).map((f: any) => `${f.label}: ${f.value}`),
  ...(t.details.tables ?? []).map((x: any) => `${x.section}\n${[x.headers, ...x.rows].map((r: string[]) => r.join(' | ')).join('\n')}`),
  ...(t.details.notes ?? []).map((n: any) => `${n.section}: ${n.text}`)].join('\n');
const documents = t.documents.filter((d: any) => d.text && !d.needsOcr).map((d: any) => ({ name: d.fileName, text: d.text }));
const scans = t.documents.filter((d: any) => d.needsOcr && /\.pdf$/i.test(d.fileName)).map((d: any) => ({ name: d.fileName, data: readFileSync(here + 'files/' + d.saved) }));
console.log(`files ${t.documents.length}, sent as text ${documents.length}, as scans ${scans.length}`);

const realFetch = globalThis.fetch;
let paidCalls = 0, rawUsage: unknown, counted = 0;
globalThis.fetch = (async (url: any, init: any) => {
  if (!String(url).endsWith(':generateContent')) return realFetch(url, init);
  const body = JSON.parse(init.body);
  const count: any = await (await realFetch(String(url).replace(':generateContent', ':countTokens'), { ...init, body: JSON.stringify({ systemInstruction: body.systemInstruction, contents: body.contents, generationConfig: body.generationConfig }) })).json();
  if (!count.totalTokens) throw new Error('token count failed: ' + JSON.stringify(count).slice(0, 300));
  counted = count.totalTokens;
  const cap = body.generationConfig.maxOutputTokens;
  console.log(`counted input tokens ${counted}; app output cap ${cap}; worst case for one call ₹${rupees(counted, cap).toFixed(2)}`);
  if (!send) process.exit(0);
  if (++paidCalls > 1) throw new Error('second paid call blocked');
  const response = await realFetch(url, init);
  if (response.ok) {
    const data: any = await response.clone().json();
    rawUsage = data.usageMetadata;
    writeFileSync(here + 'raw-response.json', JSON.stringify(data, null, 1));
  } else paidCalls--; // refused requests are not billed
  return response;
}) as typeof fetch;

const provider = createProvider({ provider: 'vertex', model: MODEL, credentialsFile: process.env.VERTEX_CREDENTIALS, location: 'global' });
const begin = Date.now();
const out = await extractTender(provider, { website, documents, scans }, config.LLM_TEXT_BUDGET);
const cost = rupees(out.usage.inputTokens, out.usage.outputTokens);
writeFileSync(here + 'result.json', JSON.stringify({ tender: 'ap:1010509', model: MODEL, seconds: (Date.now() - begin) / 1000, countedInput: counted, rawUsage, usage: out.usage, rupees: cost, coverage: out.coverage, checks: out.checks, result: out.result }, null, 1));
console.log('usage from Google', JSON.stringify(rawUsage));
console.log(`cost ₹${cost.toFixed(2)}, ${(Date.now() - begin) / 1000} s`);
console.log('coverage', JSON.stringify(out.coverage));
console.log('checks', JSON.stringify(out.checks));
console.log(JSON.stringify(out.result, null, 1));
