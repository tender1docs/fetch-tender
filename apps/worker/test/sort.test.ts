import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { SiteConfig } from '@tender/connectors';
import { connectDb, disconnectDb, Extraction, KeywordSet, Notification, Relevance, Run, Settings, Site, Tender, TenderChange, TenderStatus } from '@tender/core';
import type { LlmProvider, LlmRequest } from '@tender/llm';
import { announce } from '../src/announce';
import { markMissing } from '../src/discover';
import { extractSite } from '../src/extract';
import { matchSite } from '../src/match';
import { sortSite } from '../src/sort';

const site = { key: 'x', baseUrl: 'https://example.invalid/', connectorId: 'apeproc-family' } as SiteConfig;
const DAY = 86_400_000;

beforeAll(async () => {
  const db = await connectDb(process.env.TEST_MONGO_URL ?? 'mongodb://127.0.0.1:27017/tender_test_sort');
  await db.dropDatabase();
  await Relevance.init();
  await Site.create({ ...site, name: 'x' });
});
beforeEach(async () => {
  await Promise.all([Tender, Relevance, KeywordSet, Run, Extraction, TenderChange, Notification].map((m: any) => m.deleteMany({})));
  await KeywordSet.create({ name: 'k', include: ['food'], exclude: ['vehicle'] });
  // The AI is switched on with a budget here, so these tests can reach it.
  await Settings.updateOne({ _id: 'app' }, { aiMonthlyBudgetRupees: 1000 }, { upsert: true });
});
afterAll(disconnectDb);

const add = (externalId: string, title: string, more: object = {}) => Tender.create({
  siteKey: 'x', externalId, title, department: 'Dept', firstSeenAt: new Date(), lastSeenAt: new Date(), closingAt: new Date(Date.now() + 5 * DAY), ...more,
});

/** Stands in for the AI: calls related every line that mentions rice. */
function fakeAi(mode: 'ok' | 'bad' | 'down' = 'ok') {
  const asked: string[] = [];
  const provider: LlmProvider = {
    name: 'fake', model: 'fake-1', capabilities: { fileInput: false, maxInlineFileBytes: 0 },
    async generateJson({ parts }: LlmRequest) {
      const lines = (parts[0] as { text: string }).text.split('\n').slice(2);
      asked.push(...lines);
      if (mode === 'down') throw new Error('service unavailable');
      const usage = { inputTokens: 10, outputTokens: 2 };
      if (mode === 'bad') return { json: 'not json', usage };
      return { json: JSON.stringify({ related: lines.flatMap((l, i) => (/rice/i.test(l) ? [i + 1] : [])) }), usage };
    },
  };
  return { provider, asked };
}
const matched = async () => (await Tender.find({ isMatch: true }).sort({ externalId: 1 }).lean()).map((t) => t.externalId);

describe('AI sorting', () => {
  it('asks about each tender once, and again only when its headline changes', async () => {
    await add('1', 'Supply of rice');
    await add('2', 'Road work');
    await add('3', 'Hire of vehicle for food'); // excluded, so never asked
    await add('4', 'Closed rice supply', { closingAt: new Date(Date.now() - DAY) });
    const first = fakeAi();
    await sortSite(site, first.provider, 100);
    expect(first.asked).toHaveLength(2);

    const again = fakeAi();
    await sortSite(site, again.provider, 100);
    expect(again.asked).toEqual([]);

    await add('5', 'New tender');
    await Tender.updateOne({ externalId: '2' }, { title: 'Road work and rice' });
    const later = fakeAi();
    await sortSite(site, later.provider, 100);
    expect(later.asked.map((l) => l.replace(/^\d+\. /, ''))).toEqual(['Road work and rice | Dept', 'New tender | Dept']);
  });

  it('stays within the limit and carries on next time', async () => {
    for (const n of ['1', '2', '3']) await add(n, `Tender ${n}`);
    const ai = fakeAi();
    const run = await sortSite(site, ai.provider, 2);
    expect(run.counts).toMatchObject({ sorted: 2, waiting: 1 });
    await sortSite(site, ai.provider, 2);
    expect(ai.asked).toHaveLength(3);
  });

  it('stops paying after three unusable answers, but not because of an outage', async () => {
    await add('1', 'Supply of rice');
    for (let i = 0; i < 4; i++) await sortSite(site, fakeAi('down').provider, 100);
    const bad = fakeAi('bad');
    for (let i = 0; i < 5; i++) await sortSite(site, bad.provider, 100);
    expect(bad.asked).toHaveLength(3);
  });

  it('lets the AI answer decide, and uses plain words until it has answered', async () => {
    await add('1', 'Supply of rice'); // related, without the word
    await add('2', 'Fast food signboard'); // has the word, not related
    await matchSite('x');
    expect(await matched()).toEqual(['2']);
    await sortSite(site, fakeAi().provider, 100);
    await add('3', 'Food items'); // not asked yet
    await matchSite('x');
    expect(await matched()).toEqual(['1', '3']);
    expect((await Tender.findOne({ externalId: '1' }).lean())!.matches[0]).toMatchObject({ keyword: 'k', field: 'ai' });
  });
});

