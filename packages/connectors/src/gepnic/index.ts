// One connector for the NIC portals on the new "GePNIC" website: the same code runs on every one of them.
// Lists and tender pages are public. Tenders are read department by department.
// Files sit behind a CAPTCHA: the caller reads the picture and sends the code back with the same session.
import { CaptchaRejectedError, HttpSession, jitter, ListStoppedError, OutageError, SessionExpiredError } from '../http';
import type { Connector, ConnectorSession, DocumentRef, Listing, SiteConfig } from '../types';
import { parseDetails, parseList } from './parse';

const API = 'nggepnic_home_service/';
const PAGE_SIZE = 50;
/** Most reads of one department, and how many reads in a row may find nothing new before giving up.
 *  Kept generous on purpose: a tender missed today may close before the next fetch, so losing pages is worse than slow reads. */
const MAX_READS = 16;
const IDLE_READS = 4;
/** A department counts as fully read when no more than this share of what the website reports is missing. */
const MISSING_TOLERANCE = 0.005;
/** Waits before asking for one department again after the website failed to answer. A slow minute on the
 * website then costs one department, not the whole portal. Set connectorOptions.departmentRetryWaitsMs to change. */
const DEPARTMENT_RETRY_WAITS_MS = [10_000, 30_000, 90_000];

