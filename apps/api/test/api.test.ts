import supertest from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Breaker, config, connectDb, disconnectDb, Job, KeywordSet, Notification, Run, Site, Tender, TenderDocument, User } from '@tender/core';
import { setDriveFactory } from '@tender/docs';
import { createApp } from '../src/app';
import { hashPassword } from '../src/auth';
import { summarise } from '../src/tenders';

const app = createApp({ secret: 'x'.repeat(40), secureCookie: false });
const admin = supertest.agent(app);
const member = supertest.agent(app);
let openId: string;

beforeAll(async () => {
  const db = await connectDb(process.env.TEST_MONGO_URL ?? 'mongodb://127.0.0.1:27017/tender_test_api');
  await db.dropDatabase();
  await Promise.all([Job.init(), User.init(), KeywordSet.init(), Site.init()]);
  const passwordHash = await hashPassword('correct-horse-battery');
  await User.create([{ email: 'a@x.com', role: 'admin', passwordHash }, { email: 'm@x.com', role: 'member', passwordHash }]);
  await Site.create({ key: 's', name: 'S', baseUrl: 'https://example.invalid/', connectorId: 'apeproc-family' });
  const seen = { firstSeenAt: new Date(), lastSeenAt: new Date(), siteKey: 's' };
  const created = await Tender.create([
    { ...seen, externalId: '1', title: 'Solar plant (phase 2)', isMatch: true, closingAt: new Date(Date.now() + 86_400_000), sourceRef: { secret: 'x' } },
    { ...seen, externalId: '2', title: 'Old solar job', isMatch: true, closingAt: new Date(Date.now() - 86_400_000) },
    { ...seen, externalId: '3', title: 'Road repair', isMatch: false, closingAt: new Date(Date.now() + 86_400_000) },
  ]);
  openId = String(created[0]!._id);
  for (const [agent, email] of [[admin, 'a@x.com'], [member, 'm@x.com']] as const) {
    await agent.post('/api/auth/login').send({ email, password: 'correct-horse-battery' }).expect(200);
  }
});
afterAll(disconnectDb);

describe('sign in', () => {
  it('protects every route and does not say which part was wrong', async () => {
    await supertest(app).get('/api/tenders').expect(401);
    await supertest(app).get('/api/admin/users').expect(401);
    const res = await supertest(app).post('/api/auth/login').send({ email: 'a@x.com', password: 'nope' }).expect(401);
    expect(res.body.error).toBe('wrong email or password');
  });
  it('locks after repeated wrong passwords', async () => {
    for (let i = 0; i < 8; i++) await supertest(app).post('/api/auth/login').send({ email: 'z@x.com', password: 'no' }).expect(401);
    await supertest(app).post('/api/auth/login').send({ email: 'z@x.com', password: 'no' }).expect(429);
  });
  it('rejects form posts and keeps members out of admin pages', async () => {
    await admin.post(`/api/tenders/${openId}/notes`).type('form').send({ text: 'x' }).expect(415);
    await member.get('/api/admin/users').expect(403);
  });
  it('signs a disabled user out at once and never returns password hashes', async () => {
    const users = await admin.get('/api/admin/users').expect(200);
    expect(JSON.stringify(users.body)).not.toMatch(/passwordHash|argon2/);
    const temp = await admin.post('/api/admin/users').send({ email: 't@x.com', role: 'member', password: 'temporary-pass-1' }).expect(201);
    const agent = supertest.agent(app);
    await agent.post('/api/auth/login').send({ email: 't@x.com', password: 'temporary-pass-1' }).expect(200);
    await admin.patch(`/api/admin/users/${temp.body._id}`).send({ enabled: false }).expect(200);
    await agent.get('/api/tenders').expect(401);
  });
});

describe('hidden websites', () => {
  it('leaves their tenders and the website off every list, without deleting anything', async () => {
    await Site.create({ key: 'h', name: 'H', baseUrl: 'https://example.invalid/', connectorId: 'apeproc-family', hidden: true, enabled: false });
    const extra = await Tender.create({ siteKey: 'h', externalId: '9', title: 'Hidden solar job', category: 'SECRET', isMatch: true, firstSeenAt: new Date(), lastSeenAt: new Date(), closingAt: new Date(Date.now() + 86_400_000) });
    await Notification.create({ tenderId: extra._id, kind: 'result', title: extra.title, detail: 'x', readBy: [] });
    for (const path of ['/api/tenders', '/api/tenders?site=h', '/api/tenders/stats', '/api/meta', '/api/notifications', '/api/admin/sites', '/api/admin/runs', '/api/tenders/export.csv']) {
      const res = await admin.get(path).expect(200);
      expect(`${path} ${res.text}`).not.toMatch(/Hidden solar job|SECRET|"key":"h"/);
    }
    expect((await admin.get('/api/notifications')).body.unread).toBe(0);
    const preview = await admin.post('/api/admin/keywords/preview').send({ include: ['solar'], siteKeys: ['h'] }).expect(200);
    expect(preview.body.matched).toBe(0);
    expect(await Tender.countDocuments({ siteKey: 'h' })).toBe(1);
    await Promise.all([Tender.deleteOne({ _id: extra._id }), Notification.deleteMany({ tenderId: extra._id }), Site.deleteOne({ key: 'h' })]);
  });
});

