// Keeps the AI within the monthly budget set in the dashboard. Spending is counted from the tokens each run used.
import { Run, Settings } from './models';

const INDIA = 'Asia/Kolkata';

export async function getSettings() {
  const found = await Settings.findById('app').lean();
  return {
    aiMonthlyBudgetRupees: found?.aiMonthlyBudgetRupees ?? 0,
    aiDailyBudgetRupees: found?.aiDailyBudgetRupees ?? 0,
    aiSortingOn: found?.aiSortingOn ?? true,
    aiReadingOn: found?.aiReadingOn ?? true,
    aiSortPerRun: found?.aiSortPerRun ?? 1000,
    aiReadPerRun: found?.aiReadPerRun ?? 40,
    usdPerMillionInput: found?.usdPerMillionInput ?? 0.75,
    usdPerMillionOutput: found?.usdPerMillionOutput ?? 3.75,
    rupeesPerUsd: found?.rupeesPerUsd ?? 95,
    clearFilesEnabled: found?.clearFilesEnabled ?? false,
    clearFilesDaysAfterClose: found?.clearFilesDaysAfterClose ?? 0,
    deleteTendersEnabled: found?.deleteTendersEnabled ?? false,
    deleteTendersMonthsAfterClose: found?.deleteTendersMonthsAfterClose ?? 3,
  };
}

/** First moment of the current month in India time. */
export function startOfMonth(now = new Date()): Date {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: INDIA, year: 'numeric', month: '2-digit' }).formatToParts(now);
  const year = parts.find((p) => p.type === 'year')!.value;
  const month = parts.find((p) => p.type === 'month')!.value;
  return new Date(`${year}-${month}-01T00:00:00+05:30`);
}

/** First moment of today in India time. */
export function startOfDay(now = new Date()): Date {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: INDIA, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now);
  const get = (type: string) => parts.find((p) => p.type === type)!.value;
  return new Date(`${get('year')}-${get('month')}-${get('day')}T00:00:00+05:30`);
}

/**
 * Cached input is priced as normal input until its discounted price is confirmed, so the budget can only
 * over-count spending, never under-count it. `cachedInputTokens` is recorded separately to measure the saving.
 */
export function rupeesFor(inputTokens: number, outputTokens: number, s: Awaited<ReturnType<typeof getSettings>>) {
  return ((inputTokens * s.usdPerMillionInput + outputTokens * s.usdPerMillionOutput) / 1e6) * s.rupeesPerUsd;
}

/**
 * Whether another AI call may be made now, and what has been spent. Gated on BOTH the monthly budget and,
 * when set, the daily cap — so a monthly budget is spent steadily across the month instead of all at once,
 * leaving headroom for each day's new tenders. A run's cost is attributed to the day it started.
 */
export async function aiGate(now = new Date()) {
  const s = await getSettings();
  const dayStart = startOfDay(now);
  const runs = await Run.find({ stage: { $in: ['sort', 'extract'] }, startedAt: { $gte: startOfMonth(now) } })
    .select('counts startedAt').lean();
  let spent = 0;
  let spentToday = 0;
  for (const r of runs) {
    const c = r.counts as Record<string, number>;
    const cost = rupeesFor(c.inputTokens ?? 0, c.outputTokens ?? 0, s);
    spent += cost;
    if (r.startedAt >= dayStart) spentToday += cost;
  }
  const underMonth = s.aiMonthlyBudgetRupees > 0 && spent < s.aiMonthlyBudgetRupees;
  const underDay = s.aiDailyBudgetRupees <= 0 || spentToday < s.aiDailyBudgetRupees;
  return { allowed: underMonth && underDay, spent, budget: s.aiMonthlyBudgetRupees, spentToday, dailyBudget: s.aiDailyBudgetRupees };
}
