import { stat } from 'node:fs/promises';
import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Router } from 'express';
import jwt from 'jsonwebtoken';
import { isValidObjectId, Types } from 'mongoose';
import { z } from 'zod';
import { config, Extraction, stateOf, KeywordSet, Notification, Run, Site, Tender, TenderChange, TenderDocument, TenderStatus, hiddenSiteKeys, PassageLabel } from '@tender/core';
import { extractTextInBackground, fileStore, isOnDrive, storedFilePath, unpack } from '@tender/docs';
import { getConnector, type DocumentRef, type SiteConfig } from '@tender/connectors';
import { citedNames, claimChecks, labelKey, locateQuotes } from '@tender/llm';
import { HttpError } from './errors';
import { hasCorrigendum, tenderState, wasPostponed } from './tenderState';

export const STATUSES = ['new', 'interested', 'rejected', 'applied'] as const;
const RESULT_LABELS = { won: 'We won', lost: 'We lost', awarded: 'Awarded to someone', cancelled: 'Cancelled' };

// A captcha picture is only good in the website session that asked for it. That session's cookies travel back
// and forth inside a signed code, so the two requests can land on different servers.
const CAPTCHA_CODE_TTL = '10m';
interface CaptchaCode { tid: string; ref: DocumentRef; state: Record<string, string> }

const SOLVER_SCRIPT = fileURLToPath(new URL('../../../scripts/solve_captcha.py', import.meta.url));

/** Asks ddddocr to guess the code from the captcha picture. Returns undefined when auto-solve is off or the reader is unavailable. */
async function solveCaptcha(image: Buffer): Promise<string | undefined> {
  if (config.CAPTCHA_AUTO_SOLVE !== 'true') return undefined;
  return new Promise((resolve) => {
    const proc = spawn(config.CAPTCHA_SOLVER_PYTHON, [SOLVER_SCRIPT, '--stdin']) as unknown as ChildProcess;
    let out = '';
    const done = (value?: string) => {
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      proc.kill('SIGKILL');
      done(undefined);
    }, 20_000);
    proc.stdout!.on('data', (data: Buffer) => (out += data.toString()));
    proc.on('error', () => done(undefined));
    proc.on('close', () => done(out.trim() || undefined));
    proc.stdin!.write(image);
    proc.stdin!.end();
  });
}

export const listQuery = z.object({
  q: z.string().max(200).optional(),
  site: z.string().max(50).optional(),
  keyword: z.string().max(200).optional(),
  keywordSet: z.string().max(200).optional(),
  category: z.string().max(100).optional(),
  status: z.enum(STATUSES).optional(),
  shortlisted: z.enum(['yes']).optional(),
  matched: z.enum(['yes', 'all']).default('yes'),
  closing: z.enum(['open', 'closed', 'all']).default('open'),
  changed: z.enum(['week']).optional(),
  /** Closed tenders the team has not yet recorded a result for. */
  awaiting: z.enum(['result']).optional(),
  withinDays: z.coerce.number().int().min(1).max(365).optional(),
  minValue: z.coerce.number().min(0).optional(),
  maxValue: z.coerce.number().min(0).optional(),
  minEmd: z.coerce.number().min(0).optional(),
  maxEmd: z.coerce.number().min(0).optional(),
  /** Rows come sorted by state so the screen can show one group per state. */
  group: z.enum(['state']).optional(),
  sort: z.enum(['closing', 'newest', 'value']).default('closing'),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
});

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const SORTS = { closing: { closingAt: 1, _id: 1 }, newest: { firstSeenAt: -1, _id: 1 }, value: { estimatedValue: -1, _id: 1 } } as const;
export function sortOf(query: z.infer<typeof listQuery>): Record<string, 1 | -1> {
  // Among closed tenders, the most recently closed comes first.
  const order = query.sort === 'closing' && query.closing === 'closed' ? { closingAt: -1 as const, _id: -1 as const } : SORTS[query.sort];
  return query.group === 'state' ? { siteKey: 1, ...order } : order;
}

