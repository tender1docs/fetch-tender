// Fetches tender pages and documents, as deep as each site's setting requires, and re-checks matches.
import { createHash } from 'node:crypto';
import { type ConnectorSession, type DocumentRef, type SiteConfig } from '@tender/connectors';
import { CircuitOpenError, config, Site, Tender, TenderChange, TenderDocument, trackedTenderIds } from '@tender/core';
import { checksum, extractTextInBackground, fileStore, unpack } from '@tender/docs';
import { compareDetails, compareFiles, type FieldChange, type FileVersion } from './compare';
import { downloadBehindCode, CodeReadingFailedError, type CodeSession } from './captcha';
import { matchSite } from './match';
import { openSite } from './guards';
import { withRun, type RunLog } from './runs';

const MAX_DOWNLOAD_BYTES = 200_000_000;
const GIVE_UP_AFTER = 5; // failures in a row usually mean the site is down or has changed

const stillOpen = () => ({ $or: [{ closingAt: null }, { closingAt: { $gt: new Date() } }] });

async function eachTender(
  filter: object, limit: number, log: RunLog, work: (tender: any) => Promise<unknown>,
  order: Record<string, 1 | -1> = { isMatch: -1, closingAt: 1 },
) {
  const query = Tender.find({ ...filter, sourceRef: { $ne: null } }).sort(order).lean();
  const tenders = await (limit ? query.limit(limit) : query);
  let failuresInRow = 0;
  for (const tender of tenders) {
    try {
      await work(tender);
      failuresInRow = 0;
    } catch (error) {
      // A paused website will not answer for the next tender either.
      if (error instanceof CircuitOpenError) throw error;
      log.error(`tender ${tender.externalId}: ${(error as Error).message}`);
      if (++failuresInRow >= GIVE_UP_AFTER) throw new Error(`stopped after ${GIVE_UP_AFTER} failures in a row`);
    }
  }
}

/** History is written before the old values are replaced, so a failure cannot lose them. */
async function recordChanges(tender: any, fields: FieldChange[], log: RunLog) {
  if (!fields.length) return;
  const now = new Date();
  // Named by what changed and the day, so running this again after a cut-off cannot write the same change twice.
  const dedupeKey = `${tender._id}:details:${createHash('sha256').update(JSON.stringify(fields)).digest('hex').slice(0, 24)}:${new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(now)}`;
  await TenderChange.updateOne({ dedupeKey }, { $setOnInsert: { tenderId: tender._id, siteKey: tender.siteKey, externalId: tender.externalId, detectedAt: now, fields, dedupeKey } }, { upsert: true });
  await Tender.updateOne({ _id: tender._id }, { $set: { contentChangedAt: now } });
  log.add('changes', fields.length);
}

export async function fetchDetails(session: ConnectorSession, tender: any, log: RunLog) {
  const details = await session.details(tender);
  let changes: FieldChange[] = [];
  if (tender.details) {
    // A half-loaded page must not replace a good copy or look like many removed values.
    if (details.fields.length < (tender.details.fields?.length ?? 0) / 2) {
      throw new Error('the tender page came back with much less than before; kept the saved copy');
    }
    changes = compareDetails(tender.details, details);
    await recordChanges(tender, changes, log);
  }
  // A check that finds nothing new must not move the tender's "last updated" time.
  await Tender.updateOne(
    { _id: tender._id }, { $set: { details, detailsFetchedAt: new Date() } },
    { timestamps: !tender.details || changes.length > 0 },
  );
  log.add('details');
}

/** Counts the pictures a file cost, so a model that starts struggling shows up in the run log. */
async function readBehindCode(session: CodeSession, ref: DocumentRef, log: RunLog) {
  const { data, attempts } = await downloadBehindCode(session, ref, MAX_DOWNLOAD_BYTES);
  log.add('captchaPictures', attempts);
  if (attempts > 1) log.add('captchaRetries', attempts - 1);
  return data;
}

