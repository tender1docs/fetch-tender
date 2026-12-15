import argon2 from 'argon2';
import { Router, type NextFunction, type Request, type Response } from 'express';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { User } from '@tender/core';
import { HttpError } from './errors';

const COOKIE = 'session';
const SESSION_SECONDS = 12 * 3600;
const MAX_FAILURES = 8;
const LOCK_MS = 15 * 60_000;

export interface AuthOptions {
  secret: string;
  secureCookie: boolean;
}

export interface SessionUser {
  id: string;
  email: string;
  name: string;
  role: 'admin' | 'member';
}

declare module 'express-serve-static-core' {
  interface Request { user?: SessionUser }
}

export const passwordSchema = z.string().min(10, 'password needs at least 10 characters').max(200);
export const hashPassword = (password: string) => argon2.hash(password);

const publicUser = (u: any): SessionUser => ({ id: String(u._id), email: u.email, name: u.name ?? '', role: u.role });

/** Issues the signed session cookie for a user. Shared by password login and the MyHE SSO handoff. */
export function issueSession(res: Response, user: { id: string; tokenVersion: number }, { secret, secureCookie }: AuthOptions) {
  const token = jwt.sign({ v: user.tokenVersion }, secret, { subject: user.id, expiresIn: SESSION_SECONDS, algorithm: 'HS256' });
  res.cookie(COOKIE, token, { httpOnly: true, sameSite: 'strict', secure: secureCookie, path: '/', maxAge: SESSION_SECONDS * 1000 });
}

export function auth({ secret, secureCookie }: AuthOptions) {
  if (secret.length < 32) throw new Error('JWT_SECRET must be at least 32 characters');
  const failures = new Map<string, { count: number; until: number }>();
  // Compared against when the email is unknown, so both cases take equally long.
  const decoy = argon2.hash('no such user');
  const cookie = { httpOnly: true, sameSite: 'strict' as const, secure: secureCookie, path: '/' };

  async function requireUser(req: Request, _res: Response, next: NextFunction) {
    let claims: { sub: string; v: number };
    try {
      claims = jwt.verify(req.cookies?.[COOKIE] ?? '', secret, { algorithms: ['HS256'] }) as any;
    } catch {
      throw new HttpError(401, 'please sign in');
    }
    // Read on every request, so disabling a user takes effect at once.
    const user = await User.findById(claims.sub).lean();
    if (!user || !user.enabled || user.tokenVersion !== claims.v) throw new HttpError(401, 'please sign in');
    req.user = publicUser(user);
    next();
  }

  function requireAdmin(req: Request, _res: Response, next: NextFunction) {
    if (req.user?.role !== 'admin') throw new HttpError(403, 'only an admin can do this');
    next();
  }

  const router = Router();
  router.post('/login', async (req, res) => {
    const { email, password } = z.object({ email: z.string().max(200), password: z.string().max(200) }).parse(req.body);
    const key = `${req.ip}|${email.toLowerCase()}`;
    const record = failures.get(key);
    if (record && record.count >= MAX_FAILURES && record.until > Date.now()) {
      throw new HttpError(429, 'too many attempts; try again in 15 minutes');
    }
    const user = await User.findOne({ email: email.toLowerCase().trim() }).lean();
    const ok = await argon2.verify(user?.passwordHash ?? (await decoy), password);
    if (!user || !user.enabled || !ok) {
      if (failures.size > 10_000) failures.clear();
      const count = record && record.until > Date.now() ? record.count + 1 : 1;
      failures.set(key, { count, until: Date.now() + LOCK_MS });
      throw new HttpError(401, 'wrong email or password');
    }
    failures.delete(key);
    issueSession(res, { id: String(user._id), tokenVersion: user.tokenVersion ?? 0 }, { secret, secureCookie });
    res.json({ user: publicUser(user) });
  });
  router.post('/logout', (_req, res) => { res.clearCookie(COOKIE, cookie).json({ ok: true }); });
  router.get('/me', requireUser, (req, res) => { res.json({ user: req.user }); });

  return { router, requireUser, requireAdmin };
}