export async function buildFilter(query: z.infer<typeof listQuery>, now = new Date()) {
  const all: object[] = [];
  if (query.matched === 'yes') all.push({ isMatch: true });
  const hidden = await hiddenSiteKeys();
  if (hidden.length) all.push({ siteKey: { $nin: hidden } });
  if (query.site) all.push({ siteKey: query.site });
  if (query.category) all.push({ category: query.category });
  if (query.keyword) all.push({ 'matches.keyword': query.keyword });
  if (query.keywordSet) all.push({ 'matches.keywordSet': query.keywordSet });
  if (query.q) {
    const pattern = new RegExp(escape(query.q.trim()), 'i');
    all.push({ $or: ['title', 'department', 'noticeNumber', 'externalId'].map((f) => ({ [f]: pattern })) });
  }
  if (query.closing === 'open') all.push({ $or: [{ closingAt: null }, { closingAt: { $gte: now } }] });
  if (query.closing === 'closed') all.push({ closingAt: { $lt: now } });
  if (query.changed) all.push({ contentChangedAt: { $gte: new Date(now.getTime() - 7 * 86_400_000) } });
  if (query.withinDays) all.push({ closingAt: { $gte: now, $lte: new Date(now.getTime() + query.withinDays * 86_400_000) } });
  if (query.minValue !== undefined) all.push({ estimatedValue: { $gte: query.minValue } });
  if (query.maxValue !== undefined) all.push({ estimatedValue: { $lte: query.maxValue } });
  if (query.minEmd !== undefined) all.push({ [EMD]: { $gte: query.minEmd } });
  if (query.maxEmd !== undefined) all.push({ [EMD]: { $lte: query.maxEmd } });
  if (query.awaiting) {
    const done = await TenderStatus.find({ 'result.outcome': { $exists: true } }).distinct('tenderId');
    all.push({ closingAt: { $lt: now } }, { _id: { $nin: done } });
  }
  if (query.shortlisted) all.push({ _id: { $in: await TenderStatus.find({ shortlisted: true }).distinct('tenderId') } });
  if (query.status) {
    // A tender nobody has touched counts as "new".
    const decided = await TenderStatus.find(query.status === 'new' ? { status: { $ne: 'new' } } : { status: query.status }).distinct('tenderId');
    all.push({ _id: query.status === 'new' ? { $nin: decided } : { $in: decided } });
  }
  return all.length ? { $and: all } : {};
}

/** EMD (bid security) amount, as read from the tender's page. */
const EMD = 'details.facts.bidSecurity.amount';

/** Some portals put a placeholder amount (₹1) when no value is given, like others putting 0. Placeholder-sized numbers are not money. */
const saneAmount = (n: unknown): number | null => (typeof n === 'number' && n >= 100 ? n : null);

/** The tender's own page on the official portal. Portals whose details need a signed-in session (apeproc, bihar, chips) cannot be linked directly, so their public tender list is linked instead. These links are opened in the visitor's browser, so they always use the original portal address, never any proxy the server fetches through. */
function officialUrl(site: { baseUrl: string; connectorId: string } | undefined, ref: Record<string, string> | undefined): string {
  const base = site?.baseUrl ?? '';
  if (site?.connectorId === 'gepnic' && ref?.workItemId) return `${base}nicgep/app?page=FrontEndTenderDetailsPopup&ID=${encodeURIComponent(ref.workItemId)}`;
  if (site?.connectorId === 'gem-bidplus' && ref?.bidId) return `https://bidplus.gem.gov.in/showbidDocument/${encodeURIComponent(ref.bidId)}`;
  if (site?.connectorId === 'apeproc-family') return `${base}TenderDetailsHome.html`;
  return base;
}
const SUMMARY = 'details.facts.bidSecurity details.facts.tenderFee siteKey externalId listType title department category noticeNumber estimatedValue closingAt bidStartAt publishedAt isMatch matches firstSeenAt contentChangedAt documentsFetchedAt checkedAt missingSince sourceRef';

const CHART_DAYS = 14;
const EXPORT_LIMIT = 5000;

