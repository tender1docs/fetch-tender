import { describe, expect, it } from 'vitest';
import { generateKeyPairSync, type KeyObject } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { roleFromClaim, verifyAssertion } from '../src/sso';

// A throwaway RSA keypair stands in for MyHE's signing key. The resolver returns the matching public key, the
// way remoteKeys() would after fetching the JWKS — so this exercises the real verification path, no network.
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const ISSUER = 'https://myhe.in';
const AUD = 'tendermonitor';
const keys = async (): Promise<KeyObject> => publicKey;
const opts = { issuer: ISSUER, audience: AUD };

const sign = (claims: object, over: jwt.SignOptions = {}) =>
  jwt.sign(claims, privateKey, { algorithm: 'RS256', issuer: ISSUER, audience: AUD, expiresIn: 120, keyid: 'k1', ...over });

describe('roleFromClaim', () => {
  it('maps Admin to admin and everything else to member', () => {
    expect(roleFromClaim('Admin')).toBe('admin');
    expect(roleFromClaim('admin')).toBe('admin');
    expect(roleFromClaim('Viewer')).toBe('member');
    expect(roleFromClaim(undefined)).toBe('member');
  });
});

describe('verifyAssertion', () => {
  it('accepts a valid assertion and normalises the email', async () => {
    const id = await verifyAssertion(sign({ email: 'Admin@HEGroup.in', name: 'Ada', role: 'Admin' }), keys, opts);
    expect(id).toEqual({ email: 'admin@hegroup.in', name: 'Ada', role: 'admin' });
  });

  it('maps a Viewer assertion to member', async () => {
    const id = await verifyAssertion(sign({ email: 'v@hegroup.in', role: 'Viewer' }), keys, opts);
    expect(id.role).toBe('member');
  });

  it('surfaces the browser-binding nonce when the assertion carries one', async () => {
    const id = await verifyAssertion(sign({ email: 'x@hegroup.in', role: 'Admin', nonce: 'n_abc' }), keys, opts);
    expect(id.nonce).toBe('n_abc');
  });

  it('rejects a wrong audience', async () => {
    await expect(verifyAssertion(sign({ email: 'x@hegroup.in' }, { audience: 'other-app' }), keys, opts)).rejects.toThrow();
  });

  it('rejects a wrong issuer', async () => {
    await expect(verifyAssertion(sign({ email: 'x@hegroup.in' }, { issuer: 'https://evil.example' }), keys, opts)).rejects.toThrow();
  });

  it('rejects an assertion expired beyond the clock-skew tolerance', async () => {
    // Expired 2 min ago — well past the 30s clockTolerance the verifier allows for skew.
    await expect(verifyAssertion(sign({ email: 'x@hegroup.in' }, { expiresIn: -120 }), keys, opts)).rejects.toThrow();
  });

  it('rejects an HS256 "alg confusion" forgery', async () => {
    const forged = jwt.sign({ email: 'x@hegroup.in', role: 'Admin' }, 'any-shared-secret',
      { algorithm: 'HS256', issuer: ISSUER, audience: AUD, keyid: 'k1' });
    await expect(verifyAssertion(forged, keys, opts)).rejects.toThrow();
  });

  it('rejects an assertion with no email', async () => {
    await expect(verifyAssertion(sign({ role: 'Admin' }), keys, opts)).rejects.toThrow();
  });
});
