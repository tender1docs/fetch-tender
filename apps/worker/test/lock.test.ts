import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { connectDb, disconnectDb } from '@tender/core';
import mongoose from 'mongoose';
import { acquireWorkerLock, beat, releaseWorkerLock, STALE_AFTER_MS, workerHeartbeat } from '../src/lock';

beforeAll(async () => {
  const db = await connectDb(process.env.TEST_MONGO_URL ?? 'mongodb://127.0.0.1:27017/tender_test_lock');
  await db.dropDatabase();
});
beforeEach(async () => { await mongoose.connection.collection('locks').deleteMany({}); });
afterAll(disconnectDb);

describe('one worker at a time', () => {
  it('lets the first worker in and turns the second away while the first is alive', async () => {
    const now = new Date();
    expect(await acquireWorkerLock('a', now)).toBe('a');
    expect(await acquireWorkerLock('b', now)).toBeNull();
  });
  it('lets the same worker keep its lock, and a new one in once the old one stops beating', async () => {
    const start = new Date();
    await acquireWorkerLock('a', start);
    expect(await acquireWorkerLock('a', new Date(start.getTime() + 1000))).toBe('a');
    const later = new Date(start.getTime() + 1000 + STALE_AFTER_MS + 1000);
    expect(await acquireWorkerLock('b', later)).toBe('b');
  });
  it('records heartbeats and frees the lock on release', async () => {
    const now = new Date();
    await acquireWorkerLock('a', now);
    await beat('a', now);
    expect((await workerHeartbeat())!.heartbeatAt).toEqual(now);
    await releaseWorkerLock('a');
    expect(await workerHeartbeat()).toBeNull();
    expect(await acquireWorkerLock('b', now)).toBe('b');
  });
});
