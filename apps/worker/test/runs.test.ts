import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ListStoppedError } from '@tender/connectors';
import { connectDb, disconnectDb, Run } from '@tender/core';
import { withRun } from '../src/runs';

beforeAll(async () => {
  const db = await connectDb(process.env.TEST_MONGO_URL ?? 'mongodb://127.0.0.1:27017/tender_test_runs');
  await db.dropDatabase();
});
afterAll(() => disconnectDb());

describe('a running step', () => {
  it('saves its numbers while it works, and the final numbers win', async () => {
    let seen: Record<string, number> | undefined;
    await withRun('s', 'discover', async (log) => {
      log.set('departmentsDone', 3);
      log.add('requests', 7);
      // Waits for the first save rather than guessing how long a busy machine takes.
      for (let tries = 0; tries < 100 && !seen?.departmentsDone; tries++) {
        await new Promise((r) => setTimeout(r, 20));
        seen = (await Run.findOne({ siteKey: 's' }).lean())!.counts as Record<string, number>;
      }
      log.set('departmentsDone', 10);
    }, 30);
    expect(seen).toMatchObject({ departmentsDone: 3, requests: 7 });
    await new Promise((r) => setTimeout(r, 80));
    const done = (await Run.findOne({ siteKey: 's' }).lean())!;
    expect(done.status).toBe('ok');
    expect(done.counts).toMatchObject({ departmentsDone: 10, requests: 7 });
  });

  it('records being asked to stop as "stopped", not as a failure', async () => {
    await Run.deleteMany({});
    await expect(withRun('s', 'discover', async () => { throw new ListStoppedError('stopped after 5 of 124 departments'); })).rejects.toThrow(ListStoppedError);
    const run = (await Run.findOne({ siteKey: 's' }).lean())!;
    expect(run).toMatchObject({ status: 'stopped', counts: { errors: 0 }, errorMessages: ['stopped after 5 of 124 departments'] });
    expect(run.finishedAt).toBeTruthy();
  });
});