describe('tenders', () => {
  const titles = async (query: string) => (await member.get(`/api/tenders?${query}`).expect(200)).body.items.map((t: any) => t.externalId);
  it('shows open matches by default and filters safely', async () => {
    expect(await titles('')).toEqual(['1']);
    expect(await titles('closing=all')).toEqual(['2', '1']);
    expect(await titles('closing=closed')).toEqual(['2']);
    expect((await titles('matched=all&sort=newest')).sort()).toEqual(['1', '3']);
    expect(await titles('q=(phase')).toEqual(['1']);
    await member.get('/api/tenders?site[$ne]=x&status=bogus').expect(400);
  });
  it('records a team decision', async () => {
    await member.put(`/api/tenders/${openId}/status`).send({ status: 'interested' }).expect(200);
    await member.post(`/api/tenders/${openId}/notes`).send({ text: 'check EMD' }).expect(200);
    expect(await titles('status=interested')).toEqual(['1']);
    expect(await titles('status=new')).toEqual([]);
    const detail = await member.get(`/api/tenders/${openId}`).expect(200);
    expect(detail.body.status).toMatchObject({ status: 'interested', updatedBy: 'm@x.com' });
    expect(detail.body.tender.sourceRef).toBeUndefined();
  });
  it('answers 404 for bad ids and refuses files outside storage', async () => {
    await member.get('/api/tenders/nonsense').expect(404);
    const bad = await TenderDocument.create({ tenderId: openId, externalDocId: 'd', fileName: 'x', storagePath: '../../etc/passwd' });
    const res = await member.get(`/api/documents/${bad._id}/download`);
    expect(res.status).toBe(500);
    expect(res.text).not.toContain('root:');
  });
});

describe('admin', () => {
  it('previews keywords without saving, then saves and queues a rematch', async () => {
    const preview = await admin.post('/api/admin/keywords/preview').send({ include: ['solar'] }).expect(200);
    expect(preview.body.matched).toBe(2);
    expect(await KeywordSet.countDocuments()).toBe(0);
    await admin.post('/api/admin/keywords').send({ name: 'k', include: ['solar'] }).expect(201);
    await admin.post('/api/admin/keywords').send({ name: 'k', include: ['solar'] }).expect(409);
    await admin.post('/api/admin/keywords').send({ name: 'bad', include: ['***'] }).expect(400);
    expect(await Job.countDocuments({ type: 'rematch', status: 'queued' })).toBe(1);
  });
  it('validates site settings and shows a never-fetched site as a problem', async () => {
    await admin.patch('/api/admin/sites/s').send({ schedule: 'whenever' }).expect(400);
    await admin.patch('/api/admin/sites/s').send({ baseUrl: 'http://127.0.0.1/' }).expect(400);
    await admin.patch('/api/admin/sites/s').send({ key: 'other' }).expect(400);
    const res = await admin.get('/api/admin/sites').expect(200);
    expect(res.body.sites[0]).toMatchObject({ health: 'problem', stale: true, matched: 2, tenders: 3, job: 'queued' });
  });
  it('shows each site\'s latest problems, last good fetch and waiting job', async () => {
    const start = Date.now();
    const at = (minutesAgo: number) => new Date(start - minutesAgo * 60_000);
    await Site.create([
      { key: 'w', name: 'W', baseUrl: 'https://example.invalid/', connectorId: 'apeproc-family' },
      { key: 'v', name: 'V', baseUrl: 'https://example.invalid/', connectorId: 'apeproc-family' },
    ]);
    await Run.create([
      { siteKey: 'w', stage: 'discover', status: 'failed', startedAt: at(90), errorMessages: ['old failure'] },
      { siteKey: 'w', stage: 'discover', status: 'ok', startedAt: at(60) },
      { siteKey: 'w', stage: 'extract', status: 'partial', startedAt: at(30), errorMessages: ['one file unread', 'more'] },
      { siteKey: 'v', stage: 'discover', status: 'ok', startedAt: at(10) },
      { siteKey: 'v', stage: 'match', status: 'failed', startedAt: at(5), errorMessages: [] },
    ]);
    await Job.create({ type: 'pipeline', siteKey: 'w', status: 'queued' });
    const { body } = await admin.get('/api/admin/sites').expect(200);
    const byKey = Object.fromEntries(body.sites.map((s: any) => [s.key, s]));
    expect(byKey.w).toMatchObject({ health: 'warning', stale: false, problems: ['extract: one file unread'], job: 'queued', tenders: 0 });
    expect(new Date(byKey.w.lastFetchedAt)).toEqual(at(60));
    expect(byKey.v).toMatchObject({ health: 'problem', problems: ['match: failed'], job: null });
    await Promise.all([Site.deleteMany({ key: { $in: ['w', 'v'] } }), Run.deleteMany({ siteKey: { $in: ['w', 'v'] } }), Job.deleteMany({ siteKey: 'w' })]);
  });
});

