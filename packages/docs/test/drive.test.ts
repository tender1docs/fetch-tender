import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { driveStore, withRetries } from '../src/drive';

let dir = '';
let keyFile = '';
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'drive-'));
  keyFile = join(dir, 'key.json');
  // A throwaway key: the network is faked, so it is never used to sign in.
  const { generateKeyPairSync } = await import('node:crypto');
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  await writeFile(keyFile, JSON.stringify({ type: 'service_account', client_email: 'test@example.iam', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }) }));
});
afterAll(() => rm(dir, { recursive: true, force: true }));

const noWait = async () => {};
const getToken = async () => 'test-token';

describe('withRetries', () => {
  it('retries a failure that may pass, and stops on one that will not', async () => {
    let calls = 0;
    expect(await withRetries(async () => { if (++calls < 3) throw Object.assign(new Error('busy'), { retryable: true }); return 'ok'; }, noWait)).toBe('ok');
    expect(calls).toBe(3);
    calls = 0;
    await expect(withRetries(async () => { calls++; throw Object.assign(new Error('no'), { retryable: false }); }, noWait)).rejects.toThrow('no');
    expect(calls).toBe(1);
  });
});

const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
const md5 = (data: string) => createHash('md5').update(data).digest('hex');

/** A stand-in for Google: answers the search, the upload start and the upload. */
function google(options: { found?: { id: string; md5Checksum: string }[]; replies?: (() => Response)[] }) {
  const calls: { url: string; method: string }[] = [];
  const replies = [...(options.replies ?? [])];
  const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    calls.push({ url: u, method: init?.method ?? 'GET' });
    if (u.includes('uploadType=resumable')) return new Response('', { headers: { location: 'https://upload.example/session' } });
    if (u === 'https://upload.example/session') return replies.shift()!();
    if (init?.method === 'PATCH') return json({});
    return json({ files: options.found ?? [] });
  }) as typeof fetch;
  return { calls, store: driveStore({ credentialsFile: keyFile, folderId: 'folder', fetchFn, wait: noWait, getToken }) };
}

describe('Drive storage', () => {
  it('skips the upload when the folder already has the same content', async () => {
    const fake = google({ found: [{ id: 'existing', md5Checksum: md5('x') }] });
    expect(await fake.store.put('abc', 'a.pdf', Buffer.from('x'))).toBe('existing');
    expect(fake.calls).toHaveLength(1);
  });

  it('asks Google to include Shared Drives in every request', async () => {
    const fake = google({ replies: [() => json({ id: 'n', md5Checksum: md5('data') })] });
    await fake.store.put('def', 'b.pdf', Buffer.from('data'));
    await fake.store.remove('n');
    const direct = fake.calls.filter((c) => !c.url.startsWith('https://upload.example'));
    expect(direct.every((c) => c.url.includes('supportsAllDrives=true'))).toBe(true);
    expect(direct[0]!.url).toContain('includeItemsFromAllDrives=true');
  });

  it('retries a busy upload from the search, then returns the new file ID', async () => {
    const fake = google({ replies: [() => new Response('busy', { status: 503 }), () => json({ id: 'new-id', md5Checksum: md5('data') })] });
    expect(await fake.store.put('def', 'b.pdf', Buffer.from('data'))).toBe('new-id');
    expect(fake.calls.filter((c) => c.url.includes('corpora=allDrives'))).toHaveLength(2);
  });

  it('bins a file that arrived damaged and sends it again', async () => {
    const fake = google({ replies: [() => json({ id: 'bad', md5Checksum: 'wrong' }), () => json({ id: 'good', md5Checksum: md5('data') })] });
    expect(await fake.store.put('def', 'b.pdf', Buffer.from('data'))).toBe('good');
    expect(fake.calls.some((c) => c.method === 'PATCH' && c.url.includes('/bad?'))).toBe(true);
  });

  it('stops at once, and says why, when there is no storage space', async () => {
    const fake = google({ replies: [() => new Response('{"reason":"storageQuotaExceeded"}', { status: 403 })] });
    await expect(fake.store.put('def', 'b.pdf', Buffer.from('data'))).rejects.toThrow('Shared Drive');
    expect(fake.calls.filter((c) => c.url.startsWith('https://upload.example'))).toHaveLength(1);
  });

  it('refuses a key file that cannot sign in, and accepts a saved Google sign-in', async () => {
    const file = join(dir, 'user.json');
    await writeFile(file, JSON.stringify({ type: 'authorized_user' }));
    expect(() => driveStore({ credentialsFile: file, folderId: 'f' })).toThrow('service account');
    await writeFile(file, JSON.stringify({ type: 'authorized_user', client_id: 'i', client_secret: 's', refresh_token: 'r' }));
    expect(() => driveStore({ credentialsFile: file, folderId: 'f' })).not.toThrow();
  });
});