export function summarise(open: { siteKey: string; closingAt?: Date | null; status: string }[], now = new Date()) {
  const dayOf = new Intl.DateTimeFormat('en-CA', { timeZone: config.TIMEZONE });
  const days = Array.from({ length: CHART_DAYS }, (_, i) => ({ date: dayOf.format(new Date(now.getTime() + i * 86_400_000)), bySite: {} as Record<string, number> }));
  const byDate = new Map(days.map((d) => [d.date, d]));
  const statuses: Record<string, number> = Object.fromEntries(STATUSES.map((s) => [s, 0]));
  const sites: Record<string, number> = {};
  let soon = 0, week = 0, later = 0, undated = 0;
  for (const t of open) {
    statuses[t.status] = (statuses[t.status] ?? 0) + 1;
    sites[t.siteKey] = (sites[t.siteKey] ?? 0) + 1;
    if (!t.closingAt) { undated++; continue; }
    const ahead = t.closingAt.getTime() - now.getTime();
    if (ahead <= 2 * 86_400_000) soon++;
    if (ahead <= 7 * 86_400_000) week++;
    const day = byDate.get(dayOf.format(t.closingAt));
    if (day) day.bySite[t.siteKey] = (day.bySite[t.siteKey] ?? 0) + 1;
    else later++;
  }
  return { total: open.length, soon, week, later, undated, statuses, days, sites };
}

/** Page and line of every quote the AI cited, worked out from the saved text of the files it read. */
async function quoteLocations(tenderId: Types.ObjectId, result: any) {
  if (!result) return {};
  const cited = new Set<string>([
    ...(result.eligibility ?? []).map((e: any) => e.file),
    ...(result.contractTerms ?? []).map((c: any) => c.file),
    ...(result.requiredDocuments ?? []).map((d: any) => d?.file),
    ...Object.values(result).filter((v: any) => v && typeof v === 'object' && 'quote' in v).map((v: any) => v.file),
  ]);
  const documents = await TenderDocument.find({ tenderId, removedAt: null }).select('externalDocId fileName').sort({ externalDocId: 1, innerPath: 1 }).lean();
  const wanted = citedNames(documents).filter(({ name }) => cited.has(name));
  const texts = await TenderDocument.find({ _id: { $in: wanted.map(({ doc }) => doc._id) } }).select('text').lean();
  const textOf = new Map(texts.map((d) => [String(d._id), d.text ?? '']));
  return locateQuotes(result, new Map(wanted.map(({ doc, name }) => [name, textOf.get(String(doc._id)) ?? ''])));
}

function objectId(value: string) {
  if (!isValidObjectId(value)) throw new HttpError(404, 'not found');
  return new Types.ObjectId(value);
}

