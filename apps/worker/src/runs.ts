import { ListStoppedError } from '@tender/connectors';
import { Run } from '@tender/core';
import { markAlive } from './watchdog';

export interface RunLog {
  counts: Record<string, number>;
  error(message: string): void;
  problems(): number;
  add(counter: string, by?: number): void;
  /** Replaces a number, for progress such as "departments read so far". */
  set(counter: string, value: number): void;
}

/** How often a running step saves its numbers, so the Activity page shows progress while it works. */
export const PROGRESS_EVERY_MS = 15_000;

/** Records what a pipeline stage did, so failures stay visible in the dashboard. */
export async function withRun<T>(siteKey: string, stage: string, work: (log: RunLog) => Promise<T>, progressEveryMs = PROGRESS_EVERY_MS) {
  const run = await Run.create({ siteKey, stage, startedAt: new Date() });
  const counts: Record<string, number> = {};
  const errorMessages: string[] = [];
  let failures = 0;
  const log: RunLog = {
    counts,
    problems: () => failures,
    add: (counter, by = 1) => { markAlive(); counts[counter] = (counts[counter] ?? 0) + by; },
    set: (counter, value) => { markAlive(); counts[counter] = value; },
    error: (message) => {
      markAlive();
      failures++;
      if (errorMessages.length < 50) errorMessages.push(message.slice(0, 500));
    },
  };
  // Only while the step is still running, so a late save can never overwrite the final numbers.
  const progress = setInterval(() => {
    Run.updateOne({ _id: run._id, status: 'running' }, { counts: { ...counts, errors: failures }, errorMessages: [...errorMessages] })
      .catch(() => {});
  }, progressEveryMs);
  progress.unref();
  const finish = (status: 'ok' | 'partial' | 'failed' | 'stopped') => {
    clearInterval(progress);
    return Run.updateOne({ _id: run._id }, { status, finishedAt: new Date(), counts: { ...counts, errors: failures }, errorMessages });
  };
  try {
    const result = await work(log);
    const status = failures ? ('partial' as const) : ('ok' as const);
    await finish(status);
    return { result, status, counts, errorMessages };
  } catch (error) {
    // Asked to stop: what was saved is kept and the next start continues. That is not a failure.
    if (error instanceof ListStoppedError) {
      if (errorMessages.length < 50) errorMessages.push(error.message.slice(0, 500));
      await finish('stopped');
      throw error;
    }
    log.error((error as Error).message);
    await finish('failed');
    throw error;
  }
}
