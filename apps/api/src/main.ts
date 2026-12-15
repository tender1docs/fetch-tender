import { fileURLToPath } from 'node:url';
import { config, connectDb, disconnectDb, logEvent } from '@tender/core';
import { guardDrive } from '@tender/worker';
import { createApp } from './app';
import { ssoOptionsFrom } from './sso';

/** Longest wait for requests in progress, such as a large download, before closing anyway. */
const CLOSE_WITHIN_MS = 8000;

await connectDb(config.MONGO_URL);
guardDrive();
const app = createApp({
  secret: config.JWT_SECRET,
  secureCookie: config.COOKIE_SECURE === 'true',
  sso: ssoOptionsFrom(config),
  webDir: fileURLToPath(new URL('../../web/dist', import.meta.url)),
});
const server = app.listen(config.PORT, config.HOST, (error?: Error) => {
  if (error) throw error;
  console.log(`dashboard on http://${config.HOST}:${config.PORT}`);
});

let stopping = false;
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    logEvent('api.stopping', { signal });
    const finish = () => { disconnectDb().finally(() => { logEvent('api.stopped'); process.exit(0); }); };
    setTimeout(finish, CLOSE_WITHIN_MS).unref();
    server.close(finish);
    server.closeIdleConnections();
  });
}
