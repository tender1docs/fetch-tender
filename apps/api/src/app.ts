import { existsSync } from 'node:fs';
import { join } from 'node:path';
import compression from 'compression';
import cookieParser from 'cookie-parser';
import express, { type ErrorRequestHandler } from 'express';
import helmet from 'helmet';
import { ZodError } from 'zod';
import { adminRoutes } from './admin';
import { auth, type AuthOptions } from './auth';
import { HttpError } from './errors';
import { ssoRoutes, type SsoOptions } from './sso';
import { tenderRoutes } from './tenders';
import { healthRoutes } from './health';

export function createApp(options: AuthOptions & { webDir?: string; sso?: SsoOptions | null }) {
  const app = express();
  // Lists and the dashboard's code shrink to about a quarter on the way to the browser.
  app.use(compression());
  app.use(helmet({ contentSecurityPolicy: { directives: { upgradeInsecureRequests: options.secureCookie ? [] : null } }, hsts: options.secureCookie }));
  app.use(express.json({ limit: '200kb' }));
  app.use(cookieParser());

  const { router: authRouter, requireUser, requireAdmin } = auth(options);
  app.use('/api', (req, _res, next) => {
    // Other websites cannot send JSON here, which blocks forged requests.
    if (!['GET', 'HEAD'].includes(req.method) && !req.is('application/json') && req.path !== '/auth/logout') {
      throw new HttpError(415, 'send JSON');
    }
    next();
  });
  app.use('/api', healthRoutes());
  app.use('/api/auth', authRouter);
  app.use('/api/admin', requireUser, requireAdmin, adminRoutes());
  app.use('/api', requireUser, tenderRoutes());
  app.use('/api', () => { throw new HttpError(404, 'not found'); });

  // MyHE single sign-on handoff (public): completes the login, starts a session, then sends the user into the app.
  if (options.sso) app.use('/sso', ssoRoutes(options.sso, options));

  if (options.webDir && existsSync(options.webDir)) {
    app.use(express.static(options.webDir));
    app.use((req, res, next) => (req.method === 'GET' ? res.sendFile(join(options.webDir!, 'index.html')) : next()));
  }

  const onError: ErrorRequestHandler = (error, _req, res, _next) => {
    if (error instanceof ZodError) {
      return void res.status(400).json({ error: error.issues.map((i) => `${i.path.join('.') || 'input'}: ${i.message}`).join('; ') });
    }
    const status = error instanceof HttpError ? error.status : error.status ?? error.statusCode ?? 500;
    if (status >= 500) console.error(error);
    res.status(status).json({ error: status >= 500 ? 'something went wrong on the server' : error.message });
  };
  app.use(onError);
  return app;
}
