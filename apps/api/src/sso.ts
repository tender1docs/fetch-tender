// MyHE single sign-on (consumer side). MyHE (the SSO hub) sends the signed-in user here with a single-use
// code; we swap it for a short-lived RS256 assertion at MyHE's token endpoint, verify that assertion against
// MyHE's published JWKS, and turn it into this dashboard's own session. The user is provisioned locally on
// first sign-in. MyHE is the authority for who may enter (the app grant) and for the admin/member role.
import { createPublicKey, randomBytes, type KeyObject } from 'node:crypto';
import { Router } from 'express';
import jwt from 'jsonwebtoken';
import { User } from '@tender/core';
import { type AuthOptions, hashPassword, issueSession } from './auth';
import { HttpError } from './errors';

export interface SsoOptions {
  issuer: string;
  jwksUrl: string;
  tokenUrl: string;
  clientId: string;
  clientSecret: string;
  audience: string;
}

interface SsoConfig {
  SSO_ENABLED: string;
  MYHE_SSO_ISSUER: string;
  MYHE_SSO_JWKS_URL: string;
  MYHE_SSO_TOKEN_URL: string;
  MYHE_CLIENT_ID: string;
  MYHE_CLIENT_SECRET: string;
  MYHE_SSO_AUDIENCE: string;
}

/** Builds SSO options from config, deriving the JWKS and token URLs from the issuer when not set. Null when off. */
export function ssoOptionsFrom(c: SsoConfig): SsoOptions | null {
  if (c.SSO_ENABLED !== 'true') return null;
  // Trim trailing slashes once and use the normalised value for BOTH url derivation and the issuer (iss) check,
  // so a stray trailing slash in config can't pass JWKS/token lookups yet silently fail assertion verification.
  const issuer = c.MYHE_SSO_ISSUER.replace(/\/+$/, '');
  return {
    issuer,
    jwksUrl: c.MYHE_SSO_JWKS_URL || `${issuer}/.well-known/jwks.json`,
    tokenUrl: c.MYHE_SSO_TOKEN_URL || `${issuer}/api/sso/token`,
    clientId: c.MYHE_CLIENT_ID,
    clientSecret: c.MYHE_CLIENT_SECRET,
    audience: c.MYHE_SSO_AUDIENCE,
  };
}

const EXCHANGE_TIMEOUT_MS = 10_000;

export interface SsoIdentity { email: string; name: string; role: 'admin' | 'member'; nonce?: string }

/** MyHE's app roles map to this app's two roles: Admin -> admin; everything else (Viewer) -> member. */
export const roleFromClaim = (role: unknown): 'admin' | 'member' =>
  String(role).toLowerCase() === 'admin' ? 'admin' : 'member';

type KeyResolver = (kid: string | undefined) => Promise<KeyObject>;

interface Jwk { kid?: string; kty?: string; n?: string; e?: string }

/** Fetches MyHE's JWKS and returns the RSA public key for a given kid. Called once per sign-in (rare). */
export function remoteKeys(jwksUrl: string): KeyResolver {
  return async (kid) => {
    let keys: Jwk[];
    try {
      const resp = await fetch(jwksUrl);
      if (!resp.ok) throw new Error(`status ${resp.status}`);
      ({ keys } = (await resp.json()) as { keys: Jwk[] });
    } catch (error) {
      throw new HttpError(502, `could not fetch MyHE signing keys: ${(error as Error).message}`);
    }
    const jwk = keys?.find((k) => k.kty === 'RSA' && (!kid || k.kid === kid));
    if (!jwk?.n || !jwk.e) throw new HttpError(502, 'MyHE published no usable signing key');
    return createPublicKey({ key: { kty: 'RSA', n: jwk.n, e: jwk.e }, format: 'jwk' });
  };
}

/**
 * Verifies a MyHE RS256 assertion and returns the identity. `resolveKey` maps the token's kid to a public key
 * (a remote JWKS in production, a fixed key in tests). RS256 is pinned and the key is an RSA key object, so an
 * HS256 "alg confusion" forgery or an unsigned (alg=none) token is rejected.
 */