describe('notifications', () => {
  it('tells the team once about a new relevant tender, then once per round of changes', async () => {
    const tender = await add('1', 'Food items');
    await add('2', 'Road work');
    await matchSite('x');
    expect(await announce('x')).toBe(1);
    expect(await announce('x')).toBe(0);
    // Changes are announced only once the team shortlists the tender.
    await TenderChange.create({ tenderId: tender._id, siteKey: 'x', detectedAt: new Date(), fields: [{ field: 'title', from: 'a', to: 'b' }] });
    expect(await announce('x')).toBe(0);
    await TenderStatus.create({ tenderId: tender._id, shortlisted: true });
    await TenderChange.create([
      { tenderId: tender._id, siteKey: 'x', detectedAt: new Date(), fields: [{ field: 'closingAt', from: 'a', to: 'b' }] },
      { tenderId: tender._id, siteKey: 'x', detectedAt: new Date(), fields: [{ field: 'document: new.pdf', from: null, to: 'h' }] },
    ]);
    expect(await announce('x')).toBe(1);
    expect(await announce('x')).toBe(0);
    expect((await Notification.find().sort({ createdAt: 1, _id: 1 }).lean()).map((n) => n.detail)).toEqual([
      'New tender for: food', 'Changed: closing date, file new.pdf',
    ]);
  });

  it('warns after two fetches without an open tender, and notes its return', async () => {
    const first = await add('1', 'Food items', { isMatch: true });
    const second = await add('2', 'Food near its deadline', { isMatch: true, closingAt: new Date(Date.now() + 60_000) });
    await TenderStatus.create([{ tenderId: first._id, shortlisted: true }, { tenderId: second._id, shortlisted: true }]);
    await markMissing('x', []);
    expect(await TenderChange.countDocuments()).toBe(0);
    await markMissing('x', []);
    await markMissing('x', []);
    await announce('x');
    // The second tender also closes within 48 hours, so it gets its closing warning in the same round.
    expect((await Notification.find().lean()).map((n) => n.kind).sort()).toEqual(['closing', 'removed']);
    expect(await TenderChange.countDocuments()).toBe(1);
    await markMissing('x', ['1']);
    await announce('x');
    expect(await Notification.countDocuments()).toBe(3);
    expect((await Tender.findOne({ externalId: '1' }).lean())!.missingSince).toBeUndefined();
  });
});

describe('matched-tender alerts', () => {
  it('announces document changes for matched tenders that are not shortlisted, and stays quiet about everyday edits', async () => {
    const tender = await add('1', 'Food items', { isMatch: true });
    await TenderChange.create({ tenderId: tender._id, siteKey: 'x', detectedAt: new Date(), fields: [{ field: 'title', from: 'a', to: 'b' }] });
    expect(await announce('x')).toBe(0);
    await TenderChange.create({ tenderId: tender._id, siteKey: 'x', detectedAt: new Date(), fields: [{ field: 'document: report.pdf', from: 'a', to: 'b' }] });
    expect(await announce('x')).toBe(1);
    expect((await Notification.find({ kind: 'changed' }).lean()).map((n) => n.detail)).toEqual(['Changed: file report.pdf']);
  });

  it('warns once per deadline when a matched tender closes within 48 hours', async () => {
    const tender = await add('1', 'Food items', { isMatch: true, closingAt: new Date(Date.now() + 36 * 3600_000), documentsFetchedAt: new Date() });
    await add('2', 'Road work', { closingAt: new Date(Date.now() + 3600_000) }); // neither matched nor tracked: no warning
    expect(await announce('x')).toBe(1);
    expect(await announce('x')).toBe(0);
    const notes = await Notification.find({ kind: 'closing' }).lean();
    expect(notes).toHaveLength(1);
    expect(notes[0]!.detail).toContain('Documents are downloaded.');
    expect(notes[0]!.detail).toContain('AI reading is pending.');
    // An extended deadline is a new deadline, so it warns again.
    await Tender.updateOne({ _id: tender._id }, { closingAt: new Date(Date.now() + 40 * 3600_000) }, { timestamps: false });
    expect(await announce('x')).toBe(1);
    expect(await Notification.countDocuments({ kind: 'closing' })).toBe(2);
  });
});

