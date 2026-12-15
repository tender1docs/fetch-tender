// GeM goes through the same daily steps as the other websites. A stand-in answers instead of the real site.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { KNOWN_SITES } from '@tender/connectors';
import { config, connectDb, disconnectDb, KeywordSet, Site, Tender, TenderChange, TenderDocument, TenderStatus } from '@tender/core';
import { discover } from '../src/discover';
import { enrich, track } from '../src/enrich';
import { matchSite } from '../src/match';

const bid = (id: number, item: string, closes = '2099-01-10T13:00:00Z') => ({
  b_id: [id], b_bid_number: [`GEM/2099/B/${id}`], b_category_name: [item], b_total_quantity: [5], b_bid_type: [1], b_eval_type: [0],
  ba_official_details_deptName: ['Food Department'], final_start_date_sort: ['2098-12-01T10:00:00Z'], final_end_date_sort: [closes],
});

let closes = '2099-01-10T13:00:00Z';
const searched: string[] = [];
const standIn = async (url: URL, init: RequestInit) => {
  if (url.pathname === '/all-bids') return new Response("data: {'csrf_bd_gem_nk': 'abc123'}");
  if (url.pathname.startsWith('/showbidDocument/')) return new Response('%PDF-1.4 stand-in');
  const sent = JSON.parse(new URLSearchParams(init.body as string).get('payload')!);
  searched.push(`${sent.param.searchBid}:${sent.page}`);
  // "rice" finds two bids over two pages; one of them is also found by "dal".
  const docs = sent.param.searchBid === 'rice'
    ? [sent.page === 1 ? bid(1, 'Basmati Rice', closes) : bid(2, 'Rice Cooker')]
    : [bid(1, 'Basmati Rice', closes)];
  return new Response(JSON.stringify({ code: 200, response: { response: { numFound: sent.param.searchBid === 'rice' ? 2 : 1, docs } } }));
};

const site = { ...KNOWN_SITES.find((s) => s.key === 'gem')!, requestDelayMs: 0 };
let storage = '';
beforeAll(async () => {
  vi.stubGlobal('fetch', standIn);
  storage = await mkdtemp(join(tmpdir(), 'gem-'));
  // Never the real file storage or Drive named in .env.
  Object.assign(config, { STORAGE_DIR: storage, DRIVE_ENABLED: 'false', DRIVE_CREDENTIALS_FILE: '', DRIVE_FOLDER_ID: '' });
  const db = await connectDb(process.env.TEST_MONGO_URL ?? 'mongodb://127.0.0.1:27017/tender_test_gem');
  await db.dropDatabase();
  await Promise.all([Tender.init(), TenderDocument.init()]);
  await Site.create(site);
  await KeywordSet.create({ name: 'food', include: ['rice', 'dal'], exclude: ['cooker'] });
});
afterAll(async () => { vi.unstubAllGlobals(); await disconnectDb(); await rm(storage, { recursive: true, force: true }); });

describe('GeM through the daily steps', () => {
  it('fetches, matches, downloads and tracks like the other websites', async () => {
    const first = await discover(site);
    expect(first.errorMessages).toEqual([]);
    expect(searched).toEqual(['rice:1', 'rice:2', 'dal:1']);
    expect(await Tender.countDocuments()).toBe(2); // a bid found twice is saved once

    await matchSite('gem');
    expect((await Tender.find({ isMatch: true }).lean()).map((t) => t.title)).toEqual(['Basmati Rice']);

    await enrich(site);
    const matched = (await Tender.findOne({ isMatch: true }).lean())!;
    expect(matched.detailsFetchedAt).toBeTruthy();
    expect(matched.documentsFetchedAt).toBeTruthy();
    expect(await TenderDocument.countDocuments({ tenderId: matched._id })).toBe(1);

    // The buyer moves the closing date of a shortlisted bid.
    await TenderStatus.create({ tenderId: matched._id, shortlisted: true });
    closes = '2099-01-20T13:00:00Z';
    await discover(site);
    expect((await TenderChange.find({ tenderId: matched._id }).lean()).flatMap((c) => c.fields.map((f) => f.field))).toContain('closingAt');
    const checked = await track(site, new Date());
    expect(checked.errorMessages).toEqual([]);
    expect(checked.counts).toMatchObject({ checked: 1 });
  }, 30_000);
});
