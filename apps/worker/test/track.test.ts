import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { ConnectorSession, TenderDetails } from '@tender/connectors';
import { config, connectDb, disconnectDb, Run, Tender, TenderChange, TenderDocument, TenderStatus } from '@tender/core';
import { checkTender, prepareTracking, track } from '../src/enrich';
import type { RunLog } from '../src/runs';

let storage = '';
beforeAll(async () => {
  storage = await mkdtemp(join(tmpdir(), 'track-'));
  config.STORAGE_DIR = storage;
  const db = await connectDb(process.env.TEST_MONGO_URL ?? 'mongodb://127.0.0.1:27017/tender_test_track');
  await db.dropDatabase();
  await TenderDocument.init();
});
beforeEach(async () => { await Promise.all([Tender.deleteMany({}), TenderChange.deleteMany({}), TenderDocument.deleteMany({})]); });
afterAll(async () => { await disconnectDb(); await rm(storage, { recursive: true, force: true }); });

interface Site { fee: string; closing: string; files: Record<string, [string, string]>; broken?: string; rows?: string[][] }
const start: Site = { fee: '1000', closing: '01/12/2026', files: { '1': ['terms.txt', 'terms v1'], '2': ['boq.txt', 'quantities'] } };

const sessionFor = (site: Site): ConnectorSession => ({
  list: async () => [],
  details: async () => ({
    fields: [{ section: 'Fees', label: 'Tender fee', value: site.fee }, { section: 'Dates', label: 'Closing', value: site.closing }],
    tables: [{ section: 'Required', headers: ['S.No', 'Document Name'], rows: site.rows ?? [['1', 'PAN'], ['2', 'GST']] }],
    notes: [], facts: {},
  }) as TenderDetails,
  documents: async () => Object.entries(site.files).map(([id, [fileName]]) => ({ externalDocId: id, fileName, description: '', sizeText: '', download: {} })),
  download: async (ref) => {
    if (site.broken === ref.externalDocId) throw new Error('timed out');
    return Buffer.from(site.files[ref.externalDocId]![1]);
  },
});

async function check(site: Site) {
  const counts: Record<string, number> = {};
  const errors: string[] = [];
  const log: RunLog = { counts, add: (k, by = 1) => { counts[k] = (counts[k] ?? 0) + by; }, error: (m) => { errors.push(m); } };
  const tender = await Tender.findOne().lean();
  await checkTender(sessionFor(site), tender, log).catch((e) => errors.push(e.message));
  return { counts, errors };
}
const create = () => Tender.create({ siteKey: 't', externalId: '1', isMatch: true, firstSeenAt: new Date(), lastSeenAt: new Date() });
const history = async () => (await TenderChange.find().sort({ detectedAt: 1, _id: 1 }).lean())
  .flatMap((c) => c.fields.map((f) => [f.field, f.from, f.to]));