describe('AI reading', () => {
  it('does not read again for a new model, and gives up on a tender that keeps failing', async () => {
    await add('1', 'Food items', { isMatch: true, documentsFetchedAt: new Date() });
    const bad = fakeAi('bad');
    let calls = 0;
    const counting: LlmProvider = { ...bad.provider, generateJson: async (r) => { calls++; return bad.provider.generateJson(r); } };
    for (let i = 0; i < 4; i++) await extractSite(site, counting, 5);
    expect(calls).toBe(4); // two runs of two attempts

    await Tender.updateOne({ externalId: '1' }, { title: 'Food items, amended' });
    const answer = JSON.stringify({
      summary: 's', eligibility: [], estimatedValue: null, tenderDocumentFee: null, transactionFee: null, bidSecurity: null,
      performanceSecurity: null, periodOfCompletion: null, bidStartDate: null, preBidMeetingDate: null, bidClosingDate: null,
      bidOpeningDate: null, bidValidity: null, jointVenture: null, contact: null, requiredDocuments: [], contractTerms: [], conflicts: [],
    });
    let reads = 0;
    const good = (model: string): LlmProvider => ({ ...bad.provider, model, generateJson: async () => { reads++; return { json: answer, usage: { inputTokens: 1, outputTokens: 1 } }; } });
    await extractSite(site, good('fake-1'), 5);
    await extractSite(site, good('fake-2'), 5);
    expect(reads).toBe(1);
  });
});

describe('repeated alerts', () => {
  it('does not send the same notice twice when a run is repeated before it is marked done', async () => {
    const tender = await add('9', 'Food supply');
    await matchSite('x');
    expect(await announce('x')).toBe(1);
    // Simulates a crash: the tender is marked as new again, as if the last step never finished.
    await Tender.updateOne({ _id: tender._id }, { announceNew: true }, { timestamps: false });
    expect(await announce('x')).toBe(0);
    expect(await Notification.countDocuments({ tenderId: tender._id })).toBe(1);
  });
});

describe('when the AI was down', () => {
  const ago = (days: number) => new Date(Date.now() - days * DAY);

  it('raises one alert a day, with how many tenders may close unchecked', async () => {
    await add('1', 'Rice supply', { closingAt: new Date(Date.now() + DAY) });
    await add('2', 'Road work', { closingAt: new Date(Date.now() + 10 * DAY) });
    await sortSite(site, fakeAi('down').provider, 100);
    await sortSite(site, fakeAi('down').provider, 100);
    const alerts = await Notification.find({ kind: 'ai' }).lean();
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.detail).toContain('1 open tender closes within 3 days');
  });
  it('does not raise it for an answer it cannot use', async () => {
    await add('1', 'Rice supply');
    await sortSite(site, fakeAi('bad').provider, 100);
    expect(await Notification.countDocuments({ kind: 'ai' })).toBe(0);
  });
  it('checks tenders that closed lately without an answer, and reports the related ones once', async () => {
    await add('missed', 'Rice supply', { firstSeenAt: ago(4), closingAt: ago(1) });
    await add('unrelated', 'Road work', { firstSeenAt: ago(4), closingAt: ago(1) });
    await add('long-ago', 'Rice bags', { firstSeenAt: ago(40), closingAt: ago(30) });
    await add('found-closed', 'Rice sacks', { firstSeenAt: ago(1), closingAt: ago(2) });
    const ai = fakeAi();
    await sortSite(site, ai.provider, 100);
    expect(ai.asked).toHaveLength(2);
    await sortSite(site, ai.provider, 100);
    expect(ai.asked).toHaveLength(2);
    const notices = await Notification.find({ kind: 'missed' }).lean();
    expect(notices.map((n) => n.title)).toEqual(['Rice supply']);
  });
});