export async function verifyAssertion(
  assertion: string, resolveKey: KeyResolver, opts: { issuer: string; audience: string },
): Promise<SsoIdentity> {
  const decoded = jwt.decode(assertion, { complete: true });
  if (!decoded || typeof decoded === 'string') throw new HttpError(401, 'malformed SSO assertion');
  const key = await resolveKey(decoded.header.kid);
  let payload: jwt.JwtPayload;
  try {
    payload = jwt.verify(assertion, key, {
      algorithms: ['RS256'], issuer: opts.issuer, audience: opts.audience, clockTolerance: 30,
    }) as jwt.JwtPayload;
  } catch (error) {
    throw new HttpError(401, `invalid SSO assertion: ${(error as Error).message}`);
  }
  const email = typeof payload.email === 'string' ? payload.email.toLowerCase().trim() : '';
  if (!email) throw new HttpError(403, 'the MyHE account has no email address');
  return {
    email, name: typeof payload.name === 'string' ? payload.name : '', role: roleFromClaim(payload.role),
    nonce: typeof payload.nonce === 'string' ? payload.nonce : undefined,
  };
}

/** Finds or creates the local user for an SSO identity; keeps the name and role in step with MyHE. */
export async function provisionUser(identity: SsoIdentity) {
  // Sync name + role from MyHE on an existing user, but treat a local disable as a hard lockout that SSO must
  // NOT silently override (MyHE's grant governs access; `enabled:false` is this app's own way to lock someone out).
  const sync = async (user: Awaited<ReturnType<typeof User.findOne>>) => {
    if (!user) return null;
    if (!user.enabled) throw new HttpError(403, 'your access to this app has been disabled');
    if (identity.name) user.name = identity.name;
    user.role = identity.role;
    await user.save();
    return user;
  };
  const existing = await sync(await User.findOne({ email: identity.email }));
  if (existing) return existing;
  try {
    // SSO users have no usable password; a random hash keeps the password-login path closed for them.
    return await User.create({
      email: identity.email, name: identity.name, role: identity.role, enabled: true,
      passwordHash: await hashPassword(randomBytes(32).toString('hex')),
    });
  } catch (error) {
    // A racing first login created the row first: adopt it instead of a duplicate-key 500.
    if ((error as { code?: number }).code === 11000) {
      const raced = await sync(await User.findOne({ email: identity.email }));
      if (raced) return raced;
    }
    throw error;
  }
}

/** Exchanges the single-use code for an assertion at MyHE's token endpoint (server-to-server). */
async function exchangeCode(sso: SsoOptions, code: string): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), EXCHANGE_TIMEOUT_MS);
  try {
    const resp = await fetch(sso.tokenUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code, clientId: sso.clientId, clientSecret: sso.clientSecret }),
      signal: controller.signal,
    });
    if (!resp.ok) throw new HttpError(401, 'MyHE rejected the sign-in');
    const data = (await resp.json()) as { assertion?: string; Assertion?: string };
    const assertion = data.assertion ?? data.Assertion;
    if (!assertion) throw new HttpError(502, 'MyHE returned no assertion');
    return assertion;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(502, `could not reach MyHE to complete sign-in: ${(error as Error).message}`);
  } finally {
    clearTimeout(timer);
  }
}

export function ssoRoutes(sso: SsoOptions, auth: AuthOptions) {
  const router = Router();
  const resolveKey = remoteKeys(sso.jwksUrl);
  // MyHE redirects the signed-in user here with ?code=...; we complete the handoff and start a local session.
  router.get('/callback', async (req, res) => {
    const code = typeof req.query.code === 'string' ? req.query.code : '';
    if (!code) throw new HttpError(400, 'missing sign-in code');
    const assertion = await exchangeCode(sso, code);
    const identity = await verifyAssertion(assertion, resolveKey, { issuer: sso.issuer, audience: sso.audience });
    // Login-CSRF defense: the assertion's nonce must be one MyHE set on the browser that STARTED the handoff.
    // The cookie is a small "~"-joined jar so several concurrent *.myhe.in launches each keep their own nonce;
    // a code replayed into a victim's browser carries a nonce that is NOT in the victim's jar -> reject. Any
    // present-but-empty nonce fails closed (filtered out of the jar). A genuinely absent claim means a hub that
    // predates this defense, so we skip rather than lock out.
    if (identity.nonce !== undefined) {
      const jar = (req.cookies?.myhe_sso_nonce ?? '').split('~').filter(Boolean);
      if (!jar.includes(identity.nonce)) {
        throw new HttpError(403, 'sign-in could not be verified for this browser; please launch again from MyHE');
      }
    }
    const user = await provisionUser(identity);
    issueSession(res, { id: String(user._id), tokenVersion: user.tokenVersion ?? 0 }, auth);
    // Only ever an internal path, never a URL from the request: no open-redirect.
    res.redirect('/');
  });
  return router;
}
