// The Goa portal answers 404 until a session token is asked for, and only hands over a BOQ after a person
// reads a picture. These are the calls the dashboard makes for that flow.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getConnector, KNOWN_SITES, OutageError } from '../src';
import { CaptchaRejectedError, ListStoppedError, retryAfterMs, SessionExpiredError } from '../src/http';
import { parseDetails, parsePortalDate } from '../src/gepnic/parse';

const calls: { path: string; cookie?: string; body?: any }[] = [];
let answerCode = true;
/** Set to stand for the website forgetting the session after a while. */
let expired = false;
let sessionId = 0;

beforeEach(() => {
  calls.length = 0;
  answerCode = true;
  expired = false;
  sessionId = 0;
  vi.stubGlobal('fetch', async (url: URL, init: RequestInit) => {
    const path = url.pathname.split('/nggepnic_home_service/')[1]!;
    const headers = init.headers as Record<string, string>;
    calls.push({ path, cookie: headers.Cookie, body: init.body ? JSON.parse(String(init.body)) : undefined });
    if (path === 'home/getToken') {
      expired = false;
      sessionId += 1;
      return new Response('Server is up', { headers: { 'set-cookie': `JSESSIONID=s${sessionId}; Path=/;` } });
    }
    // A session that has timed out answers with 401 where a picture or a file was expected.
    if (expired) return new Response('', { status: 401 });
    if (path === 'home/tender-details') return Response.json({
      tenderDetails: { id: 'wi', tenderBasicId: 'basic', tenderId: '2026_PWD_1' },
      tenderOtherInfo: { workItemDocuments: [{ id: 1, docCode: 'dc', documentName: 'BOQ_1.xls', zipDocumentName: 'work_1.zip', description: 'BOQ', docSize: 12 }] },
    });
    if (path === 'captcha/generate') return new Response(new Uint8Array([137, 80, 78, 71]), { headers: { 'content-type': 'image/png' } });
    if (path === 'download/downloadZipDocuments/validate') return answerCode
      ? Response.json({ status: 'success' })
      : Response.json({ 'error-details': { captcha: 'Invalid CAPTCHA' } }, { status: 400 });
    if (path === 'download/document/ZipDocuments') return new Response(new Uint8Array([80, 75, 3, 4]));
    return new Response('', { status: 404 });
  });
});

afterEach(() => vi.unstubAllGlobals());

const connect = () => getConnector('gepnic').open({ ...KNOWN_SITES.find((s) => s.key === 'goa')!, requestDelayMs: 0 });
const tender = { externalId: '2026_PWD_1', sourceRef: { workItemId: 'wi' }, listType: 'current' as const };

describe('NIC portal documents', () => {
  it('asks for the session token once, then reads the work-item document', async () => {
    const refs = await connect().documents(tender);
    expect(refs).toHaveLength(1);
    expect(refs[0]).toMatchObject({
      externalDocId: 'dc', fileName: 'work_1.zip', description: 'BOQ', sizeText: '12 KB',
      download: { workItemId: 'wi', docCode: 'dc' },
    });
    expect(calls.map((c) => c.path)).toEqual(['home/getToken', 'home/tender-details']);
  });

  it('shows the picture and downloads the zip in the same session', async () => {
    const session = connect();
    const [ref] = await session.documents(tender);
    const picture = await session.captcha!(ref!);
    expect(picture.contentType).toBe('image/png');
    const zip = await session.downloadWithCaptcha!(ref!, 'Ab12Cd', 1_000_000);
    expect(zip.subarray(0, 2).toString('latin1')).toBe('PK');

    expect(calls.map((c) => c.path)).toEqual([
      'home/getToken', 'home/tender-details', 'captcha/generate',
      'download/downloadZipDocuments/validate', 'download/document/ZipDocuments',
    ]);
    expect(calls.filter((c) => c.path === 'home/getToken')).toHaveLength(1);
    expect(calls.slice(2).every((c) => c.cookie?.includes('JSESSIONID=s1'))).toBe(true);
    expect(calls[3]!.body).toEqual({ downloadId: 'wi', docCode: 'dc', fileName: '', packetType: '', captcha: 'Ab12Cd' });
  });

  it('turns a wrong code into a line a person can act on', async () => {
    answerCode = false;
    const session = connect();
    const [ref] = await session.documents(tender);
    await expect(session.downloadWithCaptcha!(ref!, 'wrong1', 1_000_000)).rejects.toThrow('code was not read correctly');
  });

  it('marks a wrong code as worth another picture, so the worker can retry it', async () => {
    answerCode = false;
    const session = connect();
    const [ref] = await session.documents(tender);
    await expect(session.downloadWithCaptcha!(ref!, 'wrong1', 1_000_000)).rejects.toBeInstanceOf(CaptchaRejectedError);
  });

  it('picks the same website session back up when the answer arrives in another request', async () => {
    const session = connect();
    const [ref] = await session.documents(tender);
    await session.captcha!(ref!);

    const fresh = connect();
    fresh.restoreSessionState!(session.sessionState!());
    await fresh.downloadWithCaptcha!(ref!, 'Ab12Cd', 1_000_000);

    expect(calls.filter((c) => c.path === 'home/getToken')).toHaveLength(1);
    expect(calls.at(-1)!.cookie).toContain('JSESSIONID=s1');
  });
});

