// A worker that hangs (a website that never answers, a stuck library, a blocked loop) must not sit there for
// ever: it is stopped, the supervisor starts it again, and the interrupted job continues from its save point.
//
// The check runs in its own thread, so it still works when the main thread is blocked. Anything the worker
// does that shows it is alive (a request answered, a count raised, an AI call finished) calls markAlive().
import { Worker } from 'node:worker_threads';

const shared = new Int32Array(new SharedArrayBuffer(8));
/** Index 0: seconds since the epoch of the last sign of life. Index 1: how many jobs are running now. */
const ALIVE = 0, BUSY = 1;

export function markAlive() {
  Atomics.store(shared, ALIVE, Math.floor(Date.now() / 1000));
}

/** Tells the watchdog a job started (+1) or ended (-1). Nothing is watched while no job runs. */
export function jobRunning(delta: 1 | -1) {
  markAlive();
  Atomics.add(shared, BUSY, delta);
}

const WATCHER = `
const { workerData, parentPort } = require('node:worker_threads');
const { shared, stallSeconds, everyMs } = workerData;
const view = new Int32Array(shared);
setInterval(() => {
  if (Atomics.load(view, 1) <= 0) return;
  const quiet = Math.floor(Date.now() / 1000) - Atomics.load(view, 0);
  if (quiet >= stallSeconds) {
    // Written straight to the output: the main thread, which would normally pass it on, may be the one that is stuck.
    require('node:fs').writeSync(2, JSON.stringify({ time: new Date().toISOString(), event: 'worker.stalled', quietSeconds: quiet }) + '\\n');
    // Killed hard on purpose: a stuck worker cannot be asked to stop. The supervisor starts it again.
    process.kill(process.pid, 'SIGKILL');
  }
}, everyMs);
`;

/** Starts the watchdog thread. It dies with the process. */
export function startWatchdog(stallMinutes: number, everyMs = 15_000) {
  markAlive();
  const thread = new Worker(WATCHER, { eval: true, workerData: { shared: shared.buffer, stallSeconds: Math.round(stallMinutes * 60), everyMs } });
  thread.unref();
  return () => void thread.terminate();
}
