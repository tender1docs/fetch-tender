import { socksDispatcher } from 'fetch-socks';

const USER_AGENT = 'Mozilla/5.0 (compatible; TenderMonitor/0.1)';
/** Longest wait for one website request, unless a request sets its own. Set WEBSITE_TIMEOUT_MS to change it. */
const DEFAULT_TIMEOUT_MS = Number(process.env.WEBSITE_TIMEOUT_MS) || 90_000;

export interface HttpResponse {
  url: string;
  headers: Headers;
  body: Buffer;
}

export interface RequestOptions {
  form?: Record<string, string>;
  /** Sent as a JSON body. */
  json?: unknown;
  /** For a POST with nothing in it. A form or JSON body makes it a POST anyway. */
  method?: 'POST';
  headers?: Record<string, string>;
  maxBytes?: number;
  timeoutMs?: number;
  acceptStatuses?: number[];
}

class PermanentError extends Error {}

/** The website did not answer properly: unreachable, too slow, a server error, "too many requests" or refusing access. */
export class OutageError extends Error {}

/** The website refused a file because the code read from the picture was wrong. Another picture may work. */
export class CaptchaRejectedError extends Error {}

/** The website forgot the session. A new session, and a new picture, may work. */
export class SessionExpiredError extends Error {}

/** Told about every request sent and answered, so the worker can tell a slow website from a hung worker. */
let activity: () => void = () => {};
export const onWebsiteActivity = (listener: () => void) => { activity = listener; };

/** The worker was asked to stop between two groups of a long list. What was saved so far is kept. */
export class ListStoppedError extends Error {}

/** Longest wait a website's "try again after" answer is followed for. */
const MAX_RETRY_AFTER_MS = 120_000;

/** Seconds, or a date, from a Retry-After header, as milliseconds to wait. */
export function retryAfterMs(header: string | null, now = Date.now()): number | undefined {
  if (!header) return undefined;
  const seconds = Number(header);
  const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(header) - now;
  return Number.isFinite(ms) && ms >= 0 ? Math.min(ms, MAX_RETRY_AFTER_MS) : undefined;
}

/** A random spread of ±20%, so many retries never all land at the same moment. */
export const jitter = (ms: number) => Math.round(ms * (0.8 + Math.random() * 0.4));

/** A busy answer (429/503) that said how long to wait. */
class BusyError extends Error {
  constructor(message: string, public waitMs: number) { super(message); }
}

/**
 * When WEBSITE_PROXY_URL (socks5://[user:pass@]host:port) is set, every website request exits through that SOCKS
 * proxy — an India egress, so India-only government portals can be reached from a server abroad. Only the scraping
 * goes through it; the AI, Google Drive and the database still talk to their services directly.
 */
let proxyAgent: ReturnType<typeof socksDispatcher> | undefined | null = null;
function websiteProxy() {
  if (proxyAgent !== null) return proxyAgent;
  const url = process.env.WEBSITE_PROXY_URL;
  if (!url) return (proxyAgent = undefined);
  const u = new URL(url);
  if (u.protocol !== 'socks5:' && u.protocol !== 'socks4:') throw new Error('WEBSITE_PROXY_URL must be socks5:// or socks4://');
  return (proxyAgent = socksDispatcher({
    type: u.protocol === 'socks4:' ? 4 : 5,
    host: u.hostname,
    port: Number(u.port) || 1080,
    ...(u.username ? { userId: decodeURIComponent(u.username), password: decodeURIComponent(u.password) } : {}),
  }));
}

const defaultSend = (url: URL, init: RequestInit): Promise<Response> => {
  const agent = websiteProxy();
  return agent ? fetch(url, { ...init, dispatcher: agent } as RequestInit) : fetch(url, init);
};

/** One browser-like session: cookies, redirects, a pause between requests and retries. */
export class HttpSession {
  private jar = new Map<string, string>();
  private lastRequestAt = 0;
  /** Requests sent, and how many of them were tries again after a failure. */
  readonly stats = { requests: 0, retries: 0 };

