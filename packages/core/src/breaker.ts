// Circuit breaker. After several failures in a row, calls to a service are paused; after the pause one test
// call is let through. Success resumes normal work, failure pauses for longer. The state is kept in the
// database, so it holds across runs and restarts.
import mongoose, { Schema } from 'mongoose';
import { logEvent } from './log';

export const FAILURES_TO_OPEN = 5;
export const FIRST_PAUSE_MS = 5 * 60_000;
export const LONGEST_PAUSE_MS = 6 * 3600_000;

const breakerSchema = new Schema({
  _id: { type: String, required: true },
  failures: { type: Number, default: 0 },
  /** Set while the circuit is open: no calls before this time. */
  retryAt: { type: Date, default: null },
  openedAt: { type: Date, default: null },
  lastError: String,
}, { versionKey: false });
export const Breaker = mongoose.model('Breaker', breakerSchema);

export class CircuitOpenError extends Error {
  constructor(public service: string, public retryAt: Date) {
    super(`${service} is paused after repeated failures; next try after ${retryAt.toISOString()}`);
  }
}

/** Throws while the circuit is open. When the pause is over, only the first caller gets through as the test. */
export async function assertClosed(name: string, now = new Date()) {
  const state = await Breaker.findById(name).lean();
  if (!state?.retryAt) return;
  if (state.retryAt > now) throw new CircuitOpenError(name, state.retryAt);
  const next = new Date(now.getTime() + FIRST_PAUSE_MS);
  const claimed = await Breaker.findOneAndUpdate({ _id: name, retryAt: { $lte: now } }, { retryAt: next });
  if (!claimed) throw new CircuitOpenError(name, next);
}

export async function recordSuccess(name: string) {
  const before = await Breaker.findOneAndDelete({ _id: name }).lean();
  if (before?.retryAt) logEvent('circuit.closed', { service: name });
}

export async function recordFailure(name: string, message: string, now = new Date()) {
  const state = await Breaker.findOneAndUpdate(
    { _id: name }, { $inc: { failures: 1 }, $set: { lastError: message.slice(0, 300) } },
    { upsert: true, returnDocument: 'after' },
  ).lean();
  if (!state || state.failures < FAILURES_TO_OPEN) return;
  const pause = Math.min(FIRST_PAUSE_MS * 2 ** (state.failures - FAILURES_TO_OPEN), LONGEST_PAUSE_MS);
  const retryAt = new Date(now.getTime() + pause);
  await Breaker.updateOne({ _id: name }, { retryAt, openedAt: state.openedAt ?? now });
  logEvent('circuit.open', { service: name, failures: state.failures, retryAt: retryAt.toISOString(), error: message.slice(0, 200) });
}

/**
 * Runs one call through the circuit named `name`. `isOutage` says whether an error means the service is in
 * trouble; any other error shows it answered, so it counts as working.
 */
export async function guard<T>(name: string, work: () => Promise<T>, isOutage: (error: unknown) => boolean, clock = () => new Date()): Promise<T> {
  await assertClosed(name, clock());
  let result: T;
  try {
    result = await work();
  } catch (error) {
    if (isOutage(error)) await recordFailure(name, (error as Error).message, clock());
    else await recordSuccess(name);
    throw error;
  }
  await recordSuccess(name);
  return result;
}
