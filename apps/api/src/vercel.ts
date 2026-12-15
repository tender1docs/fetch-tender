// The dashboard and its API on Vercel. The scheduler does not run here: it needs a machine that stays on.
import type { IncomingMessage, ServerResponse } from 'node:http';
import { config, connectDb } from '@tender/core';
import { guardDrive } from '@tender/worker';
import { createApp } from './app';

// Refuses to start half set up, and never falls into a database shared with another app.
if (config.JWT_SECRET.length < 32) throw new Error('JWT_SECRET must be set, with at least 32 characters');
if (!/^mongodb(\+srv)?:\/\/[^/]+\/[^/?]+/.test(config.MONGO_URL)) throw new Error('MONGO_URL must name a database, for example .../tender');

const app = createApp({ secret: config.JWT_SECRET, secureCookie: true });
guardDrive();
let connected: Promise<unknown> | undefined;

export default async function handler(req: IncomingMessage, res: ServerResponse) {
  try {
    await (connected ??= connectDb(config.MONGO_URL));
  } catch (error) {
    connected = undefined;
    console.error('database connection failed:', (error as Error).name);
    res.statusCode = 503;
    res.setHeader('Content-Type', 'application/json');
    return res.end(JSON.stringify({ error: 'the database cannot be reached' }));
  }
  app(req as never, res as never);
}