describe('when the website ends the session', () => {
  it('asks for a new session and a new picture instead of giving up', async () => {
    const session = connect();
    const [ref] = await session.documents(tender);
    expired = true; // the portal has forgotten us while the run moved on

    const picture = await session.captcha!(ref!);
    expect(picture.image.length).toBe(4);
    expect(calls.filter((c) => c.path === 'home/getToken')).toHaveLength(2);

    // The new session carries the download through, so the file is not lost.
    const zip = await session.downloadWithCaptcha!(ref!, 'Ab12Cd', 1_000_000);
    expect(zip.subarray(0, 2).toString('latin1')).toBe('PK');
    expect(calls.at(-1)!.cookie).toContain('JSESSIONID=s2');
  });

  it('reports a session that ended before the answer as worth another picture', async () => {
    const session = connect();
    const [ref] = await session.documents(tender);
    await session.captcha!(ref!);
    expired = true;

    await expect(session.downloadWithCaptcha!(ref!, 'Ab12Cd', 1_000_000)).rejects.toBeInstanceOf(SessionExpiredError);
    // The dead session was dropped, so the next attempt starts a fresh one.
    await session.captcha!(ref!);
    expect(calls.filter((c) => c.path === 'home/getToken')).toHaveLength(2);
  });

  it('does not mistake a wrong code for an ended session', async () => {
    answerCode = false;
    const session = connect();
    const [ref] = await session.documents(tender);
    await expect(session.downloadWithCaptcha!(ref!, 'wrong1', 1_000_000)).rejects.toBeInstanceOf(CaptchaRejectedError);
  });
});

const row = (n: number) => ({
  tenderId: `2026_ED_${n}_1`, workItemId: `w${n}`, tenderTitle: `Work ${n}`, tenderRefNo: `Ref ${n}`,
  orgDept: 'ELECTRICITY DEPARTMENT||CIRCLE - I', publishDate: '28-Nov-2026 05:00 PM', closingDate: '10-Dec-2026 05:00 PM',
});