describe('dashboard summary', () => {
  it('counts deadlines by Indian calendar day and decisions', () => {
    const now = new Date('2026-11-28T06:00:00Z');
    const at = (iso: string) => new Date(iso);
    const out = summarise([
      { siteKey: 'ap', closingAt: at('2026-11-28T10:00:00Z'), status: 'new' },
      { siteKey: 'tg', closingAt: at('2026-11-28T19:00:00Z'), status: 'interested' }, // 29 Nov in India
      { siteKey: 'ap', closingAt: at('2026-12-04T06:00:00Z'), status: 'new' },
      { siteKey: 'ap', closingAt: at('2027-02-01T06:00:00Z'), status: 'applied' },
      { siteKey: 'ap', closingAt: null, status: 'new' },
    ], now);
    expect(out).toMatchObject({ total: 5, soon: 2, week: 3, later: 1, undated: 1, statuses: { new: 3, interested: 1, applied: 1, rejected: 0 } });
    expect(out.days).toHaveLength(14);
    expect(out.days.slice(0, 2).map((d) => d.bySite)).toEqual([{ ap: 1 }, { tg: 1 }]);
  });
});

describe('results and notifications', () => {
  it('records a result, tells the others, and takes it off the waiting list', async () => {
    const closed = await Tender.findOne({ externalId: '2' }).lean();
    const waiting = async () => (await member.get('/api/tenders?awaiting=result&closing=closed').expect(200)).body.total;
    expect(await waiting()).toBe(1);
    await member.put(`/api/tenders/${closed!._id}/result`).send({ outcome: 'maybe' }).expect(400);
    await member.put(`/api/tenders/${closed!._id}/result`).send({ outcome: 'awarded', winner: 'Acme', amount: 5000 }).expect(200);
    expect(await waiting()).toBe(0);
    expect((await member.get(`/api/tenders/${closed!._id}`)).body.status.result).toMatchObject({ outcome: 'awarded', winner: 'Acme', by: 'm@x.com' });

    expect((await member.get('/api/notifications')).body.unread).toBe(0);
    const other = (await admin.get('/api/notifications')).body;
    expect(other.unread).toBe(1);
    expect(other.items[0]).toMatchObject({ kind: 'result', read: false });
    expect(other.items[0].readBy).toBeUndefined();
    await admin.post('/api/notifications/read').send({ id: other.items[0]._id }).expect(200);
    expect((await admin.get('/api/notifications')).body.unread).toBe(0);

    await member.put(`/api/tenders/${closed!._id}/result`).send({ outcome: null }).expect(200);
    expect(await waiting()).toBe(1);
  });
});

describe('health check', () => {
  it('answers without signing in and reports the scheduler as down when it has not beaten', async () => {
    const res = await supertest(app).get('/api/health');
    expect([200, 503]).toContain(res.status);
    expect(res.body).toMatchObject({ database: 'ok', scheduler: 'down' });
    expect(JSON.stringify(res.body)).not.toMatch(/@|password|mongodb/i);
  });
});

describe('spreadsheet download', () => {
  it('gives the list as a CSV with the same filters, and leaves out other tenders', async () => {
    const res = await member.get('/api/tenders/export.csv?closing=open').expect(200);
    expect(res.headers['content-type']).toMatch(/text\/csv/);
    const lines = res.text.replace(/^\uFEFF/, '').trim().split('\r\n');
    expect(lines[0]).toContain('"Tender ID"');
    expect(lines.length - 1).toBe(1);
    expect(res.text).toContain('Solar plant');
    expect(res.text).not.toContain('Old solar job');
  });
});

