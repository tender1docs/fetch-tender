import { createHash } from 'node:crypto';
import { type Listing, type ListType, type SiteConfig } from '@tender/connectors';
import { ListCheckpoint, Run, Tender, TenderChange } from '@tender/core';
import { withRun } from './runs';
import { openSite } from './guards';
import { warnSystem } from './systemAlert';
import { rulesFor } from './match';

/** Changes a bidding team needs to know about. Moving from "upcoming" to "current" is not one. */
const TRACKED = ['title', 'department', 'category', 'noticeNumber', 'estimatedValueRaw',
  'publishedAt', 'bidStartAt', 'closingAt'] as const;

/** The Indian calendar day, so a step cut off and run again later the same day names its changes the same way. */
const dayOf = (d: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(d);

/**
 * Saves change records, each only once. A save that was cut off after writing its history is run again from the
 * start and finds the same changes: the repeats are refused by their names instead of being written twice.
 */
async function recordChanges(records: object[]) {
  if (!records.length) return;
  try {
    await TenderChange.insertMany(records, { ordered: false });
  } catch (error) {
    const writeErrors = (error as { writeErrors?: { code?: number; err?: { code?: number } }[] }).writeErrors;
    const onlyRepeats = (error as { code?: number }).code === 11000 || (!!writeErrors?.length && writeErrors.every((e) => (e.code ?? e.err?.code) === 11000));
    if (!onlyRepeats) throw error;
  }
}

const hashOf = (l: Listing) => createHash('sha256').update(JSON.stringify(TRACKED.map((f) => l[f]))).digest('hex');

/** Some websites print the same budget with different paise from one day to the next. Less than ₹1 is not a change. */
const VALUE_TOLERANCE = 1;

/** Whether a tracked field really changed. */
function differs(field: typeof TRACKED[number], stored: any, listing: Listing) {
  if (field === 'estimatedValueRaw' && typeof stored.estimatedValue === 'number' && typeof listing.estimatedValue === 'number') {
    return Math.abs(stored.estimatedValue - listing.estimatedValue) >= VALUE_TOLERANCE;
  }
  return JSON.stringify(stored[field] ?? null) !== JSON.stringify(listing[field] ?? null);
}

/** Fields whose change alone does not mean the tender's page or files changed. */
const DATE_ONLY: ReadonlySet<string> = new Set(['closingAt']);

/** Saves listings. Rows that did not change keep their original timestamps. */
export async function saveListings(siteKey: string, rows: Listing[], now = new Date()) {
  // The same tender can arrive twice in one batch. It is one tender: counted and saved once.
  const listings = [...new Map(rows.map((l) => [l.externalId, l])).values()];
  const projection = ['externalId', 'contentHash', 'listType', 'estimatedValue', ...TRACKED].join(' ');
  // Only the rows that were fetched, not every tender the site has ever had.
  const stored = await Tender.find({ siteKey, externalId: { $in: listings.map((l) => l.externalId) } }).select(projection).lean();
  const existing = new Map(stored.map((t) => [t.externalId, t]));
  const history: object[] = [];
  const counts = { new: 0, changed: 0, unchanged: 0 };
  const operations = listings.map((listing) => {
    const contentHash = hashOf(listing);
    const filter = { siteKey, externalId: listing.externalId };
    const stored = existing.get(listing.externalId);
    if (!stored) {
      counts.new++;
      return { updateOne: { filter, upsert: true, update: { $set: { ...listing, contentHash, lastSeenAt: now }, $setOnInsert: { firstSeenAt: now } } } };
    }
    const fields = stored.contentHash === contentHash ? [] : TRACKED
      .filter((f) => differs(f, stored, listing))
      .map((field) => ({ field, from: stored[field] ?? null, to: listing[field] ?? null }));
    if (fields.length) {
      counts.changed++;
      history.push({ tenderId: stored._id, siteKey, externalId: listing.externalId, fields, detectedAt: now, dedupeKey: `${stored._id}:${stored.contentHash ?? ''}>${contentHash}:${dayOf(now)}` });
      // A changed row may be a corrigendum, so details and documents are fetched again, unless only the deadline
      // moved: then the page and files are what was read before, and fetching them (and a new AI reading) is waste.
      const refetch = fields.some((f) => !DATE_ONLY.has(f.field));
      // A budget change under ₹1 keeps the stored value, so it is never shown as a change later either.
      const update = fields.some((f) => f.field === 'estimatedValueRaw') ? listing
        : { ...listing, estimatedValue: stored.estimatedValue, estimatedValueRaw: stored.estimatedValueRaw };
      return { updateOne: { filter, update: {
        $set: { ...update, contentHash, contentChangedAt: now, lastSeenAt: now },
        ...(refetch ? { $unset: { detailsFetchedAt: 1, documentsFetchedAt: 1 } } : {}),
      } } };
    }
    counts.unchanged++;
    // Once a tender opens, its page and files may be new, so they are fetched again.
    const opened = stored.listType !== listing.listType;
    return { updateOne: { filter, timestamps: false, update: {
      $set: { lastSeenAt: now, sourceRef: listing.sourceRef, listType: listing.listType, contentHash },
      ...(opened ? { $unset: { detailsFetchedAt: 1, documentsFetchedAt: 1 } } : {}),
    } } };
  });
  // History is written first: if the save below fails, no old value has been overwritten.
  await recordChanges(history);
  if (operations.length) await Tender.bulkWrite(operations as Parameters<typeof Tender.bulkWrite>[0]);
  return counts;
}

/** Missing once can be a hiccup on the website, so it takes two fetches in a row. */
const MISSES_BEFORE_REMOVED = 2;
const LIST_FIELD = 'website list';

/** Notes open tenders that left the website's list early, and ones that came back. Call only after a full list. */
export async function markMissing(siteKey: string, foundIds: string[], now = new Date()) {
  const record = async (tenders: { _id: unknown; externalId: string }[], from: string, to: string) => {
    if (!tenders.length) return;
    await recordChanges(tenders.map((t) => ({
      tenderId: t._id, siteKey, externalId: t.externalId, detectedAt: now, fields: [{ field: LIST_FIELD, from, to }],
      dedupeKey: `${t._id}:${LIST_FIELD}:${to}:${dayOf(now)}`,
    })));
    await Tender.updateMany({ _id: { $in: tenders.map((t) => t._id) } }, { $set: { contentChangedAt: now } });
  };

  const back = await Tender.find({ siteKey, externalId: { $in: foundIds }, missingSince: { $ne: null } }).select('externalId').lean();
  await record(back, 'not listed', 'listed again');
  await Tender.updateMany(
    { siteKey, externalId: { $in: foundIds }, missedFetches: { $gt: 0 } },
    { $unset: { missedFetches: 1, missingSince: 1 } }, { timestamps: false },
  );

  // A tender about to close, or already closed, is expected to leave the list.
  const absent = { siteKey, externalId: { $nin: foundIds }, closingAt: { $gt: new Date(now.getTime() + 3600_000) } };
  await Tender.updateMany(absent, { $inc: { missedFetches: 1 } }, { timestamps: false });
  const gone = await Tender.find({ ...absent, missedFetches: { $gte: MISSES_BEFORE_REMOVED }, missingSince: null }).select('externalId').lean();
  await Tender.updateMany({ _id: { $in: gone.map((t) => t._id) } }, { $set: { missingSince: now } }, { timestamps: false });
  await record(gone, 'listed', 'not listed');
  return { removed: gone.length, returned: back.length };
}

/** A save point older than this belongs to an earlier day's fetch: the list is read from the start again. */
export const CHECKPOINT_MAX_AGE_MS = 18 * 3600_000;

/** The groups an unfinished fetch already saved, or none when there is no recent one. */
async function savedGroups(id: string, now: Date) {
  const checkpoint = await ListCheckpoint.findById(id).lean();
  if (checkpoint && now.getTime() - checkpoint.startedAt.getTime() < CHECKPOINT_MAX_AGE_MS) return new Set(checkpoint.groups);
  await ListCheckpoint.replaceOne({ _id: id }, { _id: id, startedAt: now, groups: [] }, { upsert: true });
  return new Set<string>();
}

/** New tenders published a little late are still caught: reading goes back this far past the last fetch. */
const NEW_ONLY_OVERLAP_MS = 48 * 3600_000;

/**
 * For a site with connectorOptions.fullReadEveryDays set: how far back this fetch needs to read, or undefined for a
 * full read. Only full reads show deadline changes and removed tenders, so one is made every that many days.
 */
async function newOnlySince(site: SiteConfig, now = new Date()) {
  const days = Number(site.connectorOptions?.fullReadEveryDays) || 0;
  if (!days) return undefined;
  const done = { siteKey: site.key, stage: 'discover', status: { $in: ['ok', 'partial'] as ('ok' | 'partial')[] } };
  const fullRead = await Run.exists({ ...done, 'counts.newOnly': { $exists: false }, 'counts.resumedFromSavePoint': { $exists: false }, startedAt: { $gt: new Date(now.getTime() - days * 86_400_000) } });
  if (!fullRead) return undefined;
  const last = await Run.findOne(done).sort({ startedAt: -1 }).lean();
  return last ? new Date(last.startedAt.getTime() - NEW_ONLY_OVERLAP_MS) : undefined;
}

export async function discover(site: SiteConfig, shouldStop: () => boolean = () => false) {
  return withRun(site.key, 'discover', async (log) => {
    const session = openSite(site);
    const found = new Map<string, Listing>();
    const byKeyword = !!site.connectorOptions?.searchByKeyword;
    const keywords = byKeyword ? (await rulesFor(site.key)).flatMap((rule) => rule.include) : undefined;
    const batchCounts = { new: 0, changed: 0, unchanged: 0 };
    let usedBatches = false;
    let resumed = false;
    const since = await newOnlySince(site);
    if (since) log.set('newOnly', 1);
    // "current" is read last so it wins if a tender shows up on both lists.
    const offered = (site.connectorOptions?.listTypes as ListType[] | undefined) ?? ['upcoming', 'current'];
    for (const type of (['upcoming', 'current'] as ListType[]).filter((t) => offered.includes(t))) {
      const checkpointId = `${site.key}:${type}`;
      // Only lists that can continue part way keep a save point. The others are short, and are simply read again;
      // what they handed over before a failure is already saved, and saving it again changes nothing.
      const skip = session.resumable ? await savedGroups(checkpointId, new Date()) : new Set<string>();
      if (skip.size) resumed = true;
      try {
        // Lists read in groups (departments, keywords) are saved group by group, and each saved group is noted,
        // so a restart or a failure part way continues from there.
        const listings = await session.list(type, keywords, async (batch, label) => {
          usedBatches = true;
          if (batch.length) {
            const part = await saveListings(site.key, batch);
            batchCounts.new += part.new;
            batchCounts.changed += part.changed;
            batchCounts.unchanged += part.unchanged;
          }
          if (session.resumable) await ListCheckpoint.updateOne({ _id: checkpointId }, { $addToSet: { groups: label } });
          if (byKeyword) console.log(`[${site.key}] "${label}": +${batch.length} unique bids (new ${batchCounts.new}, changed ${batchCounts.changed}, unchanged ${batchCounts.unchanged})`);
        }, (progress) => { for (const [name, value] of Object.entries(progress)) log.set(name, value); }, { skip, shouldStop, since });
        log.add(type, listings.length);
        for (const listing of listings) found.set(listing.externalId, listing);
        await ListCheckpoint.deleteOne({ _id: checkpointId });
      } catch (error) {
        if (type === 'current') throw error;
        log.error(`upcoming list: ${(error as Error).message}`);
      }
    }
    // A resumed list holds only the groups not saved before, so its size says nothing about the website.
    if (resumed) log.add('resumedFromSavePoint');
    if (!log.counts.current && !resumed) throw new Error('the current tender list came back empty; treating this as a failure');

    const previous = await Run.findOne({ siteKey: site.key, stage: 'discover', status: { $in: ['ok', 'partial'] }, 'counts.resumedFromSavePoint': { $exists: false }, 'counts.newOnly': { $exists: false } })
      .sort({ startedAt: -1 }).lean();
    const before = (previous?.counts as Record<string, number> | undefined)?.current ?? 0;
    if (!resumed && !since && log.counts.current < before / 2) log.error(`current tenders fell from ${before} to ${log.counts.current}; please check the site`);

    const saved = usedBatches ? batchCounts : await saveListings(site.key, [...found.values()]);
    for (const [name, value] of Object.entries(saved)) log.add(name, value);

    // A list that failed in part, or shrank sharply, cannot show that anything was removed.
    // Nor can a keyword search: a changed keyword drops bids that are still on the website.
    // Nor can a resumed list: the groups saved before are not in it. Nor a list with a department the website
    // would not hand over completely: tenders missing from it may only be unread, not removed.
    const unread = log.counts.departmentsIncomplete ?? 0;
    if (unread) {
      log.error(`${unread} department(s) could not be read completely; no tender is marked as removed this time`);
      // Say it in the dashboard notifications too, not only on the Activity page, so an incomplete fetch is never silent.
      await warnSystem(`incomplete:${site.key}`, `"${site.key}" fetch was incomplete`, `${unread} department(s) could not be read completely today, so no tender was marked as removed. Tenders in those departments are read again on the next fetch.`);
    }
    if (!log.problems() && !byKeyword && !resumed && !since) {
      for (const [name, value] of Object.entries(await markMissing(site.key, [...found.keys()]))) if (value) log.add(name, value);
    }
  });
}
