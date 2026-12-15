// The always-running worker: starts each site's daily fetch and works through the job queue.
import { Cron } from 'croner';
import { config, connectDb, disconnectDb, enqueue, logEvent, Run, Site } from '@tender/core';
import { backupIfDue, dailyBackup } from './dailyBackup';
import { prepareTracking } from './enrich';
import { guardDrive } from './guards';
import { recoverInterrupted, runNextJob } from './jobs';
import { keepWorkerLock, releaseWorkerLock, waitForWorkerLock } from './lock';
import { markAlive, startWatchdog } from './watchdog';
import { announce } from './announce';
import { onWebsiteActivity } from '@tender/connectors';
import { seedSites } from './sites';

const IDLE_MS = 5000;
const CATCH_UP_AFTER_MS = 24 * 3600_000;
const schedules = new Map<string, { expression: string; cron: Cron }>();

let stopping = false;
const sleepers = new Set<() => void>();
const wake = () => { for (const resolve of sleepers) resolve(); };
const idle = () => new Promise<void>((resolve) => {
  const done = () => { clearTimeout(timer); sleepers.delete(done); resolve(); };
  const timer = setTimeout(done, IDLE_MS);
  sleepers.add(done);
});
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    logEvent('worker.stopping', { signal });
    wake();
  });
}

/** Follows schedule changes made in the dashboard. */
async function syncSchedules() {
  const sites = await Site.find({ enabled: true }).select('key schedule').lean();
  for (const [key, entry] of schedules) {
    if (!sites.some((s) => s.key === key && s.schedule === entry.expression)) {
      entry.cron.stop();
      schedules.delete(key);
    }
  }
  for (const site of sites) {
    if (schedules.has(site.key)) continue;
    try {
      const cron = new Cron(site.schedule, { timezone: config.TIMEZONE }, () => {
        enqueue('pipeline', site.key, 'schedule').catch((e) => console.error(site.key, e.message));
      });
      schedules.set(site.key, { expression: site.schedule, cron });
      console.log(`${site.key}: next fetch ${cron.nextRun()?.toISOString()}`);
    } catch (error) {
      console.error(`${site.key}: bad schedule "${site.schedule}": ${(error as Error).message}`);
    }
  }
}

/** A site missed while the server was off is fetched straight away. */
async function catchUp() {
  for (const site of await Site.find({ enabled: true }).select('key').lean()) {
    const recent = await Run.exists({
      siteKey: site.key, stage: 'discover', status: { $in: ['ok', 'partial'] },
      startedAt: { $gt: new Date(Date.now() - CATCH_UP_AFTER_MS) },
    });
    if (!recent) await enqueue('pipeline', site.key, 'catch-up');
  }
}

await connectDb(config.MONGO_URL);
guardDrive();
const owner = await waitForWorkerLock({ shouldStop: () => stopping });
if (!owner) {
  if (!stopping) console.error('another worker is already running; exiting');
  process.exit(stopping ? 0 : 1);
}
const stopBeating = keepWorkerLock(owner, (reason) => {
  // Stopping at once is the point: two schedulers must never work side by side.
  logEvent('worker.lock_lost', { reason });
  process.exit(1);
});
await seedSites();
await prepareTracking();
await recoverInterrupted();
await syncSchedules();
const backups = new Cron('30 2 * * *', { timezone: config.TIMEZONE }, () => { void dailyBackup(); });
/** Closing-soon warnings are checked hourly, not only at each site's daily fetch, so a tender closing tomorrow is flagged today. */
const closingChecks = new Cron('5 * * * *', { timezone: config.TIMEZONE }, () => {
  void (async () => {
    for (const site of await Site.find({ enabled: true }).select('key').lean()) {
      try { await announce(site.key); } catch (error) { console.error('closing check', site.key, (error as Error).message); }
    }
  })();
});
await backupIfDue();
await catchUp();
const syncing = setInterval(() => syncSchedules().catch((e) => console.error(e.message)), 60_000);
console.log('worker started');

/** One lane of work. Several lanes fetch different websites at the same time. */
async function lane() {
  while (!stopping) {
    try {
      if (!(await runNextJob(undefined, () => stopping))) await idle();
    } catch (error) {
      console.error('worker error:', (error as Error).message);
      await idle();
    }
  }
}
onWebsiteActivity(markAlive);
startWatchdog(config.WORKER_STALL_MINUTES);
logEvent('worker.lanes', { jobsAtOnce: config.WORKER_PARALLEL_JOBS });
await Promise.all(Array.from({ length: config.WORKER_PARALLEL_JOBS }, lane));

clearInterval(syncing);
backups.stop();
closingChecks.stop();
for (const { cron } of schedules.values()) cron.stop();
stopBeating();
await releaseWorkerLock(owner);
await disconnectDb();
logEvent('worker.stopped');
process.exit(0);