function open(site: SiteConfig): ConnectorSession {
  const base = site.baseUrl.endsWith('/') ? site.baseUrl : `${site.baseUrl}/`;
  const http = new HttpSession(base, site.requestDelayMs ?? 1000);
  const headers = { Origin: new URL(base).origin, Referer: base };
  // Everything else answers 404 until a session token has been asked for.
  let token: Promise<unknown> | undefined;
  const request: HttpSession['request'] = async (path, options) => {
    token ??= http.request(`${API}home/getToken`, { headers, timeoutMs: 180_000 }).catch((error) => { token = undefined; throw error; });
    await token;
    return http.request(API + path, { ...options, headers });
  };

  /** Drops the session so the next call asks for a new token. A picture from the old session is dead too. */
  function restartSession() {
    token = undefined;
    http.setCookies({});
  }

  /** An empty answer means "nothing to show" and gives null. */
  async function post(path: string, json: unknown): Promise<any> {
    const { body } = await request(path, { json }).catch((error: Error) => {
      // A long fetch outlives the website's session, which then answers as if there were none. Start one more.
      if (!sessionGone(error)) throw error;
      restartSession();
      return request(path, { json });
    });
    if (!body.length) return null;
    try {
      return JSON.parse(body.toString('utf8'));
    } catch {
      // The maintenance notice is a normal page, so it arrives as a success.
      throw new OutageError(`${path}: the website sent a page instead of data; it may be under maintenance`);
    }
  }

  /** One read of a department, page by page. The website says how many tenders it holds. Pages are independent draws, so a site may fetch several at once (parallelPages); the portal caps each page at 50. */
  async function readDepartmentOnce(org: string, found: Map<string, Listing>, parallelPages = 1): Promise<number> {
    let total = 0;
    const fetchPage = async (offset: number) => {
      const page = await post('home/front-end-latest-active-tenders-orgwise', { org, offset, limit: PAGE_SIZE, isCountRequest: true });
      const rows = page?.frontEndLatestActiveTendersList ?? [];
      total = page?.tendersCount ?? total;
      for (const listing of parseList(rows)) found.set(listing.externalId, listing);
      return rows.length;
    };
    if (await fetchPage(0) < PAGE_SIZE) return total;
    const offsets: number[] = [];
    for (let offset = PAGE_SIZE; offset < total; offset += PAGE_SIZE) offsets.push(offset);
    let next = 0;
    const worker = async () => { while (next < offsets.length) await fetchPage(offsets[next++]!); };
    await Promise.all(Array.from({ length: Math.min(parallelPages, offsets.length) }, worker));
    return total;
  }

  /**
   * The website hands out a big department in pages of 50 whose order changes with every request, so one read of
   * a department with more than 50 tenders misses about a fifth of them (measured on J&K: 80% after one read,
   * 99.6% after four). The department is read again until everything the website says it holds has been found,
   * or until reads stop turning up anything new.
   */
  async function departmentTenders(org: string, options: { maxReads: number; idleReads: number; parallelPages?: number; shouldStop?: () => boolean; since?: Date }) {
    // The list is newest first, so when the first page already reaches back past `since`, it holds everything new.
    // Otherwise the department is read in full, which also copes with equal publish times shifting between pages.
    if (options.since) {
      const first = await post('home/front-end-latest-active-tenders-orgwise', { org, offset: 0, limit: PAGE_SIZE, isCountRequest: true });
      const rows = parseList(first?.frontEndLatestActiveTendersList ?? []);
      const oldest = rows.at(-1)?.publishedAt;
      if ((first?.tendersCount ?? 0) <= PAGE_SIZE || (oldest && oldest < options.since)) return { listings: rows, reads: 1, complete: true };
    }
    const found = new Map<string, Listing>();
    let total = 0, reads = 0, idle = 0;
    while (reads < options.maxReads) {
      if (reads > 0 && options.shouldStop?.()) throw new ListStoppedError(`stopped while reading "${org}" again`);
      const before = found.size;
      total = await readDepartmentOnce(org, found, options.parallelPages);
      reads++;
      if (found.size >= total) break;
      idle = found.size === before ? idle + 1 : 0;
      if (idle >= options.idleReads) break;
    }
    // Missing a few of many is expected noise: a tender must be missing from two daily lists in a row to count as removed.
    const shortfall = total - found.size;
    return { listings: [...found.values()], reads, complete: shortfall <= Math.max(1, Math.floor(total * MISSING_TOLERANCE)) };
  }

  /**
   * The portal's work-item codes expire: a code saved by an earlier visit is refused with a 500, while the
   * same tender listed again gets a fresh code that works. Re-find the tender in its organisation's list
   * (the department chain's segments, root first) and swap the code. One pass of a big department misses
   * about a fifth of its tenders, so a few passes may be needed.
   */
  async function freshWorkItemId(listing: { externalId: string; department?: string }): Promise<string | undefined> {
    const segments = (listing.department ?? '').split('/').map((s) => s.trim()).filter(Boolean);
    for (const org of segments) {
      for (let pass = 0; pass < 3; pass++) {
        const found = new Map<string, Listing>();
        try {
          await readDepartmentOnce(org, found);
        } catch {
          break;
        }
        const hit = found.get(listing.externalId);
        if (hit?.sourceRef?.workItemId) return hit.sourceRef.workItemId;
      }
    }
    return undefined;
  }

  const tenderPage = async (listing: { sourceRef: Record<string, string> | null; externalId: string; department?: string }) => {
    let workItemId = listing.sourceRef?.workItemId;
    if (!workItemId) throw new Error(`tender ${listing.externalId} has no page reference`);
    const fetchDetails = async (id: string) => {
      const body = await post('home/tender-details', { workItemId: id });
      if (body?.tenderDetails?.tenderId !== listing.externalId) throw new Error(`no details found for tender ${listing.externalId}`);
      return body;
    };
    try {
      return { workItemId, body: await fetchDetails(workItemId) };
    } catch (error) {
      if (!/HTTP 5\d\d/.test((error as Error).message)) throw error;
      const fresh = await freshWorkItemId(listing).catch(() => undefined);
      if (!fresh || fresh === workItemId) throw error;
      workItemId = fresh;
      const body = await fetchDetails(workItemId);
      if (listing.sourceRef) listing.sourceRef.workItemId = fresh;
      return { workItemId, body };
    }
  };

  return {
    manualFiles: true,
    resumable: true,

    async list(type, _keywords, onBatch, onProgress, options = {}) {
      if (type !== 'current') return [];
      const departments = (await post('activesearch/get-org-list-active', {}))?.dropdownList;
      if (!Array.isArray(departments) || !departments.length) throw new Error('the website gave no list of departments');
      const found = new Map<string, Listing>();
      // One failed department fails the whole list, so its tenders are not mistaken for removed ones.
      const waits = (site.connectorOptions?.departmentRetryWaitsMs as number[] | undefined) ?? DEPARTMENT_RETRY_WAITS_MS;
      let resumed = 0, extraReads = 0, incomplete = 0;
      const readOptions = { maxReads: Number(site.connectorOptions?.maxReads) || MAX_READS, idleReads: Number(site.connectorOptions?.idleReads) || IDLE_READS, parallelPages: Number(site.connectorOptions?.parallelPages) || 1, shouldStop: options.shouldStop, since: options.since };
      const report = (done: number) => onProgress?.({
        departments: departments.length, departmentsDone: done, requests: http.stats.requests, retries: http.stats.retries,
        ...(resumed ? { departmentsResumed: resumed } : {}),
        ...(extraReads ? { departmentsReread: extraReads } : {}),
        ...(incomplete ? { departmentsIncomplete: incomplete } : {}),
      });
      report(0);
      for (const [index, { stringValue }] of departments.entries()) {
        // Already saved by an earlier fetch that was cut short.
        if (options.skip?.has(stringValue)) { resumed++; report(index + 1); continue; }
        if (options.shouldStop?.()) throw new ListStoppedError(`stopped after ${index} of ${departments.length} departments; the next start continues from there`);
        let rows: Listing[];
        for (let attempt = 0; ; attempt++) {
          try {
            const read = await departmentTenders(stringValue, readOptions);
            rows = read.listings;
            if (read.reads > 1) extraReads++;
            if (!read.complete) incomplete++;
            break;
          } catch (error) {
            if (!(error instanceof OutageError) || attempt >= waits.length) throw error;
            await new Promise((r) => setTimeout(r, jitter(waits[attempt]!)));
          }
        }
        for (const listing of rows) found.set(listing.externalId, listing);
        await onBatch?.(rows, stringValue);
        report(index + 1);
      }
      return [...found.values()];
    },

    async details(listing) {
      return parseDetails((await tenderPage(listing)).body);
    },

    async documents(listing) {
      const { workItemId, body } = await tenderPage(listing);
      // Only the work-item documents (the BOQ) come back as a zip. The tender notice is refused by the portal
      // with "document download date is over", even while its sale window is open.
      return (body.tenderOtherInfo?.workItemDocuments ?? []).map((doc: any): DocumentRef => ({
        externalDocId: doc.docCode,
        fileName: doc.zipDocumentName ?? `work_${doc.id}.zip`,
        description: doc.description ?? doc.documentType ?? '',
        sizeText: doc.docSize ? `${doc.docSize} KB` : '',
        download: { workItemId, docCode: doc.docCode },
      }));
    },

    async download(ref) {
      throw new Error(`"${ref.fileName}" needs a person to read the website's 6-character code first`);
    },

    async captcha() {
      const url = `captcha/generate?cd=${Date.now()}`;
      const ask = () => request(url, { maxBytes: 1_000_000 });
      let picture;
      try {
        picture = await ask();
      } catch (error) {
        // A session that has timed out answers this with 401 instead of a picture. Ask for a new one and try again.
        if (!sessionGone(error)) throw error;
        restartSession();
        try {
          picture = await ask();
        } catch (again) {
          if (!sessionGone(again)) throw again;
          restartSession();
          throw new SessionExpiredError('the website keeps ending the session; no picture could be loaded');
        }
      }
      return { image: picture.body, contentType: picture.headers.get('content-type') ?? 'image/png' };
    },

    async downloadWithCaptcha(ref, captcha, maxBytes) {
      try {
        // 401 is left out on purpose: it means the session went, not that the code was wrong.
        const validate = await request('download/downloadZipDocuments/validate', {
          json: { downloadId: ref.download.workItemId, docCode: ref.download.docCode, fileName: '', packetType: '', captcha },
          acceptStatuses: [400, 500],
        });
        if (!isSuccess(validate.body)) {
          const message = portalError(validate.body);
          // A wrong code is worth another picture; anything else is not.
          throw captchaRefused(validate.body) ? new CaptchaRejectedError(message) : new Error(message);
        }
        const file = await request('download/document/ZipDocuments', { maxBytes, acceptStatuses: [400, 500] });
        if (file.body.subarray(0, 2).toString('latin1') !== 'PK') throw new Error(portalError(file.body));
        return file.body;
      } catch (error) {
        // The session can end between the picture and the answer. That answer belongs to a session that is gone,
        // so the caller needs a fresh picture rather than another try with the same one.
        if (!sessionGone(error)) throw error;
        restartSession();
        throw new SessionExpiredError('the website ended the session before the file came; a new picture is needed');
      }
    },

    sessionState: () => http.cookies(),
    restoreSessionState: (state) => {
      http.setCookies(state);
      // The restored session is already past the token step; asking again would replace its JSESSIONID.
      token = Promise.resolve();
    },
  };
}

