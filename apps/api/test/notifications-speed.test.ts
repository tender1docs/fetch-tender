import { afterAll, beforeAll, expect, it } from 'vitest';
import mongoose from 'mongoose';
import { connectDb, disconnectDb, Notification } from '@tender/core';

beforeAll(async () => {
  const db = await connectDb(process.env.TEST_MONGO_URL ?? 'mongodb://127.0.0.1:27017/tender_test_notification_speed');
  await db.dropDatabase();
  const ids = Array.from({ length: 20 }, () => new mongoose.Types.ObjectId());
  await Notification.insertMany(Array.from({ length: 2000 }, (_, i) => ({ tenderId: ids[i % 20], kind: 'new', title: `t${i}` })));
  await Notification.syncIndexes();
});
afterAll(disconnectDb);

it('finds which tenders have alerts without reading every alert', async () => {
  const plan: any = await mongoose.connection.db!.command({ explain: { distinct: 'notifications', key: 'tenderId', query: {} }, verbosity: 'executionStats' });
  expect(plan.executionStats.totalDocsExamined).toBe(0);
  expect(plan.executionStats.totalKeysExamined).toBeLessThan(100);
});