export function tenderRoutes() {
  const router = Router();

  router.get('/meta', async (_req, res) => {
    const hidden = await hiddenSiteKeys();
    const [sites, keywordSets, categories, lastRun, siteRuns] = await Promise.all([
      Site.find({ hidden: { $ne: true } }).select('key name enabled').sort({ name: 1 }).lean(),
      KeywordSet.find({ enabled: true }).select('name include').sort({ name: 1 }).lean(),
      Tender.distinct('category', { siteKey: { $nin: hidden } }),
      Run.findOne({ siteKey: { $nin: hidden }, stage: 'discover', status: { $in: ['ok', 'partial'] } }).sort({ startedAt: -1 }).select('finishedAt').lean(),
      Run.aggregate([
        { $match: { siteKey: { $nin: hidden }, stage: 'discover', status: { $in: ['ok', 'partial'] } } },
        { $group: { _id: '$siteKey', lastFetchedAt: { $max: '$finishedAt' } } },
      ]),
    ]);
    const fetchedAt = new Map(siteRuns.map((r: { _id: string; lastFetchedAt: Date }) => [r._id, r.lastFetchedAt]));
    res.json({
      sites: sites.map((s) => ({ ...s, state: stateOf(s.key), lastFetchedAt: fetchedAt.get(s.key) ?? null })),
      keywordSets, categories: categories.filter(Boolean).sort(), lastFetchedAt: lastRun?.finishedAt ?? null });
  });

  router.get('/tenders', async (req, res) => {
    const query = listQuery.parse(req.query);
    const filter = await buildFilter(query);
    const [items, total, groups] = await Promise.all([
      Tender.find(filter).select(SUMMARY).sort(sortOf(query)).skip((query.page - 1) * query.pageSize).limit(query.pageSize).lean(),
      Tender.countDocuments(filter),
      // True totals per state, not only the rows on this page.
      query.group === 'state' ? Tender.aggregate([{ $match: filter }, { $group: { _id: '$siteKey', count: { $sum: 1 } } }]) : [],
    ]);
    const ids = items.map((t) => t._id);
    const [statuses, read, changes, files, sites] = await Promise.all([
      TenderStatus.find({ tenderId: { $in: ids } }).lean(),
      Extraction.distinct('tenderId', { tenderId: { $in: ids } }),
      TenderChange.find({ tenderId: { $in: ids } }).select('tenderId fields').lean(),
      TenderDocument.find({ tenderId: { $in: ids }, removedAt: null }).select('tenderId fileName').lean(),
      Site.find({ key: { $in: [...new Set(items.map((t) => t.siteKey))] } }).select('key baseUrl connectorId').lean(),
    ]);
    const siteOf = new Map(sites.map((s) => [s.key, s]));
    const byTender = <T extends { tenderId: unknown }>(rows: T[]) => {
      const map = new Map<string, T[]>();
      for (const row of rows) map.set(String(row.tenderId), [...(map.get(String(row.tenderId)) ?? []), row]);
      return map;
    };
    const statusOf = new Map(statuses.map((s) => [String(s.tenderId), s]));
    const changesOf = byTender(changes);
    const filesOf = byTender(files);
    const aiDone = new Set(read.map(String));
    res.json({
      total, page: query.page, pageSize: query.pageSize,
      groups: groups.map((g: { _id: string; count: number }) => ({ siteKey: g._id, state: stateOf(g._id), count: g.count })),
      items: items.map(({ details, sourceRef, ...t }) => {
        const id = String(t._id);
        const decision = statusOf.get(id);
        const fieldChanges = (changesOf.get(id) ?? []).flatMap((c) => c.fields as { field: string; from: unknown; to: unknown }[]);
        const fileNames = (filesOf.get(id) ?? []).map((f) => f.fileName ?? '');
        const facts = (details as any)?.facts ?? {};
        return {
          ...t,
          state: stateOf(t.siteKey),
          emd: facts.bidSecurity?.amount || null, // the website sends 0 when it was left blank
          tenderFee: facts.tenderFee?.amount ?? null,
          estimatedValue: saneAmount(facts?.estimatedValue?.amount) ?? saneAmount(t.estimatedValue),
          fileCount: fileNames.length,
          tenderState: tenderState(t, fieldChanges, fileNames),
          postponed: wasPostponed(fieldChanges),
          corrigendum: hasCorrigendum(fieldChanges, fileNames),
          status: decision?.status ?? 'new',
          result: decision?.result?.outcome ?? null,
          shortlisted: !!(decision as any)?.shortlisted,
          officialUrl: officialUrl(siteOf.get(t.siteKey), sourceRef),
          aiRead: aiDone.has(id),
        };
      }),
    });
  });

  // Numbers for the summary cards and charts: open tenders under the same filters as the list.
  router.get('/tenders/stats', async (req, res) => {
    const query = listQuery.parse(req.query);
    const now = new Date();
    const open = await Tender.find(await buildFilter({ ...query, closing: 'open', withinDays: undefined, status: undefined, awaiting: undefined }, now))
      .select('siteKey closingAt').lean();
    const decided = await TenderStatus.find({ tenderId: { $in: open.map((t) => t._id) } }).select('tenderId status shortlisted').lean();
    const statusOf = new Map(decided.map((s) => [String(s.tenderId), s.status]));
    const shortlisted = decided.filter((s) => s.shortlisted).length;
    res.json({ ...summarise(open.map((t) => ({ siteKey: t.siteKey, closingAt: t.closingAt, status: statusOf.get(String(t._id)) ?? 'new' })), now), shortlisted });
  });

  // The list as a spreadsheet, with the same filters as the screen. Excel opens it directly.
  router.get('/tenders/export.csv', async (req, res) => {
    const query = listQuery.parse(req.query);
    const filter = await buildFilter(query);
    const rows = await Tender.find(filter).select(`siteKey externalId title department noticeNumber estimatedValue publishedAt closingAt firstSeenAt matches ${EMD}`)
      .sort(sortOf(query)).limit(EXPORT_LIMIT).lean();
    const statuses = await TenderStatus.find({ tenderId: { $in: rows.map((t) => t._id) } }).lean();
    const byId = new Map(statuses.map((s) => [String(s.tenderId), s]));
    // A text starting with = + - or @ would be run by Excel as a formula, so it is marked as plain text.
    const cell = (value: unknown) => `"${String(value ?? '').replace(/^(?=[=+\-@\t\r])/, typeof value === 'number' ? '' : "'").replace(/"/g, '""')}"`;
    const header = ['Published', 'State', 'Department', 'Tender', 'Keywords', 'EMD (₹)', 'Estimated value (₹)', 'Closes', 'Tender ID', 'Notice number', 'Shortlisted', 'Team decision', 'Result', 'First seen'];
    const lines = rows.map((t) => {
      const decision = byId.get(String(t._id));
      const iso = (d?: Date | null) => (d ? new Date(d).toISOString() : '');
      return [
        iso(t.publishedAt), stateOf(t.siteKey), t.department, t.title, [...new Set(t.matches.map((m: any) => m.keyword))].join('; '),
        (t as any).details?.facts?.bidSecurity?.amount || '', saneAmount(t.estimatedValue) ?? '', iso(t.closingAt), t.externalId, t.noticeNumber,
        (decision as any)?.shortlisted ? 'yes' : '', decision?.status ?? 'new', decision?.result?.outcome ?? '', new Date(t.firstSeenAt).toISOString(),
      ].map(cell).join(',');
    });
    res.type('text/csv; charset=utf-8');
    res.attachment(`tenders-${new Date().toISOString().slice(0, 10)}.csv`);
    res.send('\uFEFF' + [header.map(cell).join(','), ...lines].join('\r\n') + '\r\n');
  });

  router.get('/tenders/:id', async (req, res) => {
    const _id = objectId(req.params.id);
    const tender = await Tender.findById(_id).select('-rawRow -contentHash').lean();
    if (!tender) throw new HttpError(404, 'not found');
    // Tiny portal amounts (1, 931...) are parser garbage: drop them so the page shows the raw text or the AI reading instead.
    const facts = (tender as any).details?.facts;
    if (facts?.estimatedValue && facts.estimatedValue.amount != null && saneAmount(facts.estimatedValue.amount) === null) facts.estimatedValue.amount = null;
    (tender as any).estimatedValue = saneAmount((tender as any).estimatedValue) ?? saneAmount(facts?.estimatedValue?.amount);
    const [documents, extraction, status, changes, site] = await Promise.all([
      TenderDocument.find({ tenderId: _id }).select('-text -storagePath').sort({ externalDocId: 1, innerPath: 1 }).lean(),
      Extraction.findOne({ tenderId: _id }).sort({ createdAt: -1 }).lean(),
      TenderStatus.findOne({ tenderId: _id }).lean(),
      TenderChange.find({ tenderId: _id }).sort({ detectedAt: -1 }).limit(100).lean(),
      Site.findOne({ key: tender.siteKey }).select('name baseUrl connectorId').lean(),
    ]);
    // Documents newer than the AI's reading mean its answer may be out of date.
    const outdated = !!extraction && !!tender.contentChangedAt && tender.contentChangedAt > (extraction as any).createdAt;
    const locations = (extraction as any)?.locations ?? await quoteLocations(_id, extraction?.result);
    // Old readings have no saved locations: compute once, then keep them on the record so opening the tender stays fast.
    if (extraction && !(extraction as any).locations) {
      Extraction.updateOne({ _id: extraction._id }, { $set: { locations } }).catch(() => {});
    }
    const withChecks = extraction && { ...extraction, result: { ...(extraction as any).result, checks: claimChecks((extraction as any).result) } };
    const url = officialUrl(site ?? undefined, (tender as any).sourceRef);
    delete (tender as any).sourceRef;
    res.json({ tender, site, officialUrl: url, documents, extraction: withChecks && { ...withChecks, outdated, locations }, status: status ?? { status: 'new', notes: [] }, changes });
  });

  // Just the eligibility, for opening a row in the list without loading the whole tender.
  router.get('/tenders/:id/eligibility', async (req, res) => {
    const _id = objectId(req.params.id);
    const [tender, extraction] = await Promise.all([
      Tender.findById(_id).select('contentChangedAt documentsFetchedAt').lean(),
      Extraction.findOne({ tenderId: _id }).sort({ createdAt: -1 }).select('result createdAt locations').lean(),
    ]);
    if (!tender) throw new HttpError(404, 'not found');
    const result = extraction?.result as any;
    if (!result) return void res.json({ read: false, documentsFetched: !!tender.documentsFetchedAt });
    res.json({
      read: true,
      outdated: !!tender.contentChangedAt && tender.contentChangedAt > (extraction as any).createdAt,
      eligibility: result.eligibility ?? [],
      checks: claimChecks(result),
      locations: (extraction as any).locations
        ? Object.fromEntries(Object.entries((extraction as any).locations).filter(([k]) => k.startsWith('eligibility.')))
        : await quoteLocations(_id, { eligibility: result.eligibility }),
    });
  });

  router.put('/tenders/:id/status', async (req, res) => {
    const _id = objectId(req.params.id);
    const { status } = z.object({ status: z.enum(STATUSES) }).parse(req.body);
    if (!(await Tender.exists({ _id }))) throw new HttpError(404, 'not found');
    res.json(await TenderStatus.findOneAndUpdate({ tenderId: _id }, { status, updatedBy: req.user!.email }, { upsert: true, returnDocument: 'after' }).lean());
  });

  // A person says the AI was wrong about one line. The line is set aside, not deleted, and the same wording is
  // treated that way from then on. Sending wrong: false puts it back.
  router.put('/tenders/:id/items', async (req, res) => {
    const _id = objectId(req.params.id);
    const { list, index, wrong } = z.object({ list: z.enum(['eligibility', 'contractTerms']), index: z.number().int().min(0), wrong: z.boolean() }).parse(req.body);
    const extraction: any = await Extraction.findOne({ tenderId: _id }).sort({ createdAt: -1 }).lean();
    const item = extraction?.result?.[list]?.[index];
    if (!item?.quote) throw new HttpError(404, 'not found');
    await Extraction.updateOne({ _id: extraction._id }, { $set: { [`result.${list}.${index}.dismissed`]: wrong } }, { timestamps: false });
    const kind = wrong ? 'none' : list === 'eligibility' ? 'eligibility' : 'term';
    await PassageLabel.updateOne(
      { key: labelKey(item.quote, extraction.llmModel) },
      { $set: { kind, type: item.type ?? 'other', topic: item.topic ?? 'other', unsure: false } },
      { upsert: true },
    );
    res.json({ ok: true });
  });

  // Shortlisting starts the daily re-check; removing it stops the check.
  router.put('/tenders/:id/shortlist', async (req, res) => {
    const _id = objectId(req.params.id);
    const { shortlisted } = z.object({ shortlisted: z.boolean() }).parse(req.body);
    if (!(await Tender.exists({ _id }))) throw new HttpError(404, 'not found');
    const set = shortlisted ? { shortlisted, shortlistedAt: new Date(), shortlistedBy: req.user!.email } : { shortlisted };
    res.json(await TenderStatus.findOneAndUpdate({ tenderId: _id }, { $set: set }, { upsert: true, returnDocument: 'after' }).lean());
  });

  router.post('/tenders/:id/notes', async (req, res) => {
    const _id = objectId(req.params.id);
    const { text } = z.object({ text: z.string().trim().min(1).max(4000) }).parse(req.body);
    if (!(await Tender.exists({ _id }))) throw new HttpError(404, 'not found');
    res.json(await TenderStatus.findOneAndUpdate(
      { tenderId: _id }, { $push: { notes: { text, by: req.user!.email, at: new Date() } } }, { upsert: true, returnDocument: 'after' },
    ).lean());
  });

  // A result ends tracking. Sending no outcome removes it, and checks start again.
  router.put('/tenders/:id/result', async (req, res) => {
    const _id = objectId(req.params.id);
    const input = z.object({
      outcome: z.enum(['won', 'lost', 'awarded', 'cancelled']).nullable(),
      winner: z.string().trim().max(300).default(''),
      amount: z.number().positive().nullable().default(null),
      note: z.string().trim().max(2000).default(''),
    }).parse(req.body);
    const tender = await Tender.findById(_id).select('title').lean();
    if (!tender) throw new HttpError(404, 'not found');
    const { outcome, ...rest } = input;
    const saved = await TenderStatus.findOneAndUpdate(
      { tenderId: _id },
      outcome ? { $set: { result: { outcome, ...rest, by: req.user!.email, at: new Date() } } } : { $unset: { result: 1 } },
      { upsert: true, returnDocument: 'after' },
    ).lean();
    if (outcome) {
      // Everyone else is told; the person who recorded it already knows.
      await Notification.create({ tenderId: _id, kind: 'result', title: tender.title, detail: `Result recorded by ${req.user!.email}: ${RESULT_LABELS[outcome]}`, readBy: [req.user!.id] });
    }
    res.json(saved);
  });

  router.get('/notifications', async (req, res) => {
    const me = new Types.ObjectId(req.user!.id);
    const hidden = await hiddenSiteKeys();
    // Alerts about tenders from hidden websites are left out too.
    const unseen = hidden.length
      ? await Tender.find({ _id: { $in: await Notification.distinct('tenderId') }, siteKey: { $in: hidden } }).distinct('_id')
      : [];
    const shown = { tenderId: { $nin: unseen } };
    const [items, unread] = await Promise.all([
      Notification.find(shown).sort({ createdAt: -1, _id: -1 }).limit(100).lean(),
      Notification.countDocuments({ ...shown, readBy: { $ne: me } }),
    ]);
    res.json({ unread, items: items.map(({ readBy, ...n }) => ({ ...n, read: readBy.some((id) => me.equals(id)) })) });
  });

  /** Marks one notification, or all of them, as read for the person asking. */
  router.post('/notifications/read', async (req, res) => {
    const { id } = z.object({ id: z.string().optional() }).parse(req.body);
    const me = new Types.ObjectId(req.user!.id);
    await Notification.updateMany(id ? { _id: objectId(id) } : {}, { $addToSet: { readBy: me } });
    res.json({ ok: true });
  });

  // Files come from outside websites: always sent as downloads, never shown inside the dashboard.
  router.get('/documents/:id/download', async (req, res) => {
    const doc = await TenderDocument.findById(objectId(req.params.id)).lean();
    if (!doc?.storagePath) throw new HttpError(404, 'file not found');
    const remote = isOnDrive(doc.storagePath);
    const data = remote ? await fileStore(config).read(doc.storagePath).catch((error: Error) => {
      console.error(error.message);
      throw new HttpError(502, 'could not get the file from Google Drive; try again');
    }) : null;
    const path = remote ? '' : storedFilePath(config.STORAGE_DIR, doc.storagePath);
    if (!remote && !(await stat(path).catch(() => null))) throw new HttpError(404, 'file is no longer on the server');
    res.type('application/octet-stream');
    res.attachment((doc.fileName || 'document').replace(/[\r\n"\\/]/g, '_'));
    if (data) return void res.send(data);
    res.sendFile(path, { dotfiles: 'allow', headers: { 'Content-Type': 'application/octet-stream' } });
  });

  router.get('/documents/:id/text', async (req, res) => {
    const doc = await TenderDocument.findById(objectId(req.params.id)).select('fileName text needsOcr error').lean();
    if (!doc) throw new HttpError(404, 'not found');
    res.json(doc);
  });

  // Some websites show a picture before a file can be downloaded. The picture goes to the screen with a signed
  // code holding that website session's cookies; the answer comes back with the code. No server memory needed.
  router.post('/tenders/:id/documents/captcha', async (req, res) => {
    const _id = objectId(req.params.id);
    const tender = await Tender.findById(_id).select('externalId listType sourceRef siteKey department').lean();
    if (!tender) throw new HttpError(404, 'not found');
    const site = await Site.findOne({ key: tender.siteKey }).lean();
    if (!site) throw new HttpError(404, 'no website settings for this tender');
    const session = getConnector(site.connectorId).open(site as SiteConfig);
    if (!session.captcha) throw new HttpError(400, 'this website does not need a code');
    const [ref] = await session.documents(tender);
    if (!ref) throw new HttpError(404, 'the website lists no files for this tender');
    const image = await session.captcha(ref);
    const solved = await solveCaptcha(image.image);
    const code = jwt.sign(
      { tid: String(_id), ref, state: session.sessionState?.() ?? {} } satisfies CaptchaCode,
      config.JWT_SECRET, { expiresIn: CAPTCHA_CODE_TTL },
    );
    res.json({
      image: `data:${image.contentType};base64,${image.image.toString('base64')}`,
      fileName: ref.fileName,
      description: ref.description,
      code,
      ...(solved ? { solved } : {}),
    });
  });

  // The characters from the picture. The file is unpacked and saved the same way as the automatic downloads.
  router.post('/tenders/:id/documents/download', async (req, res) => {
    const _id = objectId(req.params.id);
    const { captcha, code } = z.object({
      captcha: z.string().trim().min(1).max(10),
      code: z.string().max(4000),
    }).parse(req.body);

    let claim: CaptchaCode;
    try {
      claim = jwt.verify(code, config.JWT_SECRET) as unknown as CaptchaCode;
    } catch {
      throw new HttpError(400, 'the code has expired; open a new one');
    }
    if (claim.tid !== String(_id)) throw new HttpError(400, 'that picture belongs to another tender; open a new one');
    const tender = await Tender.findById(_id).select('siteKey').lean();
    if (!tender) throw new HttpError(404, 'not found');
    const site = await Site.findOne({ key: tender.siteKey }).lean();
    if (!site) throw new HttpError(404, 'no website settings for this tender');
    const session = getConnector(site.connectorId).open(site as SiteConfig);
    if (!session.downloadWithCaptcha) throw new HttpError(400, 'this website does not need a code');
    session.restoreSessionState?.(claim.state ?? {});

    let data: Buffer;
    try {
      data = await session.downloadWithCaptcha(claim.ref, captcha, 200_000_000);
    } catch (error) {
      // A wrong code belongs on the screen, not as a failed request: the person can simply try again.
      return void res.json({ ok: false, error: (error as Error).message });
    }
    const { files, problems } = await unpack(claim.ref.fileName, data);
    if (!files.length) return void res.json({ ok: false, error: problems[0] ?? 'the website sent an empty file' });
    const store = fileStore(config);
    const saved: { fileName: string; sizeBytes: number }[] = [];
    for (const file of files) {
      const stored = await store.save(file.name, file.data);
      const read = await extractTextInBackground(file.name, file.data);
      await TenderDocument.findOneAndUpdate(
        { tenderId: _id, externalDocId: claim.ref.externalDocId, innerPath: file.innerPath },
        {
          $set: {
            fileName: file.name, description: claim.ref.description, sizeBytes: file.data.length, ...stored,
            text: read.text, textMethod: read.method, needsOcr: read.needsOcr, error: read.error ?? null,
            removedAt: null, clearedAt: null,
          },
        },
        { upsert: true },
      );
      saved.push({ fileName: file.name, sizeBytes: file.data.length });
    }
    // A person asked for these, but the tender itself has not changed: leave its "last updated" time alone.
    await Tender.updateOne({ _id }, { $set: { documentsFetchedAt: new Date() } }, { timestamps: false });
    res.json({ ok: true, saved, problems });
  });

  return router;
}
