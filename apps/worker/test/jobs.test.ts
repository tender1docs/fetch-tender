import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { connectDb, disconnectDb, enqueue, Job, Notification, Run, Site } from '@tender/core';
import { ListStoppedError } from '@tender/connectors';
import { oneAtATime, recoverInterrupted, runNextJob, type Steps } from '../src/jobs';

beforeAll(async () => {
  const db = await connectDb(process.env.TEST_MONGO_URL ?? 'mongodb://127.0.0.1:27017/tender_test_jobs');
  await db.dropDatabase();
  await Job.init();
  await Site.create({ key: 'j', name: 'j', baseUrl: 'https://example.invalid/', connectorId: 'apeproc-family' });
  await Site.create({ key: 'k', name: 'k', baseUrl: 'https://example.invalid/', connectorId: 'apeproc-family' });
});
beforeEach(async () => { await Promise.all([Job.deleteMany({}), Run.deleteMany({})]); });
afterAll(disconnectDb);

const recorder = (fail?: string) => {
  const calls: string[] = [];
  const step = (name: string) => async () => {
    calls.push(name);
    if (name === fail) throw new Error('boom');
  };
  return { calls, steps: Object.fromEntries(['discover', 'sort', 'match', 'enrich', 'track', 'extract', 'announce', 'cleanup'].map((n) => [n, step(n)])) as unknown as Steps };
};

describe('job queue', () => {
  it('does not stack up repeated requests', async () => {
    await Promise.all([enqueue('pipeline', 'j', 'a'), enqueue('pipeline', 'j', 'b'), enqueue('pipeline', 'j', 'c')]);
    expect(await Job.countDocuments()).toBe(1);
  });
  it('runs every step in order and skips fetching the list on a rematch', async () => {
    await enqueue('pipeline', 'j', 'a');
    const full = recorder();
    expect(await runNextJob(full.steps)).toBe(true);
    expect(full.calls).toEqual(['discover', 'sort', 'match', 'enrich', 'track', 'extract', 'announce', 'cleanup']);
    await enqueue('rematch', 'j', 'a');
    const again = recorder();
    await runNextJob(again.steps);
    expect(again.calls).toEqual(['sort', 'match', 'enrich', 'extract', 'announce', 'cleanup']);
    expect(await runNextJob(again.steps)).toBe(false);
  });
  it('keeps going after a failed step and records it', async () => {
    await enqueue('pipeline', 'j', 'a');
    const broken = recorder('discover');
    await runNextJob(broken.steps);
    expect(broken.calls).toHaveLength(8);
    expect(await Job.findOne().lean()).toMatchObject({ status: 'failed', error: 'discover: boom' });
  });
  it('warns once when a job still fails after every retry, and not before', async () => {
    await Notification.deleteMany({});
    await Job.create({ type: 'pipeline', siteKey: 'j', status: 'queued', attempts: 0 });
    await runNextJob(recorder('discover').steps);
    expect(await Notification.countDocuments({ kind: 'system' })).toBe(0);
    await Job.deleteMany({});
    for (let i = 0; i < 2; i++) {
      await Job.create({ type: 'pipeline', siteKey: 'j', status: 'queued', attempts: 3 });
      await runNextJob(recorder('discover').steps);
    }
    const alerts = await Notification.find({ kind: 'system' }).lean();
    expect(alerts.map((a) => a.title)).toEqual(['Fetching keeps failing for "j"']);
  });
  it('fetches different websites side by side, but never two jobs for the same website', async () => {
    await Job.create([
      { type: 'pipeline', siteKey: 'j', status: 'queued', createdAt: new Date(1) },
      { type: 'rematch', siteKey: 'j', status: 'queued', createdAt: new Date(2) },
      { type: 'pipeline', siteKey: 'k', status: 'queued', createdAt: new Date(3) },
    ]);
    let release = () => {};
    const gate = new Promise<void>((r) => { release = r; });
    const started: string[] = [];
    const steps = recorder().steps;
    steps.discover = async (site) => { started.push(site.key); await gate; };
    const first = runNextJob(steps);
    const second = runNextJob(steps);
    expect(await runNextJob(steps)).toBe(false);
    await new Promise((r) => setTimeout(r, 50));
    expect(started.sort()).toEqual(['j', 'k']);
    release();
    expect(await Promise.all([first, second])).toEqual([true, true]);
    // The website is free again, so its waiting job can start.
    expect(await runNextJob(steps)).toBe(true);
    const done = await Job.find({ status: 'done' }).lean();
    expect(done).toHaveLength(3);
    expect(done[0]!.resources).toMatchObject({ jobsAtOnce: expect.any(Number), peakMemoryMb: expect.any(Number) });
  });
  it('puts a job back without using up a retry when its fetch is stopped part way', async () => {
    await Job.create({ type: 'pipeline', siteKey: 'j', status: 'queued', attempts: 1 });
    const stopped = recorder();
    stopped.steps.discover = async () => { stopped.calls.push('discover'); throw new ListStoppedError('stopped after 5 of 124 departments'); };
    await runNextJob(stopped.steps);
    expect(stopped.calls).toEqual(['discover']);
    expect(await Job.findOne({ status: 'failed' }).lean()).toMatchObject({ error: 'stopped before finishing' });
    expect(await Job.findOne({ status: 'queued' }).lean()).toMatchObject({ attempts: 1, runAfter: null });
  });
  it('lets AI steps take turns, even when one fails', async () => {
    const lane = oneAtATime();
    const order: string[] = [];
    const step = (name: string, ms: number, fail = false) => lane(async () => {
      order.push(`${name} start`);
      await new Promise((r) => setTimeout(r, ms));
      order.push(`${name} end`);
      if (fail) throw new Error(name);
    });
    const results = await Promise.allSettled([step('a', 20, true), step('b', 1), step('c', 1)]);
    expect(order).toEqual(['a start', 'a end', 'b start', 'b end', 'c start', 'c end']);
    expect(results.map((r) => r.status)).toEqual(['rejected', 'fulfilled', 'fulfilled']);
  });
  it('does not leave interrupted work looking like it is still running', async () => {
    await Job.create({ type: 'pipeline', siteKey: 'j', status: 'running' });
    await Run.create({ siteKey: 'j', stage: 'discover', startedAt: new Date() });
    expect(await recoverInterrupted()).toHaveLength(1);
    expect(await Run.countDocuments({ status: 'running' })).toBe(0);
  });
});
