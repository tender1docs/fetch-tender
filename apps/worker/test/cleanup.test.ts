import { mkdtemp, rm, writeFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { config, connectDb, disconnectDb, Settings, Tender, TenderDocument, TenderStatus } from '@tender/core';
import { clearFiles } from '../src/cleanup';

const DAY = 86_400_000;
let root = '';
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'clear-'));
  config.STORAGE_DIR = root;
  const db = await connectDb(process.env.TEST_MONGO_URL ?? 'mongodb://127.0.0.1:27017/tender_test_cleanup');
  await db.dropDatabase();
  await Settings.create({ _id: 'app', clearFilesEnabled: true, clearFilesDaysAfterClose: 0 });
});
beforeEach(async () => {
  await Promise.all([Tender.deleteMany({}), TenderDocument.deleteMany({}), TenderStatus.deleteMany({})]);
});
afterAll(async () => { await disconnectDb(); await rm(root, { recursive: true, force: true }); });

async function fileFor(tenderId: unknown, name: string, closingAt: Date, status?: string) {
  const path = `ab/${name}`;
  await (await import('node:fs/promises')).mkdir(join(root, 'ab'), { recursive: true });
  await writeFile(join(root, path), 'x');
  const tender = await Tender.create({ siteKey: 's', externalId: name, firstSeenAt: new Date(), lastSeenAt: new Date(), closingAt, isMatch: true });
  if (status) await TenderStatus.create({ tenderId: tender._id, status });
  const doc = await TenderDocument.create({ tenderId: tender._id, externalDocId: name, innerPath: '', fileName: name, storagePath: path, sha256: name });
  return { path: join(root, path), doc, tender };
}

const gone = async (path: string) => !(await stat(path).catch(() => null));

describe('clearing files nobody is keeping', () => {
  it('clears closed tenders, keeps interested and bid ones, and leaves open ones alone', async () => {
    const now = new Date();
    const closed = await fileFor(null, 'closed.pdf', new Date(now.getTime() - 2 * DAY));
    const interested = await fileFor(null, 'kept.pdf', new Date(now.getTime() - 2 * DAY), 'interested');
    const applied = await fileFor(null, 'bid.pdf', new Date(now.getTime() - 2 * DAY), 'applied');
    const open = await fileFor(null, 'open.pdf', new Date(now.getTime() + 2 * DAY));
    expect(await clearFiles(now)).toBe(1);
    expect(await gone(closed.path)).toBe(true);
    expect(await gone(interested.path)).toBe(false);
    expect(await gone(applied.path)).toBe(false);
    expect(await gone(open.path)).toBe(false);
    const after = await TenderDocument.findById(closed.doc._id).lean();
    expect(after).toMatchObject({ storagePath: null });
    expect(after!.clearedAt).toBeInstanceOf(Date);
    expect(after!.text).toBeUndefined();
  });

  it('waits the number of days set in settings after closing', async () => {
    await Settings.updateOne({ _id: 'app' }, { clearFilesDaysAfterClose: 30 });
    const now = new Date();
    const recent = await fileFor(null, 'recent.pdf', new Date(now.getTime() - 10 * DAY));
    expect(await clearFiles(now)).toBe(0);
    expect(await gone(recent.path)).toBe(false);
    await Settings.updateOne({ _id: 'app' }, { clearFilesDaysAfterClose: 0 });
  });

  it('deletes nothing until clearing is switched on', async () => {
    await Settings.updateOne({ _id: 'app' }, { clearFilesEnabled: false });
    const old = await fileFor(null, 'off.pdf', new Date(Date.now() - 99 * DAY));
    expect(await clearFiles()).toBe(0);
    expect(await gone(old.path)).toBe(false);
    await Settings.updateOne({ _id: 'app' }, { clearFilesEnabled: true });
  });

  it('keeps a copy that an interested tender shares with a closed one', async () => {
    const past = new Date(Date.now() - 2 * DAY);
    const kept = await fileFor(null, 'same.pdf', past, 'interested');
    const other = await Tender.create({ siteKey: 's', externalId: 'other', firstSeenAt: new Date(), lastSeenAt: new Date(), closingAt: past });
    const copy = await TenderDocument.create({ tenderId: other._id, externalDocId: '1', innerPath: '', fileName: 'same.pdf', storagePath: 'ab/same.pdf' });
    expect(await clearFiles()).toBe(1);
    expect(await gone(kept.path)).toBe(false);
    expect((await TenderDocument.findById(kept.doc._id).lean())!.storagePath).toBe('ab/same.pdf');
    expect((await TenderDocument.findById(copy._id).lean())!.storagePath).toBeNull();
  });
});

