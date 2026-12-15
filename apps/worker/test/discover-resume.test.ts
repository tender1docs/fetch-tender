import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { KNOWN_SITES } from '@tender/connectors';
import { connectDb, disconnectDb, ListCheckpoint, Run, Tender } from '@tender/core';
import { discover } from '../src/discover';

const site = { ...KNOWN_SITES.find((s) => s.key === 'goa')!, requestDelayMs: 0 };
const row = (n: number) => ({
  tenderId: `2026_X_${n}`, workItemId: `w${n}`, tenderTitle: `Work ${n}`, tenderRefNo: `Ref ${n}`,
  orgDept: 'PWD||CIRCLE', publishDate: '28-Nov-2026 05:00 PM', closingDate: '10-Dec-2099 05:00 PM',
});
let asked: string[] = [];

beforeAll(async () => {
  const db = await connectDb(process.env.TEST_MONGO_URL ?? 'mongodb://127.0.0.1:27017/tender_test_resume');
  await db.dropDatabase();
  vi.stubGlobal('fetch', async (url: URL, init: RequestInit) => {
    const path = url.pathname.replace('/nggepnic_home_service/', '');
    if (path === 'home/getToken') return new Response('Server is up');
    if (path === 'activesearch/get-org-list-active') return Response.json({ dropdownList: ['A', 'B', 'C'].map((stringValue) => ({ stringValue })) });
    const { org } = JSON.parse(String(init.body));
    asked.push(org);
    return Response.json({ tendersCount: 1, frontEndLatestActiveTendersList: [row(org.charCodeAt(0))] });
  });
});
afterEach(() => { asked = []; });
afterAll(async () => { vi.unstubAllGlobals(); await disconnectDb(); });

describe('a fetch cut short', () => {
  it('keeps what it saved and continues from there on the next start', async () => {
    let checks = 0;
    await discover(site, () => ++checks > 1).catch(() => {});
    expect(asked).toEqual(['A']);
    expect(await Tender.countDocuments()).toBe(1);
    expect((await ListCheckpoint.findById('goa:current').lean())!.groups).toEqual(['A']);
    asked = [];

    await discover(site);
    expect(asked).toEqual(['B', 'C']);
    expect(await Tender.countDocuments()).toBe(3);
    // Finished, so the next day starts from the beginning.
    expect(await ListCheckpoint.countDocuments({ _id: 'goa:current' })).toBe(0);
    const run = (await Run.findOne({ siteKey: 'goa', status: 'ok' }).sort({ startedAt: -1 }).lean())!;
    expect(run.counts).toMatchObject({ resumedFromSavePoint: 1, departmentsResumed: 1, new: 2 });
    // A tender from the part saved earlier is not taken as removed from the website.
    expect(await Tender.countDocuments({ missedFetches: { $gt: 0 } })).toBe(0);
    asked = [];

    await discover(site);
    expect(asked).toEqual(['A', 'B', 'C']);
  });

  it('starts again from the beginning when the save point is from an earlier day', async () => {
    await ListCheckpoint.replaceOne({ _id: 'goa:current' }, { _id: 'goa:current', startedAt: new Date(Date.now() - 20 * 3600_000), groups: ['A', 'B'] }, { upsert: true });
    await discover(site);
    expect(asked).toEqual(['A', 'B', 'C']);
  });
});

describe('reading only new tenders', () => {
  it('is off unless asked for, then reads one page of a big department and marks nothing removed', async () => {
    await Promise.all([Tender.deleteMany({}), Run.deleteMany({}), ListCheckpoint.deleteMany({})]);
    const offsets: number[] = [];
    const usual = globalThis.fetch;
    vi.stubGlobal('fetch', async (url: URL, init: RequestInit) => {
      if (!url.pathname.endsWith('orgwise')) return usual(url, init);
      const { org, offset } = JSON.parse(String(init.body));
      if (org !== 'A') return usual(url, init);
      offsets.push(offset);
      const rows = Array.from({ length: 60 }, (_, i) => row(1000 + i)).slice(offset, offset + 50);
      return Response.json({ tendersCount: 60, frontEndLatestActiveTendersList: rows });
    });
    const newOnly = { ...site, connectorOptions: { ...site.connectorOptions, fullReadEveryDays: 7 } };
    await discover(newOnly);
    expect(offsets).toEqual([0, 50]);
    offsets.length = 0;
    await discover(newOnly);
    expect(offsets).toEqual([0]);
    expect(await Tender.countDocuments({ missedFetches: { $gt: 0 } })).toBe(0);
    expect(await Run.countDocuments({ 'counts.newOnly': 1 })).toBe(1);
    offsets.length = 0;
    await discover(site);
    expect(offsets).toEqual([0, 50]);
    vi.stubGlobal('fetch', usual);
  });
});
