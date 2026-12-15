// Signs a person in to Google once and saves the sign-in, so files can be kept in their own My Drive.
// The app asks only for the files it creates itself, so it cannot see anything else in their Drive.
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname } from 'node:path';
import { CodeChallengeMethod, OAuth2Client } from 'google-auth-library';

const SCOPE = 'https://www.googleapis.com/auth/drive.file';
const API = 'https://www.googleapis.com/drive/v3/files';
const FOLDER_TYPE = 'application/vnd.google-apps.folder';
const FOLDER_NAME = 'Tender files';
const WAIT_MS = 10 * 60_000;

export interface LoginSettings {
  /** The "Desktop app" key file downloaded from Google Cloud. */
  clientFile: string;
  /** Where the saved sign-in is written. */
  outFile: string;
  /** Shows the person the address to open. */
  showAddress: (address: string) => void;
  /** Test hook: replaces the calls to Drive. */
  fetchFn?: typeof fetch;
  /** Test hook: replaces swapping Google's one-time code for the sign-in. */
  exchange?: (code: string) => Promise<{ refresh_token?: string | null; access_token?: string | null; scope?: string }>;
}

function readClient(file: string) {
  let parsed: { installed?: { client_id: string; client_secret: string } };
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    // Not echoing the parse error: it can quote the secret.
    throw new Error(`could not read the Google key file at ${file}`);
  }
  if (!parsed.installed) throw new Error('this is not a "Desktop app" key. In Google Cloud, create an OAuth client of type Desktop app');
  return parsed.installed;
}

/** Waits for Google to send the browser back to this computer, and returns the one-time code. */
async function waitForCode(state: string, start: (redirectUri: string) => Promise<void>) {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const redirectUri = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  let timer: NodeJS.Timeout | undefined;
  try {
    const code = new Promise<string>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('nobody signed in within 10 minutes')), WAIT_MS);
      server.on('request', (request, response) => {
        const query = new URL(request.url ?? '/', redirectUri).searchParams;
        // Anything without our random value did not come from this sign-in.
        if (query.get('state') !== state) { response.writeHead(404).end(); return; }
        const got = query.get('code');
        response.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', Connection: 'close' })
          .end(got ? 'Signed in. You can close this tab.' : 'Sign-in was not completed. You can close this tab.');
        got ? resolve(got) : reject(new Error(`Google did not allow the sign-in: ${query.get('error') ?? 'no code'}`));
      });
    });
    // Handled below; this only stops an early failure being reported as unhandled.
    code.catch(() => {});
    await start(redirectUri);
    return { code: await code, redirectUri };
  } finally {
    clearTimeout(timer);
    server.close();
  }
}

/** Finds the folder an earlier sign-in created, or makes it. */
async function tenderFolder(accessToken: string, fetchFn: typeof fetch) {
  const headers = { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' };
  const call = async <T>(url: string, init: RequestInit = {}) => {
    const response = await fetchFn(url, { ...init, headers });
    if (!response.ok) throw new Error(`Drive answered ${response.status}: ${(await response.text()).slice(0, 200)}`);
    return (await response.json()) as T;
  };
  const q = `mimeType = '${FOLDER_TYPE}' and appProperties has { key='tenderFolder' and value='yes' } and trashed = false`;
  const found = await call<{ files: { id: string }[] }>(`${API}?${new URLSearchParams({ q, fields: 'files(id)' })}`);
  if (found.files[0]) return found.files[0].id;
  const made = await call<{ id: string }>(`${API}?fields=id`, {
    method: 'POST', body: JSON.stringify({ name: FOLDER_NAME, mimeType: FOLDER_TYPE, appProperties: { tenderFolder: 'yes' } }),
  });
  return made.id;
}

export async function loginToDrive({ clientFile, outFile, showAddress, fetchFn = fetch, exchange }: LoginSettings) {
  const { client_id, client_secret } = readClient(clientFile);
  const state = randomBytes(24).toString('hex');
  const auth = new OAuth2Client({ clientId: client_id, clientSecret: client_secret });
  const { codeVerifier, codeChallenge } = await auth.generateCodeVerifierAsync();
  let redirectUri = '';
  const received = await waitForCode(state, async (address) => {
    redirectUri = address;
    showAddress(auth.generateAuthUrl({
      access_type: 'offline', prompt: 'consent', scope: [SCOPE], state, redirect_uri: address,
      code_challenge: codeChallenge, code_challenge_method: CodeChallengeMethod.S256,
    }));
  });
  const tokens = exchange
    ? await exchange(received.code)
    : (await auth.getToken({ code: received.code, codeVerifier, redirect_uri: redirectUri })).tokens;
  if (!tokens.scope?.split(' ').includes(SCOPE)) throw new Error('Drive access was not ticked on the Google screen. Run this again and allow it');
  if (!tokens.refresh_token || !tokens.access_token) throw new Error('Google did not return a lasting sign-in. Run this again');
  const folderId = await tenderFolder(tokens.access_token, fetchFn);
  await mkdir(dirname(outFile), { recursive: true, mode: 0o700 });
  await writeFile(outFile, JSON.stringify({ type: 'authorized_user', client_id, client_secret, refresh_token: tokens.refresh_token }), { mode: 0o600 });
  await chmod(outFile, 0o600);
  return { folderId };
}
