// Stores downloaded files in Google Drive. Two kinds of key file work:
// - a saved Google sign-in (made by the drive-login command), which keeps files in that person's My Drive;
// - a service account. It has no storage of its own, so its folder must be in a Shared Drive.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { JWT, OAuth2Client } from 'google-auth-library';

const API = 'https://www.googleapis.com/drive/v3/files';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3/files';
const SCOPE = 'https://www.googleapis.com/auth/drive';
const ATTEMPTS = 5;
const CALL_TIMEOUT_MS = 120_000;
const TRANSFER_TIMEOUT_MS = 600_000;

export interface DriveSettings {
  credentialsFile: string;
  folderId: string;
  /** Test hook: replaces the network. */
  fetchFn?: typeof fetch;
  /** Test hook: replaces the waiting between retries. */
  wait?: (ms: number) => Promise<void>;
  /** Test hook: replaces the sign-in. */
  getToken?: () => Promise<string>;
}

export interface DriveStore {
  /** Uploads unless the folder already holds this content, and confirms what arrived. Returns the Drive file ID. */
  put(sha256: string, fileName: string, data: Buffer): Promise<string>;
  get(fileId: string): Promise<Buffer>;
  /** Moves a file to the Drive bin, where it can be restored for 30 days. A file already gone is fine. */
  remove(fileId: string): Promise<void>;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Retries network failures, rate limits and server errors, waiting longer each time. Other errors stop at once. */
export async function withRetries<T>(work: () => Promise<T>, wait = sleep): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await work();
    } catch (error) {
      const retryable = (error as { retryable?: boolean }).retryable ?? true;
      if (!retryable || attempt >= ATTEMPTS) throw error;
      await wait(1000 * 2 ** (attempt - 1) * (0.8 + Math.random() * 0.4));
    }
  }
}

export class DriveError extends Error {
  constructor(message: string, public retryable: boolean, public status = 0) { super(message); }
}

async function failure(response: Response, what: string) {
  const body = await response.text().catch(() => '');
  if (/storageQuotaExceeded/.test(body)) {
    return new DriveError(`${what} failed: no storage space. Free some space in the Google account, or for a service account use a Shared Drive that has room`, false, response.status);
  }
  // Drive reports "too many requests" as 403 as well as 429.
  const retryable = response.status === 429 || response.status >= 500 || /rateLimitExceeded/i.test(body);
  return new DriveError(`${what} failed with ${response.status}: ${body.slice(0, 200)}`, retryable, response.status);
}

export function driveStore({ credentialsFile, folderId, fetchFn = fetch, wait = sleep, getToken }: DriveSettings): DriveStore {
  let key: { client_email?: string; private_key?: string; type?: string; client_id?: string; client_secret?: string; refresh_token?: string };
  try {
    key = JSON.parse(readFileSync(credentialsFile, 'utf8'));
  } catch {
    // Not echoing the parse error: it can quote the key.
    throw new Error('could not read the Drive key file');
  }
  let auth: JWT | OAuth2Client;
  if (key.type === 'service_account') {
    auth = new JWT({ email: key.client_email, key: key.private_key, scopes: [SCOPE] });
  } else if (key.type === 'authorized_user' && key.refresh_token) {
    auth = new OAuth2Client({ clientId: key.client_id, clientSecret: key.client_secret });
    auth.setCredentials({ refresh_token: key.refresh_token });
  } else {
    throw new Error('the Drive key file must be a service account file or a sign-in saved by drive-login');
  }
  const token = getToken ?? (async () => (await auth.getAccessToken()).token!);

  /** One request and the reading of its reply, with no retry of its own. */
  async function once<T>(what: string, url: string, init: RequestInit, read: (r: Response) => Promise<T>, timeoutMs = CALL_TIMEOUT_MS): Promise<T> {
    try {
      const response = await fetchFn(url, {
        ...init, headers: { ...(init.headers as Record<string, string>), Authorization: `Bearer ${await token()}` },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) throw await failure(response, what);
      return await read(response);
    } catch (error) {
      if (error instanceof DriveError) throw error;
      throw new DriveError(`${what} could not reach Google: ${(error as Error).message}`, true);
    }
  }
  const trash = (fileId: string) => once('Drive delete', `${API}/${encodeURIComponent(fileId)}?supportsAllDrives=true`,
    { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ trashed: true }) }, async () => {});

  return {
    put(sha256, fileName, data) {
      const md5 = createHash('md5').update(data).digest('hex');
      // The whole sequence is retried, starting with the search, so an upload whose reply was lost is not sent twice.
      return withRetries(async () => {
        const query = `appProperties has { key='sha256' and value='${sha256}' } and '${folderId}' in parents and trashed = false`;
        const params = new URLSearchParams({ q: query, fields: 'files(id,md5Checksum)', pageSize: '10', corpora: 'allDrives', includeItemsFromAllDrives: 'true', supportsAllDrives: 'true' });
        const found = await once('Drive search', `${API}?${params}`, {}, (r) => r.json() as Promise<{ files: { id: string; md5Checksum?: string }[] }>);
        const same = found.files.find((f) => f.md5Checksum === md5);
        if (same) return same.id;

        const session = await once('Drive upload start', `${UPLOAD}?uploadType=resumable&supportsAllDrives=true&fields=id,md5Checksum`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json; charset=UTF-8', 'X-Upload-Content-Length': String(data.length) },
          body: JSON.stringify({ name: fileName, parents: [folderId], appProperties: { sha256 } }),
        }, async (r) => r.headers.get('location'));
        if (!session) throw new DriveError('Drive did not return an upload address', true);
        const sent = await once('Drive upload', session, { method: 'PUT', body: new Uint8Array(data) },
          (r) => r.json() as Promise<{ id: string; md5Checksum?: string }>, TRANSFER_TIMEOUT_MS);
        if (sent.md5Checksum !== md5) {
          await trash(sent.id).catch(() => {});
          throw new DriveError('Drive upload arrived damaged', true);
        }
        return sent.id;
      }, wait);
    },
    get(fileId) {
      return withRetries(() => once('Drive download', `${API}/${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true`, {},
        async (r) => Buffer.from(await r.arrayBuffer()), TRANSFER_TIMEOUT_MS), wait);
    },
    async remove(fileId) {
      try {
        await withRetries(() => trash(fileId), wait);
      } catch (error) {
        if ((error as DriveError).status !== 404) throw error;
      }
    },
  };
}
