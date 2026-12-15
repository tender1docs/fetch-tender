// Exit code 0 when the scheduler has beaten recently. Used by Docker.
import { config, connectDb, disconnectDb } from '@tender/core';
import { STALE_AFTER_MS, workerHeartbeat } from './lock';

try {
  await connectDb(config.MONGO_URL);
  const beat = await workerHeartbeat();
  const alive = !!beat && Date.now() - new Date(beat.heartbeatAt).getTime() < STALE_AFTER_MS;
  await disconnectDb();
  process.exit(alive ? 0 : 1);
} catch {
  process.exit(1);
}