describe('deleting old tenders', () => {
  const MONTH = 31 * DAY;
  it('deletes tenders closed more than 3 months ago with everything saved, and keeps shortlisted, interested and bid ones', async () => {
    const { deleteOldTenders } = await import('../src/cleanup');
    const { Extraction, Notification, TenderChange } = await import('@tender/core');
    const now = new Date();
    const old = await fileFor(null, 'old.pdf', new Date(now.getTime() - 4 * MONTH));
    const shortlisted = await fileFor(null, 'short.pdf', new Date(now.getTime() - 4 * MONTH));
    await TenderStatus.create({ tenderId: shortlisted.tender._id, shortlisted: true });
    const applied = await fileFor(null, 'applied.pdf', new Date(now.getTime() - 4 * MONTH), 'applied');
    const recent = await fileFor(null, 'recent.pdf', new Date(now.getTime() - 2 * MONTH));
    // The helper makes matched tenders; only this one should still be matched.
    await Tender.updateMany({}, { isMatch: false });
    const matched = await fileFor(null, 'matched.pdf', new Date(now.getTime() - 4 * MONTH));
    await Tender.create({ siteKey: 's', externalId: 'undated', firstSeenAt: new Date(0), lastSeenAt: new Date(0), closingAt: null });
    await Extraction.create({ tenderId: old.tender._id, result: {} });
    await TenderChange.create({ tenderId: old.tender._id, detectedAt: now, fields: [] });
    await Notification.create({ tenderId: old.tender._id, kind: 'new' });

    // Off until switched on, but a preview always counts.
    await Settings.updateOne({ _id: 'app' }, { deleteTendersEnabled: false });
    expect((await deleteOldTenders()).tenders).toBe(0);
    expect((await deleteOldTenders({ dryRun: true })).tenders).toBe(1);
    expect(await Tender.countDocuments()).toBe(6);

    await Settings.updateOne({ _id: 'app' }, { deleteTendersEnabled: true, deleteTendersMonthsAfterClose: 3 });
    // Nothing is deleted while there is no recent backup.
    const { Run } = await import('@tender/core');
    await Run.deleteMany({});
    await Run.create({ siteKey: 'all', stage: 'backup', status: 'ok', startedAt: new Date(now.getTime() - 3 * DAY) });
    expect(await deleteOldTenders()).toMatchObject({ tenders: 0, waitingForBackup: true });
    await Run.create({ siteKey: 'all', stage: 'backup', status: 'ok', startedAt: new Date() });
    expect((await deleteOldTenders()).tenders).toBe(1);
    expect(await gone(old.path)).toBe(true);
    expect(await Tender.exists({ _id: old.tender._id })).toBeNull();
    for (const model of [TenderDocument, Extraction, TenderChange, Notification] as any[]) {
      expect(await model.countDocuments({ tenderId: old.tender._id })).toBe(0);
    }
    for (const kept of [shortlisted, applied, matched, recent]) {
      expect(await gone(kept.path)).toBe(false);
      expect(await Tender.exists({ _id: kept.tender._id })).not.toBeNull();
    }
    expect(await Tender.exists({ externalId: 'undated' })).not.toBeNull();
  });
});
