import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { aiGate, config, connectDb, disconnectDb, Run, Settings, startOfMonth } from '@tender/core';
import { readWithAi, sortWithAi } from '../src/jobs';

beforeAll(async () => {
  const db = await connectDb(process.env.TEST_MONGO_URL ?? 'mongodb://127.0.0.1:27017/tender_test_budget');
  await db.dropDatabase();
});
beforeEach(async () => { await Promise.all([Run.deleteMany({}), Settings.deleteMany({})]); });
afterAll(disconnectDb);

describe('AI monthly budget', () => {
  it('is off until a budget is set', async () => {
    expect((await aiGate()).allowed).toBe(false);
  });
  it('allows calls while spending is under budget, and stops once it is reached', async () => {
    await Settings.create({ _id: 'app', aiMonthlyBudgetRupees: 50 });
    await Run.create({ siteKey: 'a', stage: 'extract', startedAt: new Date(), counts: { inputTokens: 100_000, outputTokens: 10_000 } });
    const under = await aiGate();
    expect(under.allowed).toBe(true);
    expect(under.spent).toBeGreaterThan(0);
    await Run.create({ siteKey: 'a', stage: 'sort', startedAt: new Date(), counts: { inputTokens: 10_000_000, outputTokens: 1_000_000 } });
    expect((await aiGate()).allowed).toBe(false);
  });
  it('counts only this month', async () => {
    await Settings.create({ _id: 'app', aiMonthlyBudgetRupees: 1 });
    const lastMonth = new Date(startOfMonth().getTime() - 86_400_000);
    await Run.create({ siteKey: 'a', stage: 'extract', startedAt: lastMonth, counts: { inputTokens: 10_000_000, outputTokens: 10_000_000 } });
    expect((await aiGate()).allowed).toBe(true);
  });
});

describe('the AI switches', () => {
  const site = { key: 'a', baseUrl: 'https://example.invalid/', connectorId: 'apeproc-family' };
  it('does nothing unless the switch is on and there is a budget', async () => {
    // An unknown provider makes any attempt to use the AI fail loudly, so no real call can happen.
    config.LLM_PROVIDER = 'none';
    await sortWithAi(site);
    await readWithAi(site);
    await Settings.create({ _id: 'app', aiMonthlyBudgetRupees: 100, aiSortingOn: false, aiReadingOn: false });
    await sortWithAi(site);
    await Settings.updateOne({ _id: 'app' }, { aiMonthlyBudgetRupees: 0, aiSortingOn: true, aiReadingOn: true });
    await sortWithAi(site);
    await readWithAi(site);
    expect(await Run.countDocuments()).toBe(0);
    await Settings.updateOne({ _id: 'app' }, { aiMonthlyBudgetRupees: 100 });
    await expect(readWithAi(site)).rejects.toThrow('unknown LLM_PROVIDER');
  });
});

