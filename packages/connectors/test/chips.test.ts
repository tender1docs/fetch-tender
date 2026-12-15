// Uses trimmed copies of the real Chhattisgarh pages (session tokens and names removed).
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getConnector, KNOWN_SITES } from '../src';
import { parseCgDate, parseDetails, parseDocuments, parseList } from '../src/chips/parse';

const page = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
const list = page('cg_list.html');
const detail = page('cg_detail.html');
afterEach(() => vi.unstubAllGlobals());

describe('Chhattisgarh list', () => {
  it('reads each open tender with its full Hindi description, value and Indian-time dates', () => {
    const rows = parseList(list);
    expect(rows).toHaveLength(3);
    expect(rows[0]).toMatchObject({
      externalId: '203899', listType: 'current', noticeNumber: '203899', estimatedValue: 1941518,
      sourceRef: { rfqId: '203899', rfqPartNumber: '1' },
    });
    expect(rows[0]!.title).toContain('Toilet Blocks निर्माण कार्य विकासखंड-नारायणपुर');
    expect(rows[0]!.title).not.toContain('...');
    expect(rows[0]!.closingAt!.toISOString()).toBe('2026-12-07T11:30:00.000Z');
    expect(rows[0]!.bidStartAt!.toISOString()).toBe('2026-11-16T04:30:00.000Z');
  });

  it('reads both date styles and rejects anything else', () => {
    expect(parseCgDate('16 Nov, 2026 10:00:00 AM IST')).toEqual(parseCgDate('2026-11-16 10:00:00 AM'));
    expect(parseCgDate('soon')).toBeNull();
  });

  it('fails loudly if a tender row loses its columns', () => {
    expect(() => parseList('<table><tr><td><a onclick="viewRfq(\'1\',\'1\')">x</a></td></tr></table>')).toThrow('fewer columns');
  });
});

describe('Chhattisgarh tender page', () => {
  it('reads the department, money, dates and the documents to send', () => {
    const { facts } = parseDetails(detail);
    expect(facts).toMatchObject({
      department: expect.stringContaining('NARAYANPUR'),
      tenderFee: { amount: 750 }, bidSecurity: { amount: 14561 }, estimatedValue: { amount: 1941518 },
    });
    expect((facts.closingAt as Date).toISOString()).toBe('2026-12-07T11:30:00.000Z');
    expect((facts.requiredDocuments as { name: string }[]).map((d) => d.name)).toEqual(['EMD& Affidavte', 'All supporting Document as per NIT']);
  });

  it('leaves out the countdown and other tenders’ news, which change by themselves', () => {
    const text = JSON.stringify(parseDetails(detail));
    expect(text).not.toMatch(/time left/i);
    expect(text).not.toContain('News about another tender');
  });

  it('lists this tender’s attachments with readable names, and no other tender’s', () => {
    const files = parseDocuments(detail, '203899');
    expect(files).toHaveLength(6);
    expect(files.map((f) => f.fileName)).toContain('NIT Toilet Blocks.pdf');
    expect(files[0]!.download.path).toContain('methodName=openAttachment');
    expect(parseDocuments(detail, '1')).toEqual([]);
  });
});

describe('Chhattisgarh connector', () => {
  it('presses "Load live data" and refuses a page that is not the tender asked for', async () => {
    const sent: string[] = [];
    vi.stubGlobal('fetch', async (url: URL, init: RequestInit) => {
      sent.push(`${init.method} ${url.pathname.split('/CHEPS/')[1]} ${init.body ?? ''}`);
      return new Response(url.pathname.endsWith('rfq.action') ? detail : list);
    });
    const session = getConnector('chips-cg').open({ ...KNOWN_SITES.find((s) => s.key === 'cg')!, requestDelayMs: 0 });
    const rows = await session.list('current');
    expect(sent[1]).toContain('loadAlldata=Y');
    await expect(session.details(rows[0]!)).resolves.toHaveProperty('facts');
    await expect(session.details({ ...rows[0]!, externalId: '999999', sourceRef: { rfqId: '999999' } })).rejects.toThrow('did not show that tender');
    expect(await session.list('upcoming')).toEqual([]);
  });
});
