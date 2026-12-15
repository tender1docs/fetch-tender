import { ListStoppedError, type SiteConfig } from '@tender/connectors';
import { config, getSettings, Job, logEvent, Run } from '@tender/core';
import type { LlmProvider } from '@tender/llm';
import { discover } from './discover';
import { enrich, track } from './enrich';
import { extractSite } from './extract';
import { providerFromConfig } from './llm';
import { matchSite } from './match';
import { warnAiDown } from './aiAlert';
import { announce } from './announce';
import { cleanup } from './cleanup';
import { sortSite } from './sort';
import { warnSystem } from './systemAlert';
import { loadSites } from './sites';
import { jobRunning, markAlive } from './watchdog';
import { withRun } from './runs';

export interface Steps {
  discover(site: SiteConfig, shouldStop?: () => boolean): Promise<unknown>;
  sort(site: SiteConfig): Promise<unknown>;
  match(siteKey: string, onlyChanged?: boolean): Promise<unknown>;
  enrich(site: SiteConfig): Promise<unknown>;
  track(site: SiteConfig, since: Date): Promise<unknown>;
  extract(site: SiteConfig): Promise<unknown>;
  announce(siteKey: string): Promise<unknown>;
  cleanup(siteKey: string): Promise<unknown>;
}

/** Runs one piece of work after the previous one finished. */
export function oneAtATime() {
  let last: Promise<unknown> = Promise.resolve();
  return <T>(work: () => Promise<T>): Promise<T> => {
    const next = last.then(work, work);
    last = next.catch(() => {});
    return next;
  };
}

/**
 * AI steps take turns even when websites are fetched side by side, so AI spending and its pace stay what
 * they were with one website at a time, and the monthly budget is checked before each reading as before.
 */
const aiLane = oneAtATime();
/** Picking the next job, one at a time, so two jobs for the same website can never start together. */
const claimLane = oneAtATime();

async function withAi(siteKey: string, stage: string, work: (provider: LlmProvider) => Promise<unknown>) {
  return aiLane(() => withAiNow(siteKey, stage, work));
}

async function withAiNow(siteKey: string, stage: string, work: (provider: LlmProvider) => Promise<unknown>) {
  let provider: LlmProvider;
  try {
    provider = providerFromConfig();
  } catch (error) {
    // Recorded as a failed run so a missing AI setting shows up in the dashboard.
    await withRun(siteKey, stage, async () => { throw error; }).catch(() => {});
    await warnAiDown((error as Error).message);
    throw error;
  }
  // Every finished AI answer shows the worker is alive: a single big tender can take many minutes.
  const alive = { ...provider, generateJson: async (request: Parameters<LlmProvider['generateJson']>[0]) => { const out = await provider.generateJson(request); markAlive(); return out; } } as LlmProvider;
  await work(alive);
}

/** Whether a step runs is decided in the dashboard's Settings: its switch, a budget above zero and a limit. */
export async function readWithAi(site: SiteConfig) {
  const s = await getSettings();
  if (!s.aiReadingOn || !s.aiMonthlyBudgetRupees || !s.aiReadPerRun) return;
  await withAi(site.key, 'extract', (provider) => extractSite(site, provider, s.aiReadPerRun));
}

export async function sortWithAi(site: SiteConfig) {
  const s = await getSettings();
  if (!s.aiSortingOn || !s.aiMonthlyBudgetRupees || !s.aiSortPerRun) return;
  await withAi(site.key, 'sort', (provider) => sortSite(site, provider, s.aiSortPerRun));
}

const realSteps: Steps = {
  discover,
  sort: sortWithAi,
  match: matchSite,
  enrich: (site) => enrich(site, { limit: config.ENRICH_MAX_TENDERS_PER_RUN }),
  track,
  extract: readWithAi,
  announce,
  cleanup,
};

/** How long to wait before each retry of a failed job. After the last one it waits for the next daily run. */
export const RETRY_AFTER_MS = [5, 30, 120].map((minutes) => minutes * 60_000);

interface JobLike { type: 'pipeline' | 'rematch'; siteKey: string; requestedBy?: string | null }

/** Puts a job back in the queue, unless one like it is already waiting. */
async function requeue(job: JobLike, attempts: number, runAfter: Date | null) {
  try {
    await Job.updateOne(
      { type: job.type, siteKey: job.siteKey, status: 'queued' },
      { $setOnInsert: { requestedBy: job.requestedBy ?? 'retry', attempts, runAfter } }, { upsert: true },
    );
  } catch (error) {
    if ((error as { code?: number }).code !== 11000) throw error;
  }
}

/** Peak memory and the CPU time the worker used while a job ran. */
function measure() {
  const cpu = process.cpuUsage();
  let peakRss = process.memoryUsage().rss;
  const sampling = setInterval(() => { peakRss = Math.max(peakRss, process.memoryUsage().rss); }, 5000);
  sampling.unref();
  return (parallel: number) => {
    clearInterval(sampling);
    peakRss = Math.max(peakRss, process.memoryUsage().rss);
    const used = process.cpuUsage(cpu);
    return { cpuSeconds: Math.round((used.user + used.system) / 1e4) / 100, peakMemoryMb: Math.round(peakRss / 1048576), jobsAtOnce: parallel };
  };
}

