// Numbers that show how the system is doing: scheduler, job queue, steps, AI spend, paused services and backups.
import mongoose from 'mongoose';
import { aiGate, Breaker, hiddenSiteKeys, Job, Run } from '@tender/core';

const DAY = 86_400_000;
const ALIVE_WITHIN_MS = 2 * 60_000;

export async function systemStatus(now = new Date()) {
  const since = new Date(now.getTime() - DAY);
  const hidden = await hiddenSiteKeys();
  const [lock, waiting, retrying, running, failedJobs, steps, breakers, gate, backup] = await Promise.all([
    mongoose.connection.collection('locks').findOne({ _id: 'worker' as never }),
    Job.countDocuments({ status: 'queued', $or: [{ runAfter: null }, { runAfter: { $lte: now } }] }),
    Job.countDocuments({ status: 'queued', runAfter: { $gt: now } }),
    Job.countDocuments({ status: 'running' }),
    Job.countDocuments({ status: 'failed', finishedAt: { $gte: since } }),
    Run.aggregate<{ _id: string; runs: number; failed: number; withProblems: number; averageMs: number | null; longestMs: number | null }>([
      { $match: { startedAt: { $gte: since }, siteKey: { $nin: hidden } } },
      { $group: {
        _id: '$stage', runs: { $sum: 1 },
        failed: { $sum: { $cond: [{ $eq: ['$status', 'failed'] }, 1, 0] } },
        withProblems: { $sum: { $cond: [{ $eq: ['$status', 'partial'] }, 1, 0] } },
        averageMs: { $avg: { $subtract: ['$finishedAt', '$startedAt'] } },
        longestMs: { $max: { $subtract: ['$finishedAt', '$startedAt'] } },
      } },
      { $sort: { _id: 1 } },
    ]),
    Breaker.find({ _id: { $nin: hidden.map((key) => `website:${key}`) } }).sort({ _id: 1 }).lean(),
    aiGate(now),
    Run.findOne({ stage: 'backup', status: 'ok' }).sort({ startedAt: -1 }).select('startedAt').lean(),
  ]);
  const lastSeen: Date | null = lock?.heartbeatAt ?? null;
  return {
    scheduler: { alive: !!lastSeen && now.getTime() - new Date(lastSeen).getTime() < ALIVE_WITHIN_MS, lastSeen },
    jobs: { waiting, retrying, running, failedLastDay: failedJobs },
    stepsLastDay: steps.map(({ _id, ...rest }) => ({ stage: _id, ...rest })),
    circuits: breakers.map((b) => ({
      service: b._id, failures: b.failures, paused: !!b.retryAt && b.retryAt > now, retryAt: b.retryAt ?? null, lastError: b.lastError ?? '',
    })),
    ai: { spentThisMonth: Math.round(gate.spent * 100) / 100, budget: gate.budget },
    lastBackupAt: backup?.startedAt ?? null,
  };
}