/** The portal answers a correct code with {"status":"success"} and everything else with a refusal. */
function isSuccess(body: Buffer): boolean {
  try {
    return JSON.parse(body.toString('utf8')).status === 'success';
  } catch {
    return false;
  }
}

/** The portal answers a wrong code as a captcha problem, so a fresh picture can fix it. */
function captchaRefused(body: Buffer): boolean {
  try {
    return Boolean(JSON.parse(body.toString('utf8'))['error-details']?.captcha);
  } catch {
    return false;
  }
}

/** An expired session answers 401 or 404 where a picture or a file was expected. */
const sessionGone = (error: unknown) => /HTTP (401|404)$/.test((error as Error).message);

/** The portal answers refusals in JSON; turn one into a line a person can act on. */
function portalError(body: Buffer): string {
  try {
    const j = JSON.parse(body.toString('utf8'));
    const d = j['error-details'];
    if (typeof d === 'string') return d;
    if (d?.captcha) return 'the code was not read correctly; try a new one';
    return d?.['download-error'] ?? j.error ?? 'the website refused the download';
  } catch {
    return 'the website refused the download';
  }
}

export const gepnicConnector: Connector = { id: 'gepnic', open };

const portal = (key: string, name: string, host: string) => ({
  key, name, baseUrl: `https://${host}/`, connectorId: gepnicConnector.id,
  connectorOptions: { listTypes: ['current'] }, requestDelayMs: 1000,
  // Switched on from the Sites page.
  enabled: false,
});

