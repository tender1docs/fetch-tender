import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Listing } from '@tender/connectors';
import { connectDb, disconnectDb, Tender, TenderChange } from '@tender/core';
import { saveListings } from '../src/discover';

const listing: Listing = {
  externalId: '1', listType: 'current', title: 'Road work', department: 'R&B', category: 'WORKS', noticeNumber: 'N1',
  estimatedValue: 100, estimatedValueRaw: '100', publishedAt: null, bidStartAt: null,
  closingAt: new Date('2026-12-01T10:00:00Z'), sourceRef: null, rawRow: [],
};

beforeAll(async () => {
  const db = await connectDb(process.env.TEST_MONGO_URL ?? 'mongodb://127.0.0.1:27017/tender_test');
  await db.dropDatabase();
  await Promise.all([Tender.init(), TenderChange.init()]);
});
beforeEach(async () => { await Promise.all([Tender.deleteMany({}), TenderChange.deleteMany({})]); });
afterAll(disconnectDb);

describe('saving a daily fetch', () => {
  it('leaves timestamps alone when nothing changed', async () => {
    await saveListings('x', [listing], new Date('2026-11-01'));
    const before = (await Tender.findOne().lean())!;
    expect(await saveListings('x', [listing], new Date('2026-11-02'))).toEqual({ new: 0, changed: 0, unchanged: 1 });
    const after = (await Tender.findOne().lean())!;
    expect(after.updatedAt).toEqual(before.updatedAt);
    expect(after.createdAt).toEqual(before.createdAt);
    expect(after.firstSeenAt).toEqual(before.firstSeenAt);
    expect(after.lastSeenAt).toEqual(new Date('2026-11-02'));
    expect(await TenderChange.countDocuments()).toBe(0);
  });
  it('does not report a tender opening for bids as a change, but fetches it again', async () => {
    await saveListings('x', [{ ...listing, listType: 'upcoming' }], new Date('2026-11-01'));
    await Tender.updateOne({}, { documentsFetchedAt: new Date() });
    expect(await saveListings('x', [listing], new Date('2026-11-02'))).toMatchObject({ changed: 0, unchanged: 1 });
    const after = (await Tender.findOne().lean())!;
    expect(after.listType).toBe('current');
    expect(after.documentsFetchedAt).toBeUndefined();
    expect(after.contentChangedAt).toBeUndefined();
    expect(await TenderChange.countDocuments()).toBe(0);
  });
  it('keeps the old values when budget or closing date move', async () => {
    await saveListings('x', [listing], new Date('2026-11-01'));
    const moved = { ...listing, estimatedValue: 250, estimatedValueRaw: '250', closingAt: new Date('2026-12-15T10:00:00Z') };
    expect(await saveListings('x', [moved], new Date('2026-11-02'))).toMatchObject({ changed: 1 });
    const [change] = await TenderChange.find().lean();
    expect(change!.fields.map((f) => f.field)).toEqual(['estimatedValueRaw', 'closingAt']);
    expect(change!.fields[0]).toMatchObject({ from: '100', to: '250' });
    expect((await Tender.findOne().lean())!.firstSeenAt).toEqual(new Date('2026-11-01'));
  });
  it('counts a tender that arrives twice in one batch once', async () => {
    expect(await saveListings('x', [listing, { ...listing }, { ...listing, externalId: '2' }], new Date('2026-11-01'))).toEqual({ new: 2, changed: 0, unchanged: 0 });
    expect(await Tender.countDocuments()).toBe(2);
  });
  it('records a deadline extension but does not fetch the page and files again', async () => {
    await saveListings('x', [listing], new Date('2026-11-01'));
    const fetched = new Date('2026-11-01T12:00:00Z');
    await Tender.updateOne({}, { detailsFetchedAt: fetched, documentsFetchedAt: fetched });
    const extended = { ...listing, closingAt: new Date('2026-12-20T10:00:00Z') };
    expect(await saveListings('x', [extended], new Date('2026-11-02'))).toMatchObject({ changed: 1 });
    const after = (await Tender.findOne().lean())!;
    expect(after.closingAt).toEqual(extended.closingAt);
    expect(after.documentsFetchedAt).toEqual(fetched);
    expect(after.detailsFetchedAt).toEqual(fetched);
    expect((await TenderChange.findOne().lean())!.fields.map((f) => f.field)).toEqual(['closingAt']);
  });
  it('ignores a budget that moved by paise, and keeps the stored figure', async () => {
    const valued = { ...listing, estimatedValue: 847004.07, estimatedValueRaw: '847004.07' };
    await saveListings('x', [valued], new Date('2026-11-01'));
    const fetched = new Date('2026-11-01T12:00:00Z');
    await Tender.updateOne({}, { documentsFetchedAt: fetched });
    for (const day of [2, 3]) {
      const paise = { ...valued, estimatedValue: 847004.08 - day / 1000, estimatedValueRaw: String(847004.08 - day / 1000) };
      expect(await saveListings('x', [paise], new Date(`2026-11-0${day}`))).toMatchObject({ changed: 0, unchanged: 1 });
    }
    const after = (await Tender.findOne().lean())!;
    expect(after.estimatedValueRaw).toBe('847004.07');
    expect(after.documentsFetchedAt).toEqual(fetched);
    expect(await TenderChange.countDocuments()).toBe(0);
    // A real change of a rupee or more is still a change.
    expect(await saveListings('x', [{ ...valued, estimatedValue: 847010, estimatedValueRaw: '847010' }], new Date('2026-11-04'))).toMatchObject({ changed: 1 });
  });
});