describe('daily change check', () => {
  it('leaves files alone when a person must type a code, and keeps what they downloaded', async () => {
    await create();
    const tender = await Tender.findOne().lean();
    await TenderDocument.create({ tenderId: tender!._id, externalDocId: 'boq', innerPath: 'boq.xls', fileName: 'boq.xls' });
    const log: RunLog = { counts: {}, add: () => {}, error: (m) => { throw new Error(m); } };
    const session = { ...sessionFor(start), manualFiles: true, documents: async () => { throw new Error('must not be asked'); } };
    await checkTender(session, tender, log);
    await checkTender(session, await Tender.findOne().lean(), log);
    expect(await TenderDocument.countDocuments({ removedAt: null })).toBe(1);
    expect(await history()).toEqual([]);
  });

  it('records nothing on the first copy or when nothing moved, and leaves "last updated" alone', async () => {
    await create();
    await check(start);
    const first = await Tender.findOne().lean();
    await check({ ...start, rows: [['1', 'GST'], ['2', 'PAN']] }); // same rows, other order
    const second = await Tender.findOne().lean();
    expect(await history()).toEqual([]);
    expect(second!.updatedAt).toEqual(first!.updatedAt);
    expect(second!.checkedAt!.getTime()).toBeGreaterThan(first!.checkedAt!.getTime());
    expect(second!.contentChangedAt).toBeUndefined();
  });

  it('records changed values on the tender page with old and new', async () => {
    await create();
    await check(start);
    const { counts } = await check({ ...start, fee: '2000', closing: '08/12/2026' });
    expect(await history()).toEqual([
      ['details: Fees / Tender fee', '1000', '2000'],
      ['details: Dates / Closing', '01/12/2026', '08/12/2026'],
    ]);
    expect(counts).toMatchObject({ changes: 2, changedTenders: 1 });
    expect((await Tender.findOne().lean())!.contentChangedAt).toBeInstanceOf(Date);
  });

  it('records added, replaced and removed files, and keeps removed copies', async () => {
    await create();
    await check(start);
    await check({ ...start, files: { '1': ['terms.txt', 'terms v2'], '3': ['corrigendum.txt', 'new date'] } });
    const changes = await history();
    expect(changes.map(([field, from, to]) => [field, !!from, !!to])).toEqual([
      ['document: terms.txt', true, true],
      ['document: corrigendum.txt', false, true],
      ['document: boq.txt', true, false],
    ]);
    expect(await TenderDocument.countDocuments({ removedAt: null })).toBe(2);
    expect(await TenderDocument.countDocuments({ removedAt: { $ne: null } })).toBe(1);
  });

  it('is not fooled by the same file coming back under a new number', async () => {
    await create();
    await check(start);
    await check({ ...start, files: { '7': ['terms.txt', 'terms v1'], '8': ['boq.txt', 'quantities'] } });
    expect(await history()).toEqual([]);
    expect(await TenderDocument.countDocuments({ removedAt: null })).toBe(2);
  });

  it('treats a re-upload under a new number with new content as one replacement', async () => {
    await create();
    await check(start);
    await check({ ...start, files: { '9': ['terms.txt', 'terms v2'], '2': start.files['2']! } });
    const changes = await history();
    expect(changes).toHaveLength(1);
    expect(changes[0]![1]).toBeTruthy();
    expect(changes[0]![2]).toBeTruthy();
  });

  it('changes nothing and reports it when a download fails, then catches the change next time', async () => {
    await create();
    await check(start);
    const before = await Tender.findOne().lean();
    const next = { ...start, files: { '1': ['terms.txt', 'terms v2'] as [string, string], '2': start.files['2']! } };
    const failed = await check({ ...next, broken: '2' });
    expect(failed.errors.join()).toContain('timed out');
    expect(await history()).toEqual([]);
    expect((await Tender.findOne().lean())!.checkedAt).toEqual(before!.checkedAt);
    await check(next);
    expect(await history()).toHaveLength(1);
  });

  it('keeps the saved copy when the site returns no files', async () => {
    await create();
    await check(start);
    const result = await check({ ...start, files: {} });
    expect(result.errors.join()).toContain('no files at all');
    expect(await TenderDocument.countDocuments({ removedAt: null })).toBe(2);
  });

  it('uses downloads made before tracking existed as the first copy', async () => {
    await create();
    await check(start);
    await Tender.collection.updateMany({}, { $unset: { documentsBaselineAt: '', checkedAt: '' } });
    await prepareTracking();
    await Tender.updateMany({}, { $unset: { documentsFetchedAt: 1 } }); // what a changed list row does
    await check({ ...start, files: { ...start.files, '3': ['corrigendum.txt', 'new date'] } });
    expect(await history()).toHaveLength(1);
  });
});

describe('which tenders stay tracked', () => {
  it('checks only shortlisted tenders, after closing too, until the team records a result', async () => {
    const hour = 3600_000;
    const ago = (n: number) => new Date(Date.now() - n * hour);
    const make = (externalId: string, more: object) => Tender.create({
      siteKey: 't', externalId, isMatch: true, firstSeenAt: ago(100), lastSeenAt: ago(1),
      // No page link, so the check is chosen but nothing is fetched.
      sourceRef: { indentId: '1' }, ...more,
    });
    await Promise.all([TenderStatus.deleteMany({}), Run.deleteMany({})]);
    const awaiting = await make('closed-awaiting', { closingAt: ago(48), matchedAt: ago(72) });
    const done = await make('closed-with-result', { closingAt: ago(48), matchedAt: ago(72) });
    await make('matched-not-shortlisted', { closingAt: ago(48), matchedAt: ago(72) });
    await TenderStatus.create([
      { tenderId: awaiting._id, shortlisted: true },
      { tenderId: done._id, shortlisted: true, result: { outcome: 'lost' } },
    ]);
    // The unknown connector address fails, which is enough to see which tenders were tried.
    const run = await track({ key: 't', baseUrl: 'https://example.invalid/', connectorId: 'apeproc-family', requestDelayMs: 0, connectorOptions: { columns: ['externalId', 'actions'] } });
    expect(run.errorMessages.map((m) => /tender (\S+):/.exec(m)?.[1])).toEqual(['closed-awaiting']);
    expect((await Tender.findOne({ externalId: 'closed-awaiting' }).lean())!.trackTriedAt).toBeInstanceOf(Date);
  }, 30_000);
});

describe('cleared copies', () => {
  it('are not written back when the daily check sees the same files again', async () => {
    await create();
    await check(start);
    const docs = await TenderDocument.find().lean();
    for (const d of docs) await rm(join(storage, d.storagePath!), { force: true });
    await TenderDocument.updateMany({}, { storagePath: null, clearedAt: new Date() });
    await check(start);
    for (const d of docs) await expect(stat(join(storage, d.storagePath!))).rejects.toThrow();
    expect(await history()).toEqual([]);
  });
});

