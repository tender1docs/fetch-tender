// Uses trimmed copies of the real data behind Bihar's public pages (officer names and contacts replaced).
import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getConnector, KNOWN_SITES } from '../src';
import { parseDepartments, parseDetails, parseDocuments, parseList } from '../src/bihar/parse';

const web = vi.hoisted(() => ({ answer: (_url: URL, _init: RequestInit): Response => new Response() }));
vi.mock('../src/trusted-fetch', () => ({ fetchTrusting: () => async (url: URL, init: RequestInit) => web.answer(url, init) }));

const json = (name: string) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'));
const rows = json('br_list.json');
const departments = json('br_departments.json');
const detail = json('br_detail.json');

describe('Bihar list', () => {
  it('reads the tender number people see, its department and dates, and keeps the page number for later', () => {
    const list = parseList(rows, parseDepartments(departments));
    expect(list).toHaveLength(3);
    expect(list[0]).toMatchObject({
      externalId: String(rows[0].currentOrgTenderId), listType: 'current', estimatedValue: null, estimatedValueRaw: '',
      sourceRef: { tenderId: String(rows[0].currenttenderid) },
    });
    expect(list.every((t) => t.title && t.department)).toBe(true);
    expect(list[0]!.closingAt!.getTime()).toBe(rows[0].currentbidEndDate);
  });

  it('fails loudly if the data changes shape', () => {
    expect(() => parseList({}, new Map())).toThrow('not a list');
    expect(() => parseList([{ currentOrgTenderId: 1 }], new Map())).toThrow('no number or due date');
    expect(() => parseDepartments([])).toThrow('empty');
    expect(() => parseDetails({})).toThrow('not recognised');
  });
});

describe('Bihar tender page', () => {
  it('reads the money, dates, officer and the documents to send', () => {
    const { facts, tables, fields } = parseDetails(detail);
    expect(facts).toMatchObject({
      department: 'BIPARD', bidSecurity: { amount: 150000 }, tenderFee: { amount: 3000 }, transactionFee: { amount: 1180 },
      estimatedValue: null, bidValidityDays: 180, tenderType: 'Open Tender', formOfContract: 'ITEM RATE',
    });
    expect(facts.closingAt).toBeInstanceOf(Date);
    expect(facts.preBidAt).toBeInstanceOf(Date);
    expect((facts.requiredDocuments as { name: string }[])[0]!.name).toBe('Undertaking on Total Responsibility');
    expect(tables.map((t) => t.section)).toContain('Payment');
    expect(fields.find((f) => f.label === 'Bid Submission Due Date')!.value).toMatch(/\d{2}\/\d{2}\/\d{4}.*IST$/);
  });

  it('lists the notice, the proposal and the price sheet with readable names and sizes', () => {
    const files = parseDocuments(detail);
    expect(files.map((f) => f.fileName)).toEqual(['(e-Short Tender Notice)NIT No-51.pdf', 'RFP for Empanelment of agencies for scuba diving.pdf', 'BoQ Scuba.xlsx']);
    expect(files[0]).toMatchObject({ description: 'NIT', sizeText: '511773 bytes', download: { size: '511773' } });
    expect(files[2]!.download.size).toBe('');
  });

  it('leaves alone files the site only gives to signed-in bidders', () => {
    const closed = { ...detail, templates: detail.templates.map((t: any) => (t.shortName === 'rfqattachment' ? { ...t, isDownloadPossible: 'N' } : t)) };
    expect(parseDocuments(closed).map((f) => f.fileName)).toEqual(['BoQ Scuba.xlsx']);
  });
});

describe('Bihar connector', () => {
  const sent: { path: string; auth?: string; body?: string }[] = [];
  let file = Buffer.from('%PDF');
  let disposition: string | null = 'attachment; filename="a.pdf"';
  let visitorType = 0;
  beforeEach(() => {
    sent.length = 0;
    file = Buffer.alloc(511773);
    disposition = 'attachment; filename="a.pdf"';
    visitorType = 0;
    web.answer = (url, init) => {
      const path = url.pathname.split('/EPSV2Web/')[1]!;
      sent.push({ path, auth: (init.headers as Record<string, string>).Authorization, body: init.body as string | undefined });
      if (path.endsWith('provideTokenObject')) return Response.json({ jwt: 'Bearer guest', userTypeId: visitorType });
      if (path.endsWith('loadAllDeptWithParent')) return Response.json(departments);
      if (path.endsWith('getTenderList')) return Response.json(rows);
      if (path.endsWith('previewTenderByTenderId')) return Response.json(detail);
      return new Response(new Uint8Array(file), { headers: disposition ? { 'content-disposition': disposition } : {} });
    };
  });
  const connect = () => getConnector('eproc2-bihar').open({ ...KNOWN_SITES.find((s) => s.key === 'br')!, requestDelayMs: 0 });
  const tender = { externalId: String(detail.orgtenderid), sourceRef: { tenderId: '143712' }, listType: 'current' as const };

  it('takes one guest pass, reads one tender page once, and downloads like the page button does', async () => {
    const session = connect();
    expect(await session.list('current')).toHaveLength(3);
    await session.details(tender);
    const files = await session.documents(tender);
    await session.download(files[0]!, 1_000_000);
    expect(sent.filter((r) => r.path.endsWith('provideTokenObject'))).toHaveLength(1);
    expect(sent.filter((r) => r.path.endsWith('previewTenderByTenderId'))).toHaveLength(1);
    expect(sent.slice(1, -1).every((r) => r.auth === 'Bearer guest')).toBe(true);
    const form = new URLSearchParams(sent.at(-1)!.body);
    expect(Object.fromEntries(form)).toMatchObject({ Authorization: 'Bearer guest', tenderId: '143712', orgId: '538' });
    expect(await session.list('upcoming')).toEqual([]);
  });

  it('refuses another tender’s page, a web page instead of a file, and a half-downloaded file', async () => {
    await expect(connect().details({ ...tender, externalId: '1' })).rejects.toThrow('did not show that tender');
    const session = connect();
    const files = await session.documents(tender);
    file = Buffer.alloc(10);
    await expect(session.download(files[0]!, 1_000_000)).rejects.toThrow('arrived incomplete');
    disposition = null;
    await expect(session.download(files[0]!, 1_000_000)).rejects.toThrow('did not return a file');
  });

  it('stops if the site hands out something other than a visitor pass', async () => {
    visitorType = 2;
    await expect(connect().list('current')).rejects.toThrow('guest pass');
  });
});
