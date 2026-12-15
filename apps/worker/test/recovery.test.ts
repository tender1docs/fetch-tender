import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { connectDb, disconnectDb, enqueue, Job, Run } from '@tender/core';
import { Site } from '@tender/core';
import { recoverInterrupted, RETRY_AFTER_MS, runNextJob, type Steps } from '../src/jobs';
import { acquireWorkerLock, keepWorkerLock, releaseWorkerLock, waitForWorkerLock } from '../src/lock';

beforeAll(async () => {
  const db = await connectDb(process.env.TEST_MONGO_URL ?? 'mongodb://127.0.0.1:27017/tender_test_recovery');
  await db.dropDatabase();
  await Job.init();
  await Site.create({ key: 'r', name: 'r', baseUrl: 'https://example.invalid/', connectorId: 'apeproc-family' });
});
beforeEach(async () => {
  await Promise.all([Job.deleteMany({}), Run.deleteMany({}), mongoose.connection.collection('locks').deleteMany({})]);
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterAll(disconnectDb);

const NAMES = ['discover', 'sort', 'match', 'enrich', 'track', 'extract', 'announce', 'cleanup'];
function steps(act: (name: string) => void = () => {}) {
  const ran: string[] = [];
  const all = Object.fromEntries(NAMES.map((n) => [n, async () => { ran.push(n); act(n); }])) as unknown as Steps;
  return { ran, all };
}
const failing = () => steps((name) => { if (name === 'discover') throw new Error('down'); });
const queued = () => Job.findOne({ status: 'queued' }).lean();
const makeDue = () => Job.updateMany({ status: 'queued' }, { runAfter: new Date(Date.now() - 1) });

describe('failed jobs', () => {
  it('are retried after a growing wait, three times, then left for the next day', async () => {
    await enqueue('pipeline', 'r', 'schedule');
    for (const [index, wait] of RETRY_AFTER_MS.entries()) {
      const before = Date.now();
      expect(await runNextJob(failing().all)).toBe(true);
      const next = (await queued())!;
      expect(next.attempts).toBe(index + 1);
      expect(next.runAfter!.getTime() - before).toBeGreaterThanOrEqual(wait);
      expect(await runNextJob(failing().all)).toBe(false); // not due yet
      await makeDue();
    }
    await runNextJob(failing().all);
    expect(await queued()).toBeNull();
    expect(await Job.countDocuments({ status: 'failed' })).toBe(4);
  });

  it('run at once when someone asks again while a retry is waiting', async () => {
    await enqueue('pipeline', 'r', 'schedule');
    await runNextJob(failing().all);
    await enqueue('pipeline', 'r', 'someone');
    expect((await queued())!.attempts).toBe(0);
    expect(await runNextJob(steps().all)).toBe(true);
    expect(await queued()).toBeNull();
  });
});

describe('stopping', () => {
  it('finishes the step in progress, starts no more, and queues the job again without using a retry', async () => {
    await enqueue('pipeline', 'r', 'a');
    let stop = false;
    const run = steps((name) => { if (name === 'match') stop = true; });
    await runNextJob(run.all, () => stop);
    expect(run.ran).toEqual(['discover', 'sort', 'match']);
    expect(await Job.findOne({ status: 'failed' }).lean()).toMatchObject({ error: 'stopped before finishing' });
    expect(await queued()).toMatchObject({ attempts: 0, runAfter: null });
  });
});

describe('after a crash', () => {
  it('queues the cut-off job again, but not forever', async () => {
    await Job.create({ type: 'pipeline', siteKey: 'r', status: 'running' });
    await recoverInterrupted();
    expect(await queued()).toMatchObject({ attempts: 1 });
    await Job.deleteMany({});
    await Job.create({ type: 'pipeline', siteKey: 'r', status: 'running', attempts: RETRY_AFTER_MS.length });
    await recoverInterrupted();
    expect(await queued()).toBeNull();
  });
});

describe('the scheduler lock', () => {
  const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

  it('notices when another worker has taken it', async () => {
    const owner = (await acquireWorkerLock('mine'))!;
    const lost: string[] = [];
    const stop = keepWorkerLock(owner, (reason) => lost.push(reason), { everyMs: 20 });
    await pause(80);
    expect(lost).toEqual([]);
    await mongoose.connection.collection('locks').updateOne({}, { $set: { owner: 'someone else' } });
    // Waits for the next heartbeat to notice, however busy the computer is.
    for (let tries = 0; tries < 100 && !lost.length; tries++) await pause(20);
    stop();
    expect(lost[0]).toContain('another worker');
  });

  it('is waited for until it comes free, and given up on if it stays taken', async () => {
    await acquireWorkerLock('old');
    expect(await waitForWorkerLock({ timeoutMs: 60, everyMs: 20 })).toBeNull();
    setTimeout(() => void releaseWorkerLock('old'), 60);
    expect(await waitForWorkerLock({ timeoutMs: 2000, everyMs: 20 })).toBeTruthy();
  });
});