describe('NIC portal lists and pages', () => {
  it('registers the portals switched off', () => {
    const sites = KNOWN_SITES.filter((s) => s.connectorId === 'gepnic');
    expect(sites.map((s) => s.key)).toEqual(expect.arrayContaining(['goa', 'tn', 'up']));
    expect(sites.every((s) => 'enabled' in s && s.enabled === false)).toBe(true);
  });

  it('reads Indian times and ignores "NA"', () => {
    expect(parsePortalDate('28-Nov-2026 05:00 PM')?.toISOString()).toBe('2026-11-28T11:30:00.000Z');
    expect(parsePortalDate('01-Dec-2026 12:15 AM')?.toISOString()).toBe('2026-11-30T18:45:00.000Z');
    expect(parsePortalDate('NA')).toBeNull();
  });

  it('reads every page of every department', async () => {
    const asked: string[] = [];
    vi.stubGlobal('fetch', async (url: URL, init: RequestInit) => {
      const path = url.pathname.replace('/nggepnic_home_service/', '');
      asked.push(path);
      if (path === 'home/getToken') return new Response('Server is up');
      if (path === 'activesearch/get-org-list-active') {
        return Response.json({ dropdownList: [{ stringValue: 'ELECTRICITY' }, { stringValue: 'EMPTY' }] });
      }
      const { org, offset } = JSON.parse(String(init.body));
      if (org === 'EMPTY') return new Response('');
      const rows = Array.from({ length: 51 }, (_, i) => row(i)).slice(offset, offset + 50);
      return Response.json({ tendersCount: 51, frontEndLatestActiveTendersList: rows });
    });
    const progress: Record<string, number>[] = [];
    const listings = await connect().list('current', undefined, undefined, (p) => progress.push(p));
    expect(listings).toHaveLength(51);
    expect(progress.map((p) => p.departmentsDone)).toEqual([0, 1, 2]);
    expect(progress.at(-1)).toMatchObject({ departments: 2, requests: 5, retries: 0 });
    expect(listings[0]).toMatchObject({ externalId: '2026_ED_0_1', department: 'ELECTRICITY DEPARTMENT / CIRCLE - I', sourceRef: { workItemId: 'w0' } });
    expect(asked.filter((p) => p === 'home/getToken')).toHaveLength(1);
    expect(asked.filter((p) => p.endsWith('orgwise'))).toHaveLength(3);
  });

  /** Two departments, one tender each. `fail(org)` answers a "busy" page instead while it returns true. */
  const twoDepartments = (asked: string[], fail: (org: string) => boolean = () => false) => vi.stubGlobal('fetch', async (url: URL, init: RequestInit) => {
    const path = url.pathname.replace('/nggepnic_home_service/', '');
    if (path === 'home/getToken') return new Response('Server is up');
    if (path === 'activesearch/get-org-list-active') return Response.json({ dropdownList: [{ stringValue: 'A' }, { stringValue: 'B' }] });
    const { org } = JSON.parse(String(init.body));
    asked.push(org);
    if (fail(org)) return new Response('busy', { status: 429, headers: { 'retry-after': '0' } });
    return Response.json({ tendersCount: 1, frontEndLatestActiveTendersList: [row(org === 'A' ? 1 : 2)] });
  });
  const goa = (options = {}) => getConnector('gepnic').open({ ...KNOWN_SITES.find((s) => s.key === 'goa')!, requestDelayMs: 0, connectorOptions: { departmentRetryWaitsMs: [0, 0], ...options } });

  it('tries one department again when the website stays busy, instead of failing the whole list', async () => {
    const asked: string[] = [];
    let busy = 4;
    twoDepartments(asked, (org) => org === 'B' && busy-- > 0);
    const saved: string[] = [];
    expect(await goa().list('current', undefined, (rows, label) => { saved.push(label); })).toHaveLength(2);
    // Three tries in one go, then a department retry: the fourth "busy" answer is followed by success.
    expect(asked).toEqual(['A', 'B', 'B', 'B', 'B', 'B']);
    expect(saved).toEqual(['A', 'B']);
  });

  it('gives up on a department after its retries, so the fetch fails and can continue later', async () => {
    twoDepartments([], (org) => org === 'B');
    await expect(goa().list('current')).rejects.toThrow(OutageError);
  });

  it('leaves out departments saved before, and stops cleanly between departments', async () => {
    const asked: string[] = [];
    twoDepartments(asked);
    const progress: Record<string, number>[] = [];
    expect(await goa().list('current', undefined, undefined, (p) => progress.push(p), { skip: new Set(['A']) })).toHaveLength(1);
    expect(asked).toEqual(['B']);
    expect(progress.at(-1)).toMatchObject({ departmentsDone: 2, departmentsResumed: 1 });
    let calls = 0;
    await expect(goa().list('current', undefined, undefined, undefined, { shouldStop: () => calls++ > 0 })).rejects.toThrow(ListStoppedError);
  });

  /** A department of `total` tenders handed out in pages of 50 whose order is shuffled on every request, like the real website. */
  const shuffling = (total: number, hidden: (id: number) => boolean = () => false) => {
    const state = { requests: 0, reads: 0 };
    // A fixed sequence of "random" numbers, so the test gives the same result every time.
    let seed = 12345;
    const random = () => { seed = (seed * 1664525 + 1013904223) % 4294967296; return seed / 4294967296; };
    vi.stubGlobal('fetch', async (url: URL, init: RequestInit) => {
      const path = url.pathname.replace('/nggepnic_home_service/', '');
      if (path === 'home/getToken') return new Response('Server is up');
      if (path === 'activesearch/get-org-list-active') return Response.json({ dropdownList: [{ stringValue: 'BIG' }] });
      const { offset } = JSON.parse(String(init.body));
      state.requests++;
      if (offset === 0) state.reads++;
      // Each request picks 50 tenders at random, as the website's shifting order does in effect.
      const ids = Array.from({ length: total }, (_, i) => i).filter((i) => !hidden(i));
      const page = ids.sort(() => random() - 0.5).slice(0, 50);
      return Response.json({ tendersCount: total, frontEndLatestActiveTendersList: page.map(row) });
    });
    return state;
  };

  it('reads a big department again until it has every tender the website reports', async () => {
    // Every page is random, so a single read of 300 tenders cannot find them all.
    const state = shuffling(300);
    const progress: Record<string, number>[] = [];
    const listings = await goa({ maxReads: 200 }).list('current', undefined, undefined, (p) => progress.push(p));
    expect(listings).toHaveLength(300);
    expect(state.reads).toBeGreaterThan(1);
    expect(progress.at(-1)).toMatchObject({ departmentsDone: 1, departmentsReread: 1 });
    expect(progress.at(-1)).not.toHaveProperty('departmentsIncomplete');
  });

  it('gives up when more reads find nothing new, and says the department was not fully read', async () => {
    // 20 of 120 tenders never show up at all (the website reports them but never sends them).
    const state = shuffling(120, (id) => id >= 100);
    const progress: Record<string, number>[] = [];
    const listings = await goa({ maxReads: 200 }).list('current', undefined, undefined, (p) => progress.push(p));
    expect(listings.length).toBeLessThanOrEqual(100);
    expect(state.reads).toBeLessThan(40);
    expect(progress.at(-1)).toMatchObject({ departmentsIncomplete: 1 });
  });

  it('never reads a department more often than allowed', async () => {
    const state = shuffling(5000);
    await goa({ maxReads: 2 }).list('current');
    expect(state.reads).toBe(2);
  });

  it('stops between reads of a big department when asked to', async () => {
    shuffling(5000);
    let asked = 0;
    await expect(goa({ maxReads: 5 }).list('current', undefined, undefined, undefined, { shouldStop: () => ++asked > 1 })).rejects.toThrow(ListStoppedError);
  });

  it('starts a new session when the website ends the old one', async () => {
    let sessions = 0;
    let expired = true;
    vi.stubGlobal('fetch', async (url: URL) => {
      const path = url.pathname.replace('/nggepnic_home_service/', '');
      if (path === 'home/getToken') { sessions++; return new Response('Server is up'); }
      if (path === 'activesearch/get-org-list-active') return Response.json({ dropdownList: [{ stringValue: 'A' }] });
      if (expired) { expired = false; return new Response('', { status: 404 }); }
      return Response.json({ tendersCount: 1, frontEndLatestActiveTendersList: [row(1)] });
    });
    expect(await connect().list('current')).toHaveLength(1);
    expect(sessions).toBe(2);
  });

  it('treats a maintenance page as the website being down', async () => {
    vi.stubGlobal('fetch', async () => new Response('<title>Important Notice</title>'));
    await expect(connect().list('current')).rejects.toThrow(OutageError);
  });

  it('follows a website\'s "try again after", but never for long', () => {
    expect(retryAfterMs('5')).toBe(5000);
    expect(retryAfterMs('86400')).toBe(120_000);
    expect(retryAfterMs(new Date(10_000).toUTCString(), 4000)).toBe(6000);
    expect(retryAfterMs('soon')).toBeUndefined();
    expect(retryAfterMs(null)).toBeUndefined();
  });

  it('reads value, fees and file names', () => {
    const details = parseDetails({
      tenderDetails: { tenderId: 't', orgChain: 'A||B' },
      tenderOtherInfo: {
        tenderWorkItemDetails: { tenderValue: '1,41,00,118', bidValidity: 75, preBidMeetingDate: 'NA' },
        emdfeeDetails: { emdAmount: '2,82,002' },
        tenderFeeDetails: { tenderFee: '1,500' },
        nitDocuments: [{ documentName: 'notice.pdf', description: 'NIT', docCode: 'x' }],
      },
    });
    expect(details.facts).toMatchObject({ estimatedValue: { amount: 14100118 }, bidSecurity: { amount: 282002 }, tenderFee: { amount: 1500 }, preBidAt: null });
    expect(details.tables[0]!.rows).toEqual([['notice.pdf', 'NIT']]);
  });
});
