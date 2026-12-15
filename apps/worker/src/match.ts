import { isDeepStrictEqual } from 'node:util';
import { isExcluded, KeywordSet, matchTender, Relevance, Run, Site, Tender, TenderDocument, type KeywordRule, type Match, type SearchField } from '@tender/core';
import { withRun } from './runs';

type Depth = 'list' | 'details' | 'documents';

interface MatchSite {
  key: string;
  matchDepth: Depth;
  matchFields: string[];
}

/** Which text gets searched, according to the depth chosen for the site. */
export async function searchFields(tender: any, site: MatchSite): Promise<SearchField[]> {
  const fields = site.matchFields.map((field) => ({ field, text: String(tender[field] ?? '') }));
  if (site.matchDepth !== 'list' && tender.details) {
    for (const f of tender.details.fields ?? []) fields.push({ field: `details: ${f.label}`, text: f.value });
    for (const n of tender.details.notes ?? []) fields.push({ field: `details: ${n.section}`, text: n.text });
    for (const t of tender.details.tables ?? []) {
      fields.push({ field: `details: ${t.section}`, text: t.rows.map((r: string[]) => r.join(' | ')).join('\n') });
    }
  }
  if (site.matchDepth === 'documents') {
    const docs = await TenderDocument.find({ tenderId: tender._id, removedAt: null, text: { $ne: null } }).select('fileName text').lean();
    for (const d of docs) fields.push({ field: `document: ${d.fileName}`, text: d.text ?? '' });
  }
  return fields;
}

export async function rulesFor(siteKey: string): Promise<KeywordRule[]> {
  const sets = await KeywordSet.find({ enabled: true }).lean();
  return sets.filter((s) => !s.siteKeys.length || s.siteKeys.includes(siteKey));
}

/** Where the AI has answered for a keyword set, its answer decides. Plain word matching covers what it has not answered. */
export function applyVerdicts(words: Match[], fields: SearchField[], rules: KeywordRule[], verdicts: Map<string, boolean> | undefined, headline: string) {
  if (!verdicts) return words;
  return rules.filter((rule) => !isExcluded(fields, rule)).flatMap((rule) => {
    const related = verdicts.get(rule.name);
    if (related === undefined) return words.filter((m) => m.keywordSet === rule.name);
    return related ? [{ keywordSet: rule.name, keyword: rule.name, field: 'ai', snippet: headline.slice(0, 200) }] : [];
  });
}

/** Saved together, so a thousand changed tenders are a few trips to the database, not a thousand. */
const WRITE_BATCH = 500;

/**
 * Since when only some tenders need checking: the start of the last finished check, or null when every tender must
 * be checked. Keyword or site settings changed since then, or keywords searched in the files, mean a full check.
 */
async function checkedSince(siteKey: string, site: MatchSite & { updatedAt?: Date }) {
  if (site.matchDepth === 'documents') return null;
  const last = await Run.findOne({ siteKey, stage: 'match', status: { $in: ['ok', 'partial'] } }).sort({ startedAt: -1 }).select('startedAt').lean();
  if (!last) return null;
  const since = last.startedAt;
  if (site.updatedAt && site.updatedAt >= since) return null;
  if (await KeywordSet.exists({ updatedAt: { $gte: since } })) return null;
  return since;
}

/**
 * Checks a site's tenders against the keywords. Needs no website access. With `onlyChanged`, only tenders that are
 * new, changed, got their page, or got an AI answer since the last check; otherwise every one (after keyword edits).
 */
export async function matchSite(siteKey: string, onlyChanged = false) {
  const site = (await Site.findOne({ key: siteKey }).lean()) as (MatchSite & { updatedAt?: Date }) | null;
  if (!site) throw new Error(`no site with key "${siteKey}"`);
  const since = onlyChanged ? await checkedSince(siteKey, site) : null;
  return withRun(siteKey, 'match', async (log) => {
    const rules = await rulesFor(siteKey);
    if (!rules.length) log.error('no keyword sets are enabled for this site');
    let filter: Record<string, unknown> = { siteKey };
    if (since) {
      log.add('onlyChanged');
      const answered = await Relevance.distinct('tenderId', { siteKey, checkedAt: { $gte: since } });
      filter = { siteKey, $or: [
        { firstSeenAt: { $gte: since } }, { contentChangedAt: { $gte: since } }, { detailsFetchedAt: { $gte: since } },
        { _id: { $in: answered } },
      ] };
    }
    // Closed tenders are history: they are not checked again, and keep the matches they had.
    // An extended deadline counts as a change, so such a tender comes back in.
    filter = { $and: [filter, { $or: [{ closingAt: null }, { closingAt: { $gte: new Date() } }] }] };
    const verdicts = new Map<string, Map<string, boolean>>();
    for (const r of await Relevance.find({ siteKey, related: { $ne: null } }).select('tenderId keyword related').lean()) {
      const id = String(r.tenderId);
      if (!verdicts.has(id)) verdicts.set(id, new Map());
      verdicts.get(id)!.set(r.keyword, r.related!);
    }
    // The tender pages are large, so they are only loaded when keywords are searched in them.
    const needed = ['title', 'department', 'category', 'noticeNumber', 'closingAt', 'isMatch', 'matches', 'matchedAt',
      ...site.matchFields, ...(site.matchDepth === 'list' ? [] : ['details'])];
    const writes: Parameters<typeof Tender.bulkWrite>[0] = [];
    const flush = async () => { if (writes.length) await Tender.bulkWrite(writes.splice(0), { timestamps: false }); };
    for await (const tender of Tender.find(filter).select([...new Set(needed)].join(' ')).lean().cursor()) {
      const fields = await searchFields(tender, site);
      const matches = applyVerdicts(matchTender(fields, rules), fields, rules, verdicts.get(String(tender._id)), tender.title ?? '');
      log.add('checked');
      if (matches.length) log.add('matched');
      const isMatch = matches.length > 0;
      const stored = (tender.matches ?? []).map((m: any) => ({ keywordSet: m.keywordSet, keyword: m.keyword, field: m.field, snippet: m.snippet }));
      if (isMatch === tender.isMatch && isDeepStrictEqual(stored, matches)) continue;
      if (isMatch && !tender.isMatch) log.add('newlyMatched');
      // Matching is derived data, so it must not move the tender's "last updated" time.
      writes.push({ updateOne: {
        filter: { _id: tender._id },
        update: { $set: {
          matches, isMatch,
          ...(isMatch && !tender.matchedAt
            ? { matchedAt: new Date(), announceNew: !tender.closingAt || tender.closingAt > new Date() }
            : {}),
        } },
        timestamps: false,
      } });
      if (writes.length >= WRITE_BATCH) await flush();
    }
    await flush();
  });
}
