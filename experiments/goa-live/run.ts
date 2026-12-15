// Live check of the whole GePNIC path, one tender per portal: list, read the picture code, download the zip, and
// optionally let the AI read it. Uses the app's own connector, retry code and extraction code. The database is not
// touched. Downloads stay in experiments/goa-live/out/<site>/.
// Usage (repo root):
//   npx tsx experiments/goa-live/run.ts                # Goa only, fetch + solve + download
//   npx tsx experiments/goa-live/run.ts --all          # every GePNIC portal, once each
//   npx tsx experiments/goa-live/run.ts --all --ai     # ...then one paid AI reading per portal
//   VERTEX_CREDENTIALS=<file> npx tsx experiments/goa-live/run.ts --all --ai --ai-only
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { getConnector, KNOWN_SITES, type ConnectorSession, type DocumentRef, type Listing, type SiteConfig } from '@tender/connectors';
import { extractText, unpack } from '@tender/docs';
import { createProvider, type LlmProvider } from '@tender/llm';
import { HttpSession } from '../../packages/connectors/src/http';
import { parseList } from '../../packages/connectors/src/gepnic/parse';
import { readTender } from '../../apps/worker/src/extract';
import { downloadBehindCode } from '../../apps/worker/src/captcha';

const out = new URL('./out/', import.meta.url).pathname;
const all = process.argv.includes('--all');
const withAi = process.argv.includes('--ai');
// --ai-only reads the tender saved by an earlier fetch instead of listing the portal again.
const aiOnly = process.argv.includes('--ai-only');
// --quick takes the first department's first page instead of listing a whole portal, which can be thousands of
// tenders. Enough to prove the picture code and download work; the full list is the app's own job.
const quick = process.argv.includes('--quick');

const only = process.argv.includes('--site') ? process.argv[process.argv.indexOf('--site') + 1] : undefined;
const sites = KNOWN_SITES.filter((s) => s.connectorId === 'gepnic')
  .filter((s) => (only ? s.key === only : all ? true : s.key === 'goa'));

const results: Record<string, unknown>[] = [];
const provider = (): LlmProvider => createProvider({
  provider: 'vertex', model: process.env.VERTEX_MODEL ?? 'gemini-3.8-flash',
  credentialsFile: process.env.VERTEX_CREDENTIALS, location: process.env.VERTEX_LOCATION ?? 'global',
});

/** Same list request the connector makes, but only the first department page: fast enough for a smoke test. */
async function quickList(site: SiteConfig): Promise<Listing[]> {
  const base = site.baseUrl.endsWith('/') ? site.baseUrl : `${site.baseUrl}/`;
  const http = new HttpSession(base, site.requestDelayMs ?? 1000);
  const headers = { Origin: new URL(base).origin, Referer: base };
  const API = 'nggepnic_home_service/';
  await http.request(`${API}home/getToken`, { headers });
  const orgs = JSON.parse((await http.request(API + 'activesearch/get-org-list-active', { json: {}, headers })).body.toString()).dropdownList;
  if (!Array.isArray(orgs) || !orgs.length) throw new Error('the website gave no list of departments');
  for (const { stringValue } of orgs.slice(0, 30)) {
    const body = (await http.request(API + 'home/front-end-latest-active-tenders-orgwise', {
      json: { org: stringValue, offset: 0, limit: 50, isCountRequest: true }, headers,
    })).body.toString();
    // A department with nothing open answers with an empty body, so it is skipped like an empty list.
    if (!body.trim()) continue;
    const rows = JSON.parse(body)?.frontEndLatestActiveTendersList ?? [];
    if (rows.length) return parseList(rows);
  }
  return [];
}

/** Finds the first open tender that actually says it has a downloadable document. */
async function pickTender(session: ConnectorSession, site: SiteConfig) {
  const listings = quick ? await quickList(site) : await session.list('current');
  console.log(`listed ${listings.length} tenders`);
  for (const listing of listings.slice(0, 60)) {
    const refs = await session.documents(listing);
    if (refs.length) return { listing, refs };
  }
  throw new Error(`none of the first 60 tenders offered a document (of ${listings.length})`);
}