/** Returns true when every file arrived. */
export async function fetchDocuments(session: ConnectorSession, tender: any, log: RunLog) {
  // A picture can be read by the model when that is switched on. Without it nobody is there to type the code,
  // so the files are left alone and copies a person downloaded are kept as they are.
  const codeSession = config.CAPTCHA_AUTO_SOLVE === 'true' && session.captcha && session.downloadWithCaptcha
    ? { captcha: session.captcha, downloadWithCaptcha: session.downloadWithCaptcha }
    : undefined;
  if (session.manualFiles && !codeSession) {
    const now = new Date();
    await Tender.updateOne({ _id: tender._id }, { $set: { documentsFetchedAt: now, checkedAt: now } }, { timestamps: false });
    return true;
  }
  const refs = await session.documents(tender);
  // With a full earlier copy, new files are compared with it. Without one, this is the first copy.
  const hasBaseline = !!(tender.documentsBaselineAt ?? tender.documentsFetchedAt);
  const before = await TenderDocument.find({ tenderId: tender._id, removedAt: null })
    .select('externalDocId innerPath fileName sha256 clearedAt').lean() as unknown as (FileVersion & { _id: unknown })[];
  if (hasBaseline && before.length && !refs.length) {
    throw new Error('the site now lists no files at all; kept the saved copies');
  }
  const store = fileStore(config);
  const known = new Map(before.map((d) => [JSON.stringify([d.externalDocId, d.innerPath]), d.sha256]));
  // Contents whose copy was cleared on purpose. Seeing them again must not write them back.
  const cleared = new Set(before.filter((d) => (d as { clearedAt?: Date | null }).clearedAt).map((d) => d.sha256));
  const found: FileVersion[] = [];
  const updates: { key: object; set: Record<string, unknown> }[] = [];
  const save = async () => {
    const batch = updates.splice(0);
    // In order, in one trip to the database.
    if (batch.length) await TenderDocument.bulkWrite(batch.map(({ key, set }) => ({ updateOne: { filter: key, update: { $set: set }, upsert: true } })));
  };
  let complete = true;
  let readable = true;
  let codeFailures = 0;
  for (const ref of refs) {
    try {
      const downloaded = codeSession
        ? await readBehindCode(codeSession, ref, log)
        : await session.download(ref, MAX_DOWNLOAD_BYTES);
      log.add('downloads');
      const { files, problems } = await unpack(ref.fileName, downloaded);
      for (const problem of problems) log.error(`tender ${tender.externalId} ${ref.fileName}: ${problem}`);
      if (problems.length) readable = false;
      for (const file of files) {
        const sha256 = checksum(file.data);
        const key = { tenderId: tender._id, externalDocId: ref.externalDocId, innerPath: file.innerPath };
        found.push({ externalDocId: ref.externalDocId, innerPath: file.innerPath, fileName: file.name, sha256 });
        const unchanged = known.get(JSON.stringify([ref.externalDocId, file.innerPath])) === sha256;
        // An unchanged file is not sent to Drive again. On this machine, saving restores a copy that went missing.
        if (unchanged && (cleared.has(sha256) || store.usesDrive)) continue;
        const stored = await store.save(file.name, file.data);
        if (unchanged) continue;
        const read = await extractTextInBackground(file.name, file.data);
        updates.push({ key, set: {
          fileName: file.name, description: ref.description, sizeBytes: file.data.length, ...stored,
          text: read.text, textMethod: read.method, needsOcr: read.needsOcr, error: read.error ?? null, removedAt: null, clearedAt: null,
        } });
        log.add('files');
        if (read.needsOcr) log.add('needOcr');
        if (read.error) log.add('unreadable');
      }
      if (!hasBaseline) await save();
    } catch (error) {
      // With a service paused, the remaining files would fail the same way.
      if (error instanceof CircuitOpenError) throw error;
      complete = false;
      if (error instanceof CodeReadingFailedError) codeFailures += 1;
      log.error(`tender ${tender.externalId} ${ref.fileName}: ${(error as Error).message}`);
    }
  }
  // Every file failing the same way means the reader is the problem, not this tender. Stop asking this website
  // for the rest of the run instead of spending every file's attempts on a model that is not working.
  if (refs.length && codeFailures === refs.length) {
    throw new Error(`none of the ${refs.length} files could be read; the code reader itself may be broken`);
  }
  // Left unmarked when a file failed, so the next run tries again. A half-fetched set is never compared.
  if (!complete) return false;
  let changed = false;
  if (hasBaseline) {
    const { changes, gone } = compareFiles(before, found, readable);
    await recordChanges(tender, changes, log);
    changed = changes.length > 0;
    await save();
    if (gone.length) {
      await TenderDocument.updateMany(
        { _id: { $in: gone.map((g) => (g as FileVersion & { _id: unknown })._id) } }, { $set: { removedAt: new Date() } },
      );
    }
  }
  const now = new Date();
  await Tender.updateOne(
    { _id: tender._id }, { $set: { documentsFetchedAt: now, documentsBaselineAt: now, checkedAt: now } },
    { timestamps: !hasBaseline || changed },
  );
  return true;
}

