import { Cron } from 'croner';
import { Router } from 'express';
import { isValidObjectId } from 'mongoose';
import { z } from 'zod';
import { connectorIds } from '@tender/connectors';
import { aiGate, enqueue, Extraction, getSettings, hiddenSiteKeys, Job, KeywordSet, matchTender, Run, Settings, Site, Tender, User } from '@tender/core';
import { hashPassword, passwordSchema } from './auth';
import { HttpError } from './errors';
import { systemStatus } from './system';

const MATCH_FIELDS = ['title', 'department', 'category', 'noticeNumber'] as const;
const STALE_AFTER_MS = 36 * 3600_000;

const terms = z.array(z.string().trim().min(1).max(100)).max(500)
  .transform((list) => [...new Set(list)])
  // A term with no letters or digits would never match anything.
  .refine((list) => list.every((t) => /[\p{L}\p{N}]/u.test(t)), 'each keyword needs letters or numbers');

const schedule = z.string().trim().refine((value) => {
  try {
    return value.split(/\s+/).length === 5 && !!new Cron(value, { paused: true }).nextRun();
  } catch {
    return false;
  }
}, 'schedule must be five cron fields, e.g. "0 6 * * *"');

const siteFields = {
  name: z.string().trim().min(1).max(200),
  baseUrl: z.url({ protocol: /^https$/ }),
  connectorId: z.string().refine((id) => connectorIds().includes(id), 'unknown connector'),
  connectorOptions: z.record(z.string(), z.unknown()),
  enabled: z.boolean(),
  schedule,
  matchDepth: z.enum(['list', 'details', 'documents']),
  matchFields: z.array(z.enum(MATCH_FIELDS)).min(1),
  requestDelayMs: z.number().int().min(500).max(60_000),
};
const newSite = z.object({ ...siteFields, key: z.string().regex(/^[a-z0-9-]{1,30}$/, 'use small letters, numbers and dashes') })
  .partial({ enabled: true, schedule: true, matchDepth: true, matchFields: true, requestDelayMs: true });
const siteEdit = z.object(siteFields).partial().strict();

const keywordSet = z.object({
  name: z.string().trim().min(1).max(100),
  include: terms.refine((l) => l.length > 0, 'add at least one keyword'),
  exclude: terms.default([]),
  siteKeys: z.array(z.string()).default([]),
  enabled: z.boolean().default(true),
});

const duplicate = (what: string) => (error: any): never => {
  if (error?.code === 11000) throw new HttpError(409, `${what} already exists`);
  throw error;
};

const id = (value: string) => {
  if (!isValidObjectId(value)) throw new HttpError(404, 'not found');
  return value;
};

/** Re-applies keywords; newly matched tenders then get their documents and AI reading. */
async function rematch(by: string) {
  for (const site of await Site.find({ enabled: true }).select('key').lean()) await enqueue('rematch', site.key, by);
}

