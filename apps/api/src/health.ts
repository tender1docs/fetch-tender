// Public health check: only says whether the database and the scheduler are alive. No tender data.
import { Router } from 'express';
import mongoose from 'mongoose';

const ALIVE_WITHIN_MS = 2 * 60_000;

export function healthRoutes(now = () => new Date()) {
  const router = Router();
  router.get('/health', async (_req, res) => {
    let database = 'ok';
    try {
      await mongoose.connection.db!.admin().ping();
    } catch {
      database = 'down';
    }
    const beat = database === 'ok'
      ? await mongoose.connection.collection('locks').findOne({ _id: 'worker' as never }, { projection: { heartbeatAt: 1 } })
      : null;
    const last = beat?.heartbeatAt ?? null;
    const scheduler = last && now().getTime() - new Date(last).getTime() < ALIVE_WITHIN_MS ? 'ok' : 'down';
    const healthy = database === 'ok' && scheduler === 'ok';
    res.status(healthy ? 200 : 503).json({ status: healthy ? 'ok' : 'problem', database, scheduler, schedulerLastSeen: last });
  });
  return router;
}