describe('settings', () => {
  it('lets an admin set the AI budget, and keeps members out', async () => {
    const ai = { aiSortingOn: false, aiReadingOn: true, aiSortPerRun: 100, aiReadPerRun: 5 };
    await member.put('/api/admin/settings').send({ ...ai, aiMonthlyBudgetRupees: 500, usdPerMillionInput: 0.75, usdPerMillionOutput: 3.75, rupeesPerUsd: 95, clearFilesEnabled: false, clearFilesDaysAfterClose: 0 }).expect(403);
    await admin.put('/api/admin/settings').send({ ...ai, aiMonthlyBudgetRupees: 500, usdPerMillionInput: 0.75, usdPerMillionOutput: 3.75, rupeesPerUsd: 95, clearFilesEnabled: false, clearFilesDaysAfterClose: 30 }).expect(200);
    const res = await admin.get('/api/admin/settings').expect(200);
    expect(res.body).toMatchObject({ aiMonthlyBudgetRupees: 500, aiReadingOn: true, aiReadPerRun: 5, clearFilesDaysAfterClose: 30, deleteTendersEnabled: false, deleteTendersMonthsAfterClose: 3 });
    await admin.put('/api/admin/settings').send({ aiMonthlyBudgetRupees: -1 }).expect(400);
  });
});

describe('downloading a file kept in Google Drive', () => {
  afterAll(() => { Object.assign(config, { DRIVE_ENABLED: 'false', DRIVE_CREDENTIALS_FILE: '', DRIVE_FOLDER_ID: '' }); setDriveFactory(); });

  it('passes it on as a download, and says so when Drive cannot be reached', async () => {
    Object.assign(config, { DRIVE_ENABLED: 'true', DRIVE_CREDENTIALS_FILE: 'key.json', DRIVE_FOLDER_ID: 'folder' });
    let down = false;
    setDriveFactory(() => ({
      put: async () => 'f1', remove: async () => {},
      get: async () => { if (down) throw new Error('offline'); return Buffer.from('from drive'); },
    }));
    const doc = await TenderDocument.create({ tenderId: openId, externalDocId: 'd1', innerPath: '', fileName: 'terms.pdf', storagePath: 'drive:f1' });
    const res = await member.get(`/api/documents/${doc._id}/download`).buffer(true)
      .parse((r, done) => { const parts: Buffer[] = []; r.on('data', (c: Buffer) => parts.push(c)); r.on('end', () => done(null, Buffer.concat(parts))); }).expect(200);
    expect(res.headers['content-disposition']).toContain('attachment');
    expect((res.body as Buffer).toString()).toBe('from drive');
    down = true;
    await member.get(`/api/documents/${doc._id}/download`).expect(502);
  });
});

describe('system health', () => {
  it('shows admins the queue, paused services and spend, and keeps members out', async () => {
    await Breaker.create({ _id: 'website:s', failures: 6, retryAt: new Date(Date.now() + 60_000), lastError: 'timed out' });
    await member.get('/api/admin/system').expect(403);
    const res = await admin.get('/api/admin/system').expect(200);
    expect(res.body.circuits).toMatchObject([{ service: 'website:s', paused: true, failures: 6 }]);
    expect(res.body.scheduler.alive).toBe(false);
    expect(res.body.jobs).toHaveProperty('retrying');
    expect(res.body.ai).toHaveProperty('spentThisMonth');
    await Breaker.deleteMany({});
  });
});


describe('correcting a wrong AI label', () => {
  it('sets the line aside, remembers it for that wording, and can put it back', async () => {
    const { Extraction, PassageLabel } = await import('@tender/core');
    const { labelKey } = await import('@tender/llm');
    const quote = 'The portal is open to every bidder from nine in the morning.';
    await Extraction.create({ tenderId: openId, llmModel: 'fake', result: { eligibility: [{ type: 'other', requirement: quote, file: 'a', quote }], contractTerms: [] } });
    const read = async () => (await Extraction.findOne({ tenderId: openId }).lean() as any).result.eligibility[0];
    await member.put(`/api/tenders/${openId}/items`).send({ list: 'eligibility', index: 0, wrong: true }).expect(200);
    expect(await read()).toMatchObject({ dismissed: true, quote });
    expect((await PassageLabel.findOne({ key: labelKey(quote, 'fake') }).lean())?.kind).toBe('none');
    await member.put(`/api/tenders/${openId}/items`).send({ list: 'eligibility', index: 0, wrong: false }).expect(200);
    expect((await read()).dismissed).toBe(false);
    expect((await PassageLabel.findOne({ key: labelKey(quote, 'fake') }).lean())?.kind).toBe('eligibility');
    await member.put(`/api/tenders/${openId}/items`).send({ list: 'eligibility', index: 9, wrong: true }).expect(404);
  });
});

describe('spreadsheet export', () => {
  it('never lets a title from a website run as a formula', async () => {
    const bad = await Tender.create({ siteKey: 's', externalId: 'f', title: '=HYPERLINK("http://x","click")', isMatch: true, firstSeenAt: new Date(), lastSeenAt: new Date(), closingAt: new Date(Date.now() + 86_400_000) });
    const res = await admin.get('/api/tenders/export.csv').expect(200);
    expect(res.text).toContain(`"'=HYPERLINK(""http://x"",""click"")"`);
    await Tender.deleteOne({ _id: bad._id });
  });
});
