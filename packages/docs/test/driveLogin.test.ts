import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loginToDrive, type LoginSettings } from '../src/driveLogin';

let dir = '';
let clientFile = '';
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'drive-login-'));
  clientFile = join(dir, 'client.json');
  await writeFile(clientFile, JSON.stringify({ installed: { client_id: 'id', client_secret: 'secret' } }));
});
afterAll(() => rm(dir, { recursive: true, force: true }));

const SCOPE = 'https://www.googleapis.com/auth/drive.file';
const drive = (existing: string[]) => (async (_url: unknown, init?: RequestInit) =>
  new Response(JSON.stringify(init?.method === 'POST' ? { id: 'new-folder' } : { files: existing.map((id) => ({ id })) }))) as typeof fetch;
/** Plays the browser: Google sends it back to this computer with a code. */
const allow = (address: string) => {
  const asked = new URL(address).searchParams;
  void fetch(`${asked.get('redirect_uri')}/?state=${asked.get('state')}&code=one-time`);
};
const login = (outFile: string, extra: Partial<LoginSettings> = {}) => loginToDrive({
  clientFile, outFile, showAddress: allow, fetchFn: drive([]),
  exchange: async () => ({ refresh_token: 'lasting', access_token: 'now', scope: SCOPE }), ...extra,
});

describe('signing in to Drive', () => {
  it('creates the folder and saves a sign-in only this user can read', async () => {
    const out = join(dir, 'saved', 'drive.json');
    expect(await login(out)).toEqual({ folderId: 'new-folder' });
    expect(JSON.parse(await readFile(out, 'utf8'))).toMatchObject({ type: 'authorized_user', refresh_token: 'lasting' });
    expect((await stat(out)).mode & 0o777).toBe(0o600);
  });

  it('reuses the folder from an earlier sign-in, and asks only for files the app creates', async () => {
    let asked = '';
    const result = await login(join(dir, 'again.json'), { fetchFn: drive(['old-folder']), showAddress: (a) => { asked = a; allow(a); } });
    expect(result.folderId).toBe('old-folder');
    expect(new URL(asked).searchParams.get('scope')).toBe(SCOPE);
  });

  it('saves nothing when Drive access is not given', async () => {
    const out = join(dir, 'denied.json');
    await expect(login(out, { exchange: async () => ({ refresh_token: 'r', access_token: 'a', scope: 'openid' }) })).rejects.toThrow('not ticked');
    await expect(stat(out)).rejects.toThrow();
  });

  it('explains that a web key will not work', async () => {
    const web = join(dir, 'web.json');
    await writeFile(web, JSON.stringify({ web: { client_id: 'id', client_secret: 's' } }));
    await expect(login(join(dir, 'x.json'), { clientFile: web })).rejects.toThrow('Desktop app');
  });
});
