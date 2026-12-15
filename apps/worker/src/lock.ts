// Only one worker may run at a time. The worker keeps a heartbeat; a worker that stops is replaced after a while.
import { randomUUID } from 'node:crypto';
import mongoose from 'mongoose';

const LOCK_ID = 'worker';
export const STALE_AFTER_MS = 2 * 60_000;
export const HEARTBEAT_MS = 30_000;

const locks = () => mongoose.connection.collection('locks');

/** Takes the lock if nobody holds it, or the holder has stopped beating. Returns false if another worker is alive. */
export async function acquireWorkerLock(owner = randomUUID(), now = new Date()) {
  const stale = new Date(now.getTime() - STALE_AFTER_MS);
  try {
    await locks().updateOne(
      { _id: LOCK_ID as never, $or: [{ heartbeatAt: { $lt: stale } }, { owner }] },
      { $set: { owner, heartbeatAt: now, startedAt: now } },
      { upsert: true },
    );
    return owner;
  } catch (error) {
    // A duplicate key means another worker holds a fresh lock.
    if ((error as { code?: number }).code === 11000) return null;
    throw error;
  }
}

/** Returns false when the lock now belongs to someone else, or is gone. */
export async function beat(owner: string, now = new Date()) {
  const result = await locks().updateOne({ _id: LOCK_ID as never, owner }, { $set: { heartbeatAt: now } });
  return result.matchedCount === 1;
}

/** After a crash the old lock looks alive for a while, so a new worker waits for it to go stale. */
export async function waitForWorkerLock(
  { timeoutMs = STALE_AFTER_MS + HEARTBEAT_MS, everyMs = 10_000, shouldStop = (): boolean => false } = {},
) {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const owner = await acquireWorkerLock();
    if (owner || shouldStop() || Date.now() >= until) return owner;
    await new Promise((r) => setTimeout(r, everyMs));
  }
}

/** Keeps the heartbeat going, and calls `onLost` when this worker can no longer be sure it is the only one. */
export function keepWorkerLock(owner: string, onLost: (reason: string) => void, { everyMs = HEARTBEAT_MS, staleMs = STALE_AFTER_MS } = {}) {
  let confirmed = Date.now();
  const timer = setInterval(async () => {
    try {
      if (!(await beat(owner))) onLost('the lock belongs to another worker');
      else confirmed = Date.now();
    } catch (error) {
      if (Date.now() - confirmed >= staleMs) onLost(`could not confirm the lock: ${(error as Error).message}`);
    }
  }, everyMs);
  return () => clearInterval(timer);
}

export async function releaseWorkerLock(owner: string) {
  await locks().deleteOne({ _id: LOCK_ID as never, owner });
}

export async function workerHeartbeat() {
  return locks().findOne({ _id: LOCK_ID as never }, { projection: { heartbeatAt: 1, startedAt: 1, _id: 0 } });
}
