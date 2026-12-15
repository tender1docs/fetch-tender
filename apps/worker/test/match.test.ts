import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connectDb, disconnectDb, KeywordSet, Relevance, Run, Site, Tender } from '@tender/core';
import { matchSite } from '../src/match';

beforeAll(async () => {
  const db = await connectDb(process.env.TEST_MONGO_URL ?? 'mongodb://127.0.0.1:27017/tender_test_match');
  await db.dropDatabase();
  await Site.create({ key: 'm', name: 'm', baseUrl: 'https://example.invalid/', connectorId: 'apeproc-family' });
  await Tender.create({
    siteKey: 'm', externalId: '1', title: 'Supply of billing software', firstSeenAt: new Date(), lastSeenAt: new Date(),
    details: { fields: [{ label: 'Type of Work', value: 'Solar plant' }], notes: [], tables: [] },
  });
});
afterAll(disconnectDb);

describe('matchSite', () => {
  it('searches only as deep as the site allows and follows keyword edits', async () => {
    await KeywordSet.create({ name: 'k', include: ['software', 'solar'] });
    const before = (await Tender.findOne().lean())!;

    await matchSite('m');
    let tender = (await Tender.findOne().lean())!;
    expect(tender.matches.map((m) => m.keyword)).toEqual(['software']);
    expect(tender.updatedAt).toEqual(before.updatedAt);

    await Site.updateOne({ key: 'm' }, { matchDepth: 'details' });
    await matchSite('m');
    tender = (await Tender.findOne().lean())!;
    expect(tender.matches.map((m) => m.keyword)).toEqual(['software', 'solar']);

    await KeywordSet.updateOne({ name: 'k' }, { exclude: ['billing'] });
    await matchSite('m');
    expect((await Tender.findOne().lean())!.isMatch).toBe(false);
  });

  it('on the daily run checks only tenders that are new, changed or newly answered by the AI', async () => {
    await Promise.all([Tender.deleteMany({}), Run.deleteMany({}), KeywordSet.deleteMany({})]);
    await KeywordSet.create({ name: 'pumps', include: ['pump'] });
    const old = new Date(Date.now() - 86400_000);
    const make = (externalId: string, title: string) => Tender.create({ siteKey: 'm', externalId, title, firstSeenAt: old, lastSeenAt: old });
    const [untouched, changed, answered] = await Promise.all([make('a', 'Pump A'), make('b', 'Road B'), make('c', 'Road C')]);
    await matchSite('m', true);
    const first = (await Run.findOne({ stage: 'match' }).sort({ startedAt: -1 }).lean())!;
    expect(first.counts).toMatchObject({ checked: 3, matched: 1 });
    expect(first.counts).not.toHaveProperty('onlyChanged');

    await new Promise((r) => setTimeout(r, 5));
    await Tender.updateOne({ _id: changed._id }, { title: 'Pump B', contentChangedAt: new Date() });
    await Relevance.create({ tenderId: answered._id, siteKey: 'm', keyword: 'pumps', related: true, checkedAt: new Date() });
    await Tender.create({ siteKey: 'm', externalId: 'd', title: 'Pump D', firstSeenAt: new Date(), lastSeenAt: new Date() });
    await matchSite('m', true);
    const second = (await Run.findOne({ stage: 'match' }).sort({ startedAt: -1 }).lean())!;
    expect(second.counts).toMatchObject({ onlyChanged: 1, checked: 3, matched: 3 });
    const matched = (await Tender.find({ isMatch: true }).select('externalId').lean()).map((t) => t.externalId).sort();
    expect(matched).toEqual(['a', 'b', 'c', 'd']);
    expect(untouched).toBeTruthy();

    // A keyword edit means every tender is checked again.
    await new Promise((r) => setTimeout(r, 5));
    await KeywordSet.updateOne({ name: 'pumps' }, { include: ['road'] });
    await matchSite('m', true);
    const third = (await Run.findOne({ stage: 'match' }).sort({ startedAt: -1 }).lean())!;
    expect(third.counts).toMatchObject({ checked: 4 });
    expect(third.counts).not.toHaveProperty('onlyChanged');
  });
});
