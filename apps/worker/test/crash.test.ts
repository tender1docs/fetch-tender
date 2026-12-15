// The worker is a real process here, killed the hard way (SIGKILL, like a power cut or an out-of-memory kill) in
// the middle of a fetch. What it had saved must stay, the interrupted job must come back by itself, continue where
// it stopped, and never write anything twice.
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connectDb, disconnectDb, enqueue, Job, ListCheckpoint, Run, Site, Tender, TenderChange } from '@tender/core';
import { discover } from '../src/discover';
import { recoverInterrupted, runNextJob, type Steps } from '../src/jobs';

const DB = 'mongodb://127.0.0.1:27017/tender_test_crash';
const DEPARTMENTS = Array.from({ length: 10 }, (_, i) => `DEPT${i + 1}`);
const asked: string[] = [];
let server: Server;
let child: ChildProcess | undefined;

const row = (org: string, n: number) => ({
  tenderId: `${org}_${n}`, workItemId: `w${org}${n}`, tenderTitle: `Work ${org} ${n}`, tenderRefNo: `Ref ${org} ${n}`,
  orgDept: `${org}||CIRCLE`, publishDate: '28-Nov-2026 05:00 PM', closingDate: '10-Dec-2099 05:00 PM',
});

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const path = (req.url ?? '').split('/nggepnic_home_service/')[1];
      res.setHeader('content-type', 'application/json');
      if (path === 'home/getToken') return void res.end('Server is up');
      if (path === 'activesearch/get-org-list-active') return void res.end(JSON.stringify({ dropdownList: DEPARTMENTS.map((stringValue) => ({ stringValue })) }));
      const { org } = JSON.parse(body);
      asked.push(org);
      res.end(JSON.stringify({ tendersCount: 2, frontEndLatestActiveTendersList: [row(org, 1), row(org, 2)] }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const db = await connectDb(DB);
  await db.dropDatabase();
  await Promise.all([Tender.init(), TenderChange.init(), Job.init()]);
  await Site.create({
    key: 'crash', name: 'crash', baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`, connectorId: 'gepnic',
    requestDelayMs: 150, enabled: true, connectorOptions: {},
  });
}, 60_000);
afterAll(async () => { child?.kill('SIGKILL'); server.close(); await disconnectDb(); });

describe('a worker killed in the middle of a fetch', () => {
  it('keeps what it saved, comes back by itself, continues where it stopped, and saves nothing twice', async () => {
    await enqueue('pipeline', 'crash', 'test');
    child = spawn('node', ['--import', 'tsx', 'apps/worker/test/fixtures/crash-child.ts'], { env: { ...process.env, CRASH_TEST_DB: DB, DRIVE_ENABLED: 'false' }, stdio: 'ignore' });

    // Wait until some, but not all, departments are saved, then kill the process without warning.
    let saved = 0;
    for (let tries = 0; tries < 400 && (saved < 3 || saved >= DEPARTMENTS.length); tries++) {
      await new Promise((r) => setTimeout(r, 25));
      saved = (await ListCheckpoint.findById('crash:current').lean())?.groups.length ?? 0;
      if (saved >= DEPARTMENTS.length) break;
    }
    expect(saved).toBeGreaterThanOrEqual(3);
    expect(saved).toBeLessThan(DEPARTMENTS.length);
    child.kill('SIGKILL');
    await new Promise((r) => child!.once('exit', r));

    // Nothing was lost: every tender of every saved department is stored, and the job still looks "running".
    const keptAtKill = await Tender.countDocuments();
    expect(keptAtKill).toBeGreaterThanOrEqual(saved * 2);
    expect(await Job.countDocuments({ status: 'running' })).toBe(1);
    const savedGroups = new Set((await ListCheckpoint.findById('crash:current').lean())!.groups);

    // A new worker starts: it finds the interrupted job, queues it again, and finishes it.
    asked.length = 0;
    expect(await recoverInterrupted()).toHaveLength(1);
    expect(await Job.countDocuments({ status: 'queued' })).toBe(1);
    const noop = async () => {};
    expect(await runNextJob({ discover, sort: noop, match: noop, enrich: noop, track: noop, extract: noop, announce: noop, cleanup: noop } as unknown as Steps)).toBe(true);

    // Every tender exactly once; departments saved before the kill were not asked for again.
    expect(await Tender.countDocuments()).toBe(DEPARTMENTS.length * 2);
    expect((await Tender.distinct('externalId')).length).toBe(DEPARTMENTS.length * 2);
    expect(asked.filter((org) => savedGroups.has(org))).toEqual([]);
    expect(new Set(asked).size).toBe(asked.length);
    expect(await TenderChange.countDocuments()).toBe(0);
    expect(await ListCheckpoint.countDocuments()).toBe(0);
    const finished = await Run.findOne({ siteKey: 'crash', stage: 'discover', status: 'ok' }).lean();
    expect(finished?.counts).toMatchObject({ resumedFromSavePoint: 1, current: DEPARTMENTS.length * 2 - saved * 2 });
    expect(await Job.countDocuments({ status: { $in: ['running', 'queued'] } })).toBe(0);
  }, 60_000);

  it('does not write a change twice when a save is cut off between its history and its tender', async () => {
    const listing = {
      externalId: 'X1', listType: 'current' as const, title: 'Old title', department: 'D', category: null, noticeNumber: null,
      estimatedValue: null, estimatedValueRaw: null, publishedAt: null, bidStartAt: null, closingAt: new Date('2099-01-01'), sourceRef: null, rawRow: [],
    };
    const { saveListings } = await import('../src/discover');
    await saveListings('crash', [listing as any], new Date('2026-12-01T05:00:00Z'));
    const before = await Tender.findOne({ externalId: 'X1' }).lean();
    const changed = { ...listing, title: 'New title' };
    await saveListings('crash', [changed as any], new Date('2026-12-02T05:00:00Z'));
    expect(await TenderChange.countDocuments({ externalId: 'X1' })).toBe(1);
    // The cut-off: the history was written but the tender still holds its old values. Run the save again.
    await Tender.updateOne({ externalId: 'X1' }, { $set: { title: 'Old title', contentHash: before!.contentHash } }, { timestamps: false });
    expect(await saveListings('crash', [changed as any], new Date('2026-12-02T09:00:00Z'))).toMatchObject({ changed: 1 });
    expect(await TenderChange.countDocuments({ externalId: 'X1' })).toBe(1);
    expect((await Tender.findOne({ externalId: 'X1' }).lean())!.title).toBe('New title');
  });
});