/**
 * The daily re-check of shortlisted tenders, from the day they are shortlisted until the team records a result.
 * A corrigendum may change the tender page or its files without changing the list, so both are opened
 * again. `since` skips tenders already read in this run.
 */
export async function track(site: SiteConfig, since = new Date()) {
  return withRun(site.key, 'track', async (log) => {
    const session = openSite(site);
    const base = { siteKey: site.key, _id: { $in: await trackedTenderIds() } };
    const due = { $or: [{ checkedAt: null }, { checkedAt: { $lt: since } }] };
    const groups = [
      // Open tenders first. One shortlisted before its first download gets its first copy here.
      { ...base, $and: [stillOpen(), due] },
      // Then closed ones, until a result is recorded.
      { ...base, closingAt: { $lte: new Date() }, $and: [due] },
    ];
    // Each group stops on its own, so old pages that no longer open cannot hold up open tenders.
    const stopped: string[] = [];
    for (const filter of groups) {
      await eachTender(filter, 0, log, async (tender) => {
        await Tender.updateOne({ _id: tender._id }, { $set: { trackTriedAt: new Date() } }, { timestamps: false });
        await checkTender(session, tender, log);
      }, { trackTriedAt: 1, closingAt: 1 }).catch((error: Error) => stopped.push(error.message));
    }
    if (stopped.length) throw new Error(stopped.join('; '));
  });
}

export async function checkTender(session: ConnectorSession, tender: any, log: RunLog) {
  const already = log.counts.changes ?? 0;
  await fetchDetails(session, tender, log);
  if (!(await fetchDocuments(session, tender, log))) throw new Error('not all files could be downloaded');
  log.add('checked');
  if ((log.counts.changes ?? 0) > already) log.add('changedTenders');
}

/** Tenders downloaded before change tracking existed use that download as their first copy. */
export async function prepareTracking() {
  await Tender.updateMany(
    { documentsFetchedAt: { $ne: null }, documentsBaselineAt: null },
    [{ $set: { documentsBaselineAt: '$documentsFetchedAt' } }],
    { timestamps: false, updatePipeline: true },
  );
}

export async function enrich(site: SiteConfig, options: { limit?: number } = {}) {
  const stored = await Site.findOne({ key: site.key }).lean();
  const depth = stored?.matchDepth ?? 'list';
  const limit = options.limit ?? 0;
  const base = () => ({ siteKey: site.key, ...stillOpen() });

  // 1. Pages: for matches only, unless the site is set to search deeper.
  await withRun(site.key, 'details', async (log) => {
    const session = openSite(site);
    await eachTender(
      { ...base(), detailsFetchedAt: null, ...(depth === 'list' ? { isMatch: true } : {}) },
      limit, log, (t) => fetchDetails(session, t, log),
    );
  });
  if (depth === 'details') await matchSite(site.key);

  // 2. Documents: for matches only, unless keywords must be searched inside them.
  const documents = await withRun(site.key, 'documents', async (log) => {
    const session = openSite(site);
    await eachTender(
      { ...base(), documentsFetchedAt: null, ...(depth === 'documents' ? {} : { isMatch: true }) },
      limit, log, (t) => fetchDocuments(session, t, log),
    );
  });
  if (depth === 'documents') await matchSite(site.key);
  return documents;
}
