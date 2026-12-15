// One-off delivery audit: runs the real details -> documents -> AI-reading pipeline
// on up to 3 open tenders per enabled state, timed stage by stage, saving real results.
// Run on the server with the worker paused:  npx tsx scripts/audit-e2e.ts [out.json]
import { writeFileSync } from 'node:fs';
import { config, connectDb, disconnectDb, Extraction, Run, Tender } from '@tender/core';
import { fetchDetails, fetchDocuments } from '../apps/worker/src/enrich';
import { extractForTender } from '../apps/worker/src/extract';
import { openSite, guardDrive } from '../apps/worker/src/guards';
import { providerFromConfig } from '../apps/worker/src/llm';
import { loadSites } from '../apps/worker/src/sites';
import type { RunLog } from '../apps/worker/src/runs';

const OUT = process.argv[2] ?? 'audit-results.json';
const PER_STATE = 3;
const now = () => Date.now();
const secs = (ms: number) => Math.round(ms / 100) / 10;
const open = () => ({ $or: [{ closingAt: null }, { closingAt: { $gt: new Date() } }] });

function fakeLog(): RunLog & { errors: string[] } {
  const errors: string[] = [];
  const log: RunLog = {
    counts: {},
    error: (m) => errors.push(m.slice(0, 300)),
    problems: () => errors.length,
    add: (c, by = 1) => { log.counts[c] = (log.counts[c] ?? 0) + by; },
    set: (c, v) => { log.counts[c] = v; },
  };
  return Object.assign(log, { errors });
}

async function stage<T>(fn: () => Promise<T>) {
  const t = now();
  try { const value = await fn(); return { ms: now() - t, value, error: null as string | null }; }
  catch (e) { return { ms: now() - t, value: undefined as T | undefined, error: (e as Error).message.slice(0, 500) }; }
}

async function backlog(siteKey: string) {
  const base = { siteKey, ...open() };
  const matched = await Tender.countDocuments({ ...base, isMatch: true });
  const matchedDocs = await Tender.countDocuments({ ...base, isMatch: true, documentsFetchedAt: { $ne: null } });
  const noAi = await Tender.aggregate([
    { $match: { ...base, isMatch: true, documentsFetchedAt: { $ne: null } } },
    { $lookup: { from: 'extractions', localField: '_id', foreignField: 'tenderId', as: 'ex' } },
    { $match: { ex: { $size: 0 } } }, { $count: 'n' },
  ]);
  const disc = await Run.findOne({ siteKey, stage: 'discover' }).sort({ startedAt: -1 }).lean();
  return {
    openMatched: matched, matchedWithDocs: matchedDocs, matchedDocsNoAi: noAi[0]?.n ?? 0,
    lastDiscover: disc ? {
      at: disc.startedAt, status: disc.status,
      mins: disc.finishedAt ? secs(disc.finishedAt.getTime() - disc.startedAt.getTime()) / 60 : null,
      counts: disc.counts, errors: (disc.errorMessages ?? []).slice(0, 3),
    } : null,
  };
}

async function pickTenders(siteKey: string) {
  const candidates = await Tender.find({ siteKey, sourceRef: { $ne: null }, ...open() })
    .sort({ isMatch: -1, closingAt: 1 }).limit(15).lean();
  const fresh: any[] = []; const stale: any[] = [];
  for (const t of candidates) {
    if (fresh.length + stale.length >= PER_STATE && fresh.length >= PER_STATE) break;
    (await Extraction.exists({ tenderId: t._id }) ? stale : fresh).push(t);
    if (fresh.length >= PER_STATE) break;
  }
  return [...fresh, ...stale].slice(0, PER_STATE);
}

await connectDb(config.MONGO_URL);
guardDrive();
const provider = providerFromConfig();
const report: any = { startedAt: new Date().toISOString(), perState: {} };
const save = () => { report.finishedAt = new Date().toISOString(); writeFileSync(OUT, JSON.stringify(report, null, 2)); };

for (const site of await loadSites(process.argv[3])) {
  const t0 = now();
  const state: any = { name: site.name, backlog: await backlog(site.key), tenders: [] };
  report.perState[site.key] = state;
  const session = openSite(site);
  for (const tender of await pickTenders(site.key)) {
    const rec: any = {
      id: tender.externalId, title: String(tender.title ?? '').slice(0, 120),
      isMatch: !!tender.isMatch, hadDetails: !!tender.details, hadDocs: !!tender.documentsFetchedAt,
    };
    const log = fakeLog();
    console.log(`[${site.key}] start ${rec.id} ${rec.title.slice(0, 50)}`);
    const d = await stage(() => fetchDetails(session, tender, log));
    rec.details = { secs: secs(d.ms), error: d.error };
    if (!d.error) {
      const docs = await stage(() => fetchDocuments(session, tender, log));
      rec.documents = { secs: secs(docs.ms), error: docs.error, complete: docs.value, counts: { ...log.counts }, errors: log.errors.slice(0, 5) };
      if (!docs.error && docs.value) {
        const fresh = await Tender.findById(tender._id).lean();
        const ai = await stage(() => extractForTender(provider, fresh));
        const ex: any = ai.value;
        rec.ai = {
          secs: secs(ai.ms), error: ai.error,
          outcome: ai.error ? 'failed' : ex === null ? 'up-to-date' : ex === 'gave-up' ? 'gave-up' : 'saved',
          usage: ex && ex !== 'gave-up' ? ex.usage : undefined,
        };
      } else rec.ai = { skipped: docs.error ? 'documents failed' : 'documents incomplete' };
    } else rec.documents = { skipped: 'details failed' };
    rec.totalSecs = secs((rec.details.secs ?? 0) + (rec.documents?.secs ?? 0) + (rec.ai?.secs ?? 0)) * 1;
    state.tenders.push(rec);
    console.log(`[${site.key}] ${rec.id} details=${rec.details.secs}s${rec.details.error ? ' ERR ' + rec.details.error : ''} docs=${rec.documents?.secs ?? '-'}s ai=${rec.ai?.secs ?? '-'}s ${rec.ai?.outcome ?? rec.ai?.skipped ?? ''}`);
    save();
  }
  state.stateSecs = secs(now() - t0);
  save();
  console.log(`[${site.key}] done in ${state.stateSecs}s`);
}
report.finishedAt = new Date().toISOString();
save();
console.log('AUDIT DONE ->', OUT);
await disconnectDb();