export function adminRoutes() {
  const router = Router();

  router.get('/system', async (_req, res) => { res.json(await systemStatus()); });

  // Settings: the AI budget and prices, and how long files are kept.
  router.get('/settings', async (_req, res) => {
    const [settings, gate] = await Promise.all([getSettings(), aiGate()]);
    res.json({ ...settings, spentThisMonth: Math.round(gate.spent * 100) / 100, spentToday: Math.round(gate.spentToday * 100) / 100 });
  });
  router.put('/settings', async (req, res) => {
    const input = z.object({
      aiMonthlyBudgetRupees: z.number().min(0).max(1_000_000),
      aiDailyBudgetRupees: z.number().min(0).max(1_000_000),
      aiSortingOn: z.boolean(),
      aiReadingOn: z.boolean(),
      aiSortPerRun: z.number().int().min(1).max(100_000),
      aiReadPerRun: z.number().int().min(1).max(1000),
      usdPerMillionInput: z.number().positive().max(1000),
      usdPerMillionOutput: z.number().positive().max(1000),
      rupeesPerUsd: z.number().positive().max(1000),
      clearFilesEnabled: z.boolean(),
      clearFilesDaysAfterClose: z.number().int().min(0).max(3650),
      deleteTendersEnabled: z.boolean().optional(),
      deleteTendersMonthsAfterClose: z.number().int().min(1).max(120).optional(),
    }).parse(req.body);
    await Settings.updateOne({ _id: 'app' }, input, { upsert: true });
    res.json(input);
  });

  router.get('/sites', async (_req, res) => {
    // Four queries for all sites together, not five for each site: this page refreshes every few seconds.
    const sites = await Site.find({ hidden: { $ne: true } }).sort({ name: 1 }).lean();
    const keys = sites.map((s) => s.key);
    const [lastRuns, lastGood, jobs, counts] = await Promise.all([
      Run.aggregate<{ _id: { siteKey: string; stage: string }; status: string; error?: string }>([
        { $match: { siteKey: { $in: keys } } },
        { $sort: { siteKey: 1, stage: 1, startedAt: -1 } },
        { $group: { _id: { siteKey: '$siteKey', stage: '$stage' }, status: { $first: '$status' }, error: { $first: { $first: '$errorMessages' } } } },
      ]),
      Run.aggregate<{ _id: string; startedAt: Date }>([
        { $match: { siteKey: { $in: keys }, stage: 'discover', status: { $in: ['ok', 'partial'] } } },
        { $group: { _id: '$siteKey', startedAt: { $max: '$startedAt' } } },
      ]),
      Job.find({ siteKey: { $in: keys }, status: { $in: ['queued', 'running'] } }).sort({ createdAt: 1 }).select('siteKey status').lean(),
      Tender.aggregate<{ _id: string; tenders: number; matched: number }>([
        { $match: { siteKey: { $in: keys } } },
        { $group: { _id: '$siteKey', tenders: { $sum: 1 }, matched: { $sum: { $cond: [{ $eq: ['$isMatch', true] }, 1, 0] } } } },
      ]),
    ]);
    const result = sites.map((site) => {
      const runs = lastRuns.filter((r) => r._id.siteKey === site.key);
      const lastGoodAt = lastGood.find((r) => r._id === site.key)?.startedAt ?? null;
      const job = jobs.find((j) => j.siteKey === site.key);
      const count = counts.find((c) => c._id === site.key);
      const problems: string[] = runs.filter((r) => r.status === 'failed' || r.status === 'partial')
        .map((r) => `${r._id.stage}: ${r.error ?? r.status}`);
      const stale = !lastGoodAt || Date.now() - lastGoodAt.getTime() > STALE_AFTER_MS;
      const health = !site.enabled ? 'off' : runs.some((r) => r.status === 'failed') || stale ? 'problem' : problems.length ? 'warning' : 'ok';
      return { ...site, health, problems, stale, lastFetchedAt: lastGoodAt, job: job?.status ?? null, tenders: count?.tenders ?? 0, matched: count?.matched ?? 0 };
    });
    res.json({ sites: result, connectors: connectorIds() });
  });

  router.post('/sites', async (req, res) => {
    res.status(201).json(await Site.create(newSite.parse(req.body)).catch(duplicate('a site with that key')));
  });

  router.patch('/sites/:key', async (req, res) => {
    const edit = siteEdit.parse(req.body);
    const site = await Site.findOneAndUpdate({ key: req.params.key }, edit, { returnDocument: 'after' }).lean();
    if (!site) throw new HttpError(404, 'no such site');
    if (edit.matchDepth || edit.matchFields) await enqueue('rematch', site.key, req.user!.email);
    res.json(site);
  });

  router.post('/sites/:key/run', async (req, res) => {
    const site = await Site.findOne({ key: req.params.key }).lean();
    if (!site) throw new HttpError(404, 'no such site');
    await enqueue('pipeline', site.key, req.user!.email);
    res.status(202).json({ queued: true });
  });

  router.get('/keywords', async (_req, res) => { res.json(await KeywordSet.find().sort({ name: 1 }).lean()); });

  /** Shows what a set would match on stored list data, without saving it. */
  router.post('/keywords/preview', async (req, res) => {
    const rule = { ...keywordSet.omit({ name: true }).parse(req.body), name: 'preview' };
    const totals: Record<string, number> = {};
    const samples: object[] = [];
    let matched = 0;
    const hidden = await hiddenSiteKeys();
    for await (const t of Tender.find({ siteKey: { $nin: hidden, ...(rule.siteKeys.length ? { $in: rule.siteKeys } : {}) } })
      .select(`siteKey externalId ${MATCH_FIELDS.join(' ')}`).lean().cursor()) {
      const hits = matchTender(MATCH_FIELDS.map((field) => ({ field, text: String((t as any)[field] ?? '') })), [rule]);
      if (!hits.length) continue;
      matched++;
      for (const hit of hits) totals[hit.keyword] = (totals[hit.keyword] ?? 0) + 1;
      if (samples.length < 15) samples.push({ _id: t._id, siteKey: t.siteKey, title: t.title, ...hits[0] });
    }
    res.json({ matched, totals, samples });
  });

  router.post('/keywords', async (req, res) => {
    const created = await KeywordSet.create(keywordSet.parse(req.body)).catch(duplicate('a keyword set with that name'));
    await rematch(req.user!.email);
    res.status(201).json(created);
  });
  router.put('/keywords/:id', async (req, res) => {
    const saved = await KeywordSet.findByIdAndUpdate(id(req.params.id), keywordSet.parse(req.body), { returnDocument: 'after' })
      .catch(duplicate('a keyword set with that name'));
    if (!saved) throw new HttpError(404, 'not found');
    await rematch(req.user!.email);
    res.json(saved);
  });
  router.delete('/keywords/:id', async (req, res) => {
    if (!(await KeywordSet.findByIdAndDelete(id(req.params.id)))) throw new HttpError(404, 'not found');
    await rematch(req.user!.email);
    res.json({ ok: true });
  });

  const safeUser = 'email name role enabled createdAt';
  router.get('/users', async (_req, res) => { res.json(await User.find().select(safeUser).sort({ email: 1 }).lean()); });
  router.post('/users', async (req, res) => {
    const input = z.object({ email: z.email(), name: z.string().max(100).default(''), role: z.enum(['admin', 'member']), password: passwordSchema }).parse(req.body);
    const user = await User.create({ ...input, passwordHash: await hashPassword(input.password) }).catch(duplicate('that email'));
    res.status(201).json({ _id: user._id, email: user.email, name: user.name, role: user.role, enabled: user.enabled });
  });
  router.patch('/users/:id', async (req, res) => {
    const input = z.object({ name: z.string().max(100), role: z.enum(['admin', 'member']), enabled: z.boolean(), password: passwordSchema }).partial().strict().parse(req.body);
    const user = await User.findById(id(req.params.id));
    if (!user) throw new HttpError(404, 'not found');
    if (String(user._id) === req.user!.id && (input.enabled === false || input.role === 'member')) {
      throw new HttpError(400, 'you cannot remove your own admin access');
    }
    const { password, ...rest } = input;
    user.set(rest);
    if (password) {
      user.passwordHash = await hashPassword(password);
      user.tokenVersion += 1;
    }
    await user.save();
    res.json({ _id: user._id, email: user.email, name: user.name, role: user.role, enabled: user.enabled });
  });

  router.get('/runs', async (_req, res) => {
    const hidden = await hiddenSiteKeys();
    const [runs, jobs] = await Promise.all([
      Run.find({ siteKey: { $nin: hidden } }).sort({ startedAt: -1 }).limit(100).lean(),
      Job.find({ siteKey: { $nin: hidden } }).sort({ createdAt: -1 }).limit(30).lean(),
    ]);
    res.json({ runs, jobs });
  });

  router.get('/usage', async (_req, res) => {
    res.json(await Extraction.aggregate([
      // Readings saved without calling an AI are not usage.
      { $match: { provider: { $nin: ['manual', 'combined'] } } },
      { $group: {
        _id: { month: { $dateToString: { format: '%Y-%m', date: '$createdAt' } }, model: '$llmModel', provider: '$provider' },
        tenders: { $sum: 1 }, inputTokens: { $sum: '$usage.inputTokens' }, outputTokens: { $sum: '$usage.outputTokens' },
        cachedInputTokens: { $sum: '$usage.cachedInputTokens' },
        factsInput: { $sum: '$usage.parts.facts.inputTokens' }, labelsInput: { $sum: '$usage.parts.labels.inputTokens' },
        reviewInput: { $sum: '$usage.parts.review.inputTokens' }, scansInput: { $sum: '$usage.parts.scans.inputTokens' },
      } },
      { $sort: { '_id.month': -1 } },
    ]));
  });

  return router;
}