/** Websites with a job running right now, in this worker. */
const busySites = new Set<string>();

/** Runs the oldest waiting job of a website that has none running. Returns false when there is nothing to do. */
export async function runNextJob(steps: Steps = realSteps, shouldStop: () => boolean = () => false): Promise<boolean> {
  const job = await claimLane(async () => {
    const claimed = await Job.findOneAndUpdate(
      { status: 'queued', siteKey: { $nin: [...busySites] }, $or: [{ runAfter: null }, { runAfter: { $lte: new Date() } }] },
      { status: 'running', startedAt: new Date() }, { sort: { createdAt: 1 }, returnDocument: 'after' },
    );
    if (claimed) busySites.add(claimed.siteKey);
    return claimed;
  });
  if (!job) return false;
  try {
    return await runJob(job, steps, shouldStop);
  } finally {
    busySites.delete(job.siteKey);
  }
}

async function runJob(job: InstanceType<typeof Job>, steps: Steps, shouldStop: () => boolean) {
  jobRunning(1);
  try {
    return await runJobWatched(job, steps, shouldStop);
  } finally {
    jobRunning(-1);
  }
}

async function runJobWatched(job: InstanceType<typeof Job>, steps: Steps, shouldStop: () => boolean) {
  const usage = measure();
  const problems: string[] = [];
  let cutShort = false;
  const runId = String(job._id);
  logEvent('job.start', { runId, type: job.type, site: job.siteKey });
  /** A failed step is noted and the later ones still work on what is already stored. */
  const attempt = async (name: string, work: () => Promise<unknown>) => {
    // Asked to stop: the step in progress finishes, and no new one starts.
    if (cutShort || (name !== 'job' && shouldStop())) { cutShort = true; return; }
    const started = Date.now();
    markAlive();
    logEvent('step.start', { runId, site: job.siteKey, step: name });
    try {
      await work();
      logEvent('step.done', { runId, site: job.siteKey, step: name, ms: Date.now() - started });
    } catch (error) {
      // The step stopped between two parts because the worker was asked to stop: nothing went wrong.
      if (error instanceof ListStoppedError) { cutShort = true; return; }
      problems.push(`${name}: ${(error as Error).message}`);
      logEvent('step.failed', { runId, site: job.siteKey, step: name, ms: Date.now() - started, error: (error as Error).message });
    }
  };
  await attempt('job', async () => {
    const [site] = await loadSites(job.siteKey);
    if (job.type === 'pipeline') await attempt('discover', () => steps.discover(site!, shouldStop));
    await attempt('sort', () => steps.sort(site!));
    // The daily run checks only what changed; a keyword or site edit ("rematch") checks every tender.
    await attempt('match', () => steps.match(site!.key, job.type === 'pipeline'));
    await attempt('enrich', () => steps.enrich(site!));
    if (job.type === 'pipeline') await attempt('track', () => steps.track(site!, job.startedAt!));
    await attempt('extract', () => steps.extract(site!));
    await attempt('announce', () => steps.announce(site!.key));
    await attempt('cleanup', () => steps.cleanup(site!.key));
  });
  const failed = problems.length > 0;
  const status = failed || cutShort ? 'failed' : 'done';
  const error = [...(cutShort ? ['stopped before finishing'] : []), ...problems].join(' | ').slice(0, 1000);
  const resources = usage(busySites.size);
  await Job.updateOne({ _id: job._id }, { status, finishedAt: new Date(), error, resources });
  logEvent('job.finish', { runId, type: job.type, site: job.siteKey, status: cutShort ? 'stopped' : status, problems: problems.length, ...resources });
  const tries = job.attempts ?? 0;
  if (cutShort) {
    // Stopping is not the job's fault, so it does not use up a retry.
    await requeue(job as JobLike, tries, null);
  } else if (failed && tries < RETRY_AFTER_MS.length) {
    const runAfter = new Date(Date.now() + RETRY_AFTER_MS[tries]!);
    await requeue(job as JobLike, tries + 1, runAfter);
    logEvent('job.retry', { runId, site: job.siteKey, attempt: tries + 1, runAfter: runAfter.toISOString() });
  } else if (failed) {
    await warnSystem(`job:${job.siteKey}`, `Fetching keeps failing for "${job.siteKey}"`, `It failed again after every retry and will wait for the next daily run. Problem: ${error}`);
  }
  return true;
}

/**
 * Closes off work that was cut short by a crash or power cut, and queues it again. A job that keeps taking
 * the scheduler down is dropped after the same number of tries as one that fails.
 */
export async function recoverInterrupted() {
  const note = 'interrupted by a restart';
  await Run.updateMany({ status: 'running' }, { status: 'failed', finishedAt: new Date(), $push: { errorMessages: note } });
  const stuck = await Job.find({ status: 'running' }).lean();
  await Job.updateMany({ status: 'running' }, { status: 'failed', finishedAt: new Date(), error: note });
  for (const job of stuck) {
    const tries = job.attempts ?? 0;
    if (tries < RETRY_AFTER_MS.length) await requeue(job as JobLike, tries + 1, null);
    else logEvent('job.dropped', { runId: String(job._id), site: job.siteKey, reason: 'interrupted too many times' });
  }
  return stuck;
}