  constructor(
    private baseUrl: string, private delayMs = 1000, private retries = Number(process.env.WEBSITE_RETRIES) || 2,
    private send: (url: URL, init: RequestInit) => Promise<Response> = defaultSend,
  ) {}

  /** The cookies this session is holding, so a later request can pick the same website session up. */
  cookies(): Record<string, string> {
    return Object.fromEntries(this.jar);
  }

  setCookies(jar: Record<string, string>) {
    this.jar = new Map(Object.entries(jar));
  }

  async request(path: string, options: RequestOptions = {}): Promise<HttpResponse> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.once(new URL(path, this.baseUrl), options);
      } catch (error) {
        if (error instanceof PermanentError || attempt >= this.retries) {
          const outage = !(error instanceof PermanentError) || /^HTTP 403/.test(error.message);
          const Kind = outage ? OutageError : Error;
          // "fetch failed" alone does not say why; the reason sits underneath.
          const why = (error as { cause?: { code?: string } }).cause?.code;
          throw new Kind(`${path.split('?')[0]}: ${(error as Error).message}${why ? ` (${why})` : ''}`, { cause: error });
        }
        const isSocketDrop = (error as { cause?: { code?: string } }).cause?.code === 'UND_ERR_SOCKET';
        this.stats.retries++;
        // The website's own "try again after" comes first; otherwise the wait grows, with a little spread.
        if (error instanceof BusyError) await sleep(error.waitMs);
        else await sleep(jitter(isSocketDrop ? 1500 : Math.min(30_000, 2000 * 2 ** attempt)));
      }
    }
  }

  private async once(start: URL, options: RequestOptions): Promise<HttpResponse> {
    let url = start;
    let body = options.form ? new URLSearchParams(options.form).toString()
      : options.json === undefined ? undefined : JSON.stringify(options.json);
    let method = options.method ?? (body === undefined ? 'GET' : 'POST');
    for (let hop = 0; hop < 6; hop++) {
      await sleep(this.lastRequestAt + this.delayMs - Date.now());
      this.lastRequestAt = Date.now();
      this.stats.requests++;
      activity();
      const headers: Record<string, string> = { 'User-Agent': USER_AGENT, ...options.headers };
      if (this.jar.size) headers.Cookie = [...this.jar].map(([k, v]) => `${k}=${v}`).join('; ');
      if (options.form && body !== undefined) headers['Content-Type'] = 'application/x-www-form-urlencoded';
      if (options.json !== undefined && body !== undefined) headers['Content-Type'] = 'application/json;charset=UTF-8';
      const response = await this.send(url, {
        method,
        body,
        headers,
        redirect: 'manual',
        signal: AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS),
      });
      for (const cookie of response.headers.getSetCookie()) {
        const pair = cookie.split(';')[0]!;
        const eq = pair.indexOf('=');
        if (eq > 0) this.jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1));
      }
      const location = response.headers.get('location');
      if (response.status >= 300 && response.status < 400 && location) {
        await response.body?.cancel();
        url = new URL(location, url);
        if (url.host !== start.host) throw new PermanentError(`redirected to another site (${url.host})`);
        if (response.status !== 307 && response.status !== 308) { method = 'GET'; body = undefined; }
        continue;
      }
      if (!response.ok && !options.acceptStatuses?.includes(response.status)) {
        await response.body?.cancel();
        const wait = response.status === 429 || response.status === 503 ? retryAfterMs(response.headers.get('retry-after')) : undefined;
        if (wait !== undefined) throw new BusyError(`HTTP ${response.status}`, wait);
        const Kind = response.status >= 500 || response.status === 429 ? Error : PermanentError;
        throw new Kind(`HTTP ${response.status}`);
      }
      return { url: url.href, headers: response.headers, body: await readLimited(response, options.maxBytes ?? 50_000_000) };
    }
    throw new PermanentError('too many redirects');
  }
}

async function readLimited(response: Response, maxBytes: number): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.length;
    if (size > maxBytes) throw new PermanentError(`response larger than ${maxBytes} bytes`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

const sleep = (ms: number) => (ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve());