export const GEPNIC_SITES = [
  portal('goa', 'Goa eProcurement', 'eprocure.goa.gov.in'),
  portal('tn', 'Tamil Nadu eProcurement', 'tntenders.gov.in'),
  portal('up', 'Uttar Pradesh eProcurement', 'etender.up.nic.in'),
  portal('as', 'Assam eProcurement', 'assamtenders.gov.in'),
  portal('jk', 'Jammu & Kashmir eProcurement', 'jktenders.gov.in'),
  portal('kl', 'Kerala eProcurement', 'etenders.kerala.gov.in'),
  portal('la', 'Ladakh eProcurement', 'tenders.ladakh.gov.in'),
  portal('pb', 'Punjab eProcurement', 'eproc.punjab.gov.in'),
  portal('uk', 'Uttarakhand eProcurement', 'uktenders.gov.in'),
  portal('wb', 'West Bengal eProcurement', 'wbtenders.gov.in'),
  portal('hp', 'Himachal Pradesh eProcurement', 'hptenders.gov.in'),
  portal('hr', 'Haryana eProcurement', 'etenders.hry.nic.in'),
  portal('ch', 'Chandigarh eProcurement', 'etenders.chd.nic.in'),
  portal('cppp', 'Central Public Procurement Portal', 'eprocure.gov.in'),
  portal('central', 'Central eTenders', 'etenders.gov.in'),
];