async function aiRead(dir: string, saved: { listing: Listing; details: any; documents: any[] }) {
  const tender = { title: saved.listing.title, department: saved.listing.department, details: saved.details };
  const begin = Date.now();
  const read = await readTender(provider(), tender, saved.documents);
  const seconds = ((Date.now() - begin) / 1000).toFixed(1);
  console.log(`AI reading finished in ${seconds} s, usage ${JSON.stringify(read.usage)}`);
  console.log('coverage', JSON.stringify(read.result.coverage));
  console.log('checks', JSON.stringify(read.result.checks));
  writeFileSync(dir + 'ai-result.json', JSON.stringify({ usage: read.usage, result: read.result }, null, 1));
  return { seconds, usage: read.usage, checks: read.result.checks, coverage: read.result.coverage };
}

async function runSite(site: SiteConfig) {
  const dir = out + site.key + '/';
  mkdirSync(dir, { recursive: true });
  console.log(`\n=== ${site.key} (${site.baseUrl}) ===`);
  const savedFile = dir + 'tender.json';

  if (aiOnly) {
    const saved = JSON.parse(readFileSync(savedFile, 'utf8'));
    console.log(`reusing ${saved.listing.externalId}: ${saved.listing.title} (${saved.documents.length} file(s))`);
    return { site: site.key, ok: true, externalId: saved.listing.externalId, documents: saved.documents.length, ai: await aiRead(dir, saved) };
  }

  const session = getConnector(site.connectorId).open(site);
  const codeSession = {
    captcha: (ref: DocumentRef) => session.captcha!(ref),
    downloadWithCaptcha: (ref: DocumentRef, answer: string, maxBytes: number) => session.downloadWithCaptcha!(ref, answer, maxBytes),
  };

  // A big portal can lose its session part-way through the department list; one retry usually finishes it.
  let picked: { listing: Listing; refs: DocumentRef[] } | undefined;
  for (let attempt = 1; attempt <= 2 && !picked; attempt += 1) {
    try {
      picked = await pickTender(session, site);
    } catch (error) {
      console.log(`listing attempt ${attempt} failed: ${(error as Error).message}`);
      if (attempt === 2) throw error;
    }
  }
  const listing = picked!.listing;
  const ref = picked!.refs[0]!;
  console.log(`tender ${listing.externalId}: ${listing.title}`);
  console.log(`document ${ref.fileName} (${ref.sizeText}), external id ${ref.externalDocId}`);

  const details = await session.details(listing);
  console.log(`details fields ${details.fields.length}, tables ${details.tables.length}, notes ${details.notes.length}`);

  // 1. The real retry path: picture -> model answer -> portal answer, with a new picture on a refusal.
  const begin = Date.now();
  const { data, attempts } = await downloadBehindCode(codeSession, ref, 200_000_000);
  console.log(`downloaded ${data.length} bytes in ${((Date.now() - begin) / 1000).toFixed(1)} s using ${attempts} picture(s)`);
  if (data.subarray(0, 2).toString('latin1') !== 'PK') throw new Error('the download is not a zip file');
  writeFileSync(dir + 'document.zip', data);

  // 2. The app's own unpacking and text extraction.
  const { files, problems } = await unpack(ref.fileName, data);
  for (const problem of problems) console.log(`problem: ${problem}`);
  console.log(`unpacked ${files.length} file(s)`);

  const documents: any[] = [];
  for (const file of files) {
    if (!file.name) continue;
    const read = await extractText(file.name, file.data);
    console.log(`  ${file.name}: ${read.text ? `${read.text.length} chars` : 'no text'} (${read.method}${read.needsOcr ? ', needs OCR' : ''})${read.error ? `, error: ${read.error}` : ''}`);
    documents.push({
      fileName: file.name, text: read.text, textMethod: read.method, needsOcr: read.needsOcr,
      sha256: 'live-' + file.name, storagePath: null,
    });
  }

  writeFileSync(savedFile, JSON.stringify({ listing, details, documents }));
  const summary: Record<string, unknown> = { site: site.key, ok: true, externalId: listing.externalId, attempts, files: documents.length };
  if (withAi) summary.ai = await aiRead(dir, { listing, details, documents });
  writeFileSync(dir + 'summary.json', JSON.stringify(summary, null, 1));
  return summary;
}

for (const site of sites) {
  try {
    results.push(await runSite(site));
  } catch (error) {
    console.log(`FAILED ${site.key}: ${(error as Error).message}`);
    results.push({ site: site.key, ok: false, error: (error as Error).message });
  }
  writeFileSync(out + 'all-sites.json', JSON.stringify(results, null, 1));
}

console.log('\n===== SUMMARY =====');
for (const r of results) console.log(JSON.stringify(r));
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed} of ${results.length} portals passed`);
if (failed) process.exitCode = 1;
