// Clears downloaded files nobody is keeping, once their tender has closed. Interested and bid tenders keep theirs.
// The file record and its text stay in the database; only the stored copy is removed.
import { config, Extraction, getSettings, Notification, Relevance, Tender, TenderChange, TenderDocument, TenderStatus, Run } from '@tender/core';
import { fileStore } from '@tender/docs';
import { withRun } from './runs';

const KEEP = ['interested', 'applied'] as const;
const DAY = 86_400_000;
/** Tenders are only deleted automatically when a backup this recent succeeded. */
const BACKUP_FRESH_MS = 36 * 3600_000;

export async function clearFiles(now = new Date()) {
  const { clearFilesEnabled, clearFilesDaysAfterClose: days } = await getSettings();
  // Deleting is off until someone switches it on in Settings.
  if (!clearFilesEnabled) return 0;
  const cutoff = new Date(now.getTime() - days * DAY);
  const keptRows = await TenderStatus.find({ status: { $in: [...KEEP] } }).select('tenderId').lean();
  const kept = new Set(keptRows.map((r) => String(r.tenderId)));
  const closedRows = await Tender.find({ closingAt: { $lt: cutoff } }).select('_id').lean();
  const closed = closedRows.map((t) => t._id).filter((id) => !kept.has(String(id)));
  const files = await TenderDocument.find({ tenderId: { $in: closed }, storagePath: { $ne: null } }).select('storagePath').lean();
  const clearing = files.map((f) => f._id);
  const store = fileStore(config);
  let cleared = 0;
  for (const file of files) {
    // Identical files are stored once, so the copy stays while any record outside this clean-up still uses it.
    const shared = await TenderDocument.exists({ storagePath: file.storagePath, _id: { $nin: clearing } });
    if (!shared) {
      try {
        await store.remove(file.storagePath!);
      } catch {
        // The record is left as it is, so the next run tries again.
        continue;
      }
    }
    await TenderDocument.updateOne({ _id: file._id }, { $set: { storagePath: null, clearedAt: now } }, { timestamps: false });
    cleared++;
  }
  return cleared;
}

/** The moment before which a tender must have closed to be deleted. */
export function deleteCutoff(months: number, now = new Date()) {
  const cutoff = new Date(now);
  cutoff.setMonth(cutoff.getMonth() - months);
  return cutoff;
}

/**
 * Deletes tenders that closed long ago, with everything saved about them. Tenders that matched a keyword, shortlisted
 * tenders and those marked interested or bid submitted are kept. A tender without a closing date is never deleted.
 * With `dryRun`, nothing is deleted and only the count is returned.
 */
export async function deleteOldTenders(options: { now?: Date; dryRun?: boolean; force?: boolean } = {}) {
  const now = options.now ?? new Date();
  const settings = await getSettings();
  // Deleting is off until someone switches it on in Settings. A preview always works.
  if (!settings.deleteTendersEnabled && !options.dryRun && !options.force) return { tenders: 0, files: 0, cutoff: null };
  if (!options.dryRun && !options.force && !(await Run.exists({ stage: 'backup', status: 'ok', startedAt: { $gt: new Date(now.getTime() - BACKUP_FRESH_MS) } }))) {
    return { tenders: 0, files: 0, cutoff: null, waitingForBackup: true };
  }
  const cutoff = deleteCutoff(settings.deleteTendersMonthsAfterClose, now);
  const kept = await TenderStatus.find({ $or: [{ shortlisted: true }, { status: { $in: [...KEEP] } }] }).distinct('tenderId');
  const filter = { closingAt: { $ne: null, $lt: cutoff }, _id: { $nin: kept }, isMatch: { $ne: true } };
  if (options.dryRun) {
    const ids = await Tender.find(filter).distinct('_id');
    return { tenders: ids.length, files: await TenderDocument.countDocuments({ tenderId: { $in: ids } }), cutoff };
  }
  const store = fileStore(config);
  let tenders = 0, files = 0;
  // In batches, so a very large first clean-up does not hold everything in memory.
  for (;;) {
    const ids = await Tender.find(filter).limit(500).distinct('_id');
    if (!ids.length) break;
    const docs = await TenderDocument.find({ tenderId: { $in: ids } }).select('storagePath').lean();
    const leaving = docs.map((d) => d._id);
    const removedPaths = new Set<string>();
    for (const doc of docs) {
      if (!doc.storagePath || removedPaths.has(doc.storagePath)) continue;
      // Identical files are stored once; the copy stays while a tender we keep still uses it.
      if (await TenderDocument.exists({ storagePath: doc.storagePath, _id: { $nin: leaving } })) continue;
      try {
        await store.remove(doc.storagePath);
        removedPaths.add(doc.storagePath);
      } catch {
        // A file that cannot be removed now stays behind; its tender is still deleted.
      }
    }
    const byTender = { tenderId: { $in: ids } };
    await Promise.all([
      TenderDocument.deleteMany(byTender), Extraction.deleteMany(byTender), TenderChange.deleteMany(byTender),
      Relevance.deleteMany(byTender), Notification.deleteMany(byTender), TenderStatus.deleteMany(byTender),
    ]);
    await Tender.deleteMany({ _id: { $in: ids } });
    tenders += ids.length;
    files += docs.length;
  }
  return { tenders, files, cutoff };
}

export async function cleanup(siteKey: string) {
  return withRun(siteKey, 'cleanup', async (log) => {
    const cleared = await clearFiles();
    if (cleared) log.add('cleared', cleared);
    const deleted = await deleteOldTenders();
    if (deleted.tenders) log.add('deletedTenders', deleted.tenders);
    if ('waitingForBackup' in deleted) log.error('old tenders were not deleted: there is no backup from the last 36 hours');
  });
}
