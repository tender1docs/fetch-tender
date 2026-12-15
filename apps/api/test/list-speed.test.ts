// The dashboard's lists must read about as many records as they show, however many tenders are stored.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connectDb, disconnectDb, Site, Tender } from '@tender/core';
import { buildFilter, listQuery, sortOf } from '../src/tenders';

const PAGE = 25;
const now = new Date();

beforeAll(async () => {
  const db = await connectDb(process.env.TEST_MONGO_URL ?? 'mongodb://127.0.0.1:27017/tender_test_list_speed');
  await db.dropDatabase();
  await Site.create(['a', 'b', 'c', 'd'].map((key) => ({ key, name: key, baseUrl: 'https://example.invalid/', connectorId: 'apeproc-family' })));
  // 4,000 tenders: most closed, one in ten a match, a few without a closing date.
  await Tender.insertMany(Array.from({ length: 4000 }, (_, i) => ({
    siteKey: 'abcd'[i % 4], externalId: String(i), title: `Work ${i}`, isMatch: i % 10 === 0,
    closingAt: i % 50 === 0 ? null : new Date(now.getTime() + ((i % 7) - 5) * 86_400_000 + i * 1000),
    estimatedValue: i * 100, firstSeenAt: new Date(now.getTime() - i * 60_000), lastSeenAt: now,
  })));
  await Tender.syncIndexes();
}, 60_000);
afterAll(disconnectDb);

describe('dashboard list speed', () => {
  const cases = (['yes', 'all'] as const).flatMap((matched) => ([undefined, 'state'] as const).flatMap((group) =>
    (['closing', 'newest', 'value'] as const).map((sort) => ({ matched, group, sort }))));
  it.each(cases)('reads few records for matched=$matched group=$group sort=$sort', async (options) => {
    const query = listQuery.parse({ ...options, closing: 'open' });
    const plan: any = await Tender.find(await buildFilter(query, now)).sort(sortOf(query)).limit(PAGE).explain('executionStats');
    const stats = plan.executionStats ?? plan[0]?.executionStats;
    expect(stats.nReturned).toBe(PAGE);
    expect(stats.totalDocsExamined).toBeLessThanOrEqual(200);
  });
});
