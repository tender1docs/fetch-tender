import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { KNOWN_SITES } from '../src/apeproc/index';
import { decodeList, parseDetailPage, parseDocumentsPage, readFormFields, toDetails, toListing } from '../src/apeproc/parse';

const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url));
const columns = (key: string) => KNOWN_SITES.find((s) => s.key === key)!.connectorOptions.columns;
const details = (key: string) => toDetails(parseDetailPage(fixture(`${key}_detail.html`).toString('utf8')));

describe('tender lists', () => {
  it('reads the base64 AP list', () => {
    const first = toListing(decodeList(fixture('ap_list.txt'))[0]!, columns('ap'), 'current');
    expect(first).toMatchObject({ externalId: '1010094', category: 'WORKS', estimatedValue: 2950788956, publishedAt: null });
    expect(first.closingAt?.toISOString()).toBe('2026-12-03T09:30:00.000Z');
    expect(first.sourceRef).toEqual({ indentId: '851671', tenderCategory: '101', procurementId: '850351' });
  });
  it('reads the plain JSON Telangana list with its extra date column', () => {
    const first = toListing(decodeList(fixture('tg_list.txt'))[0]!, columns('tg'), 'current');
    expect(first).toMatchObject({ externalId: '748905', estimatedValue: 118170000000 });
    expect(first.publishedAt && first.bidStartAt && first.closingAt).toBeTruthy();
  });
  it('fails loudly when columns or format change', () => {
    expect(() => toListing(decodeList(fixture('tg_list.txt'))[0]!, columns('ap'), 'current')).toThrow(/columns/);
    expect(() => decodeList(Buffer.from('<html>login</html>'))).toThrow();
  });
});

describe('tender details', () => {
  it('reads AP facts', () => {
    const { facts } = details('ap');
    expect(facts).toMatchObject({
      periodOfCompletionMonths: 30, bidValidityDays: 90, tenderType: 'OPEN - NCB',
      transactionFee: { amount: 29500 }, bidSecurity: { amount: 59015779 }, email: 'cereckonsvs@gmail.com',
    });
    expect((facts.preBidAt as Date).toISOString()).toBe('2026-11-25T05:30:00.000Z');
    expect((facts.bidStartAt as Date).toISOString()).toBe('2026-11-18T11:30:00.000Z');
  });
  it('reads Telangana facts, including the bid security table', () => {
    const { facts } = details('tg');
    expect(facts).toMatchObject({
      periodOfCompletionMonths: null, bidValidityDays: 180, bidSecurity: { amount: 5000000 },
      bidSecurityInFavourOf: 'THE SINGARENI COLLIERIES COMPANY LIMITED',
    });
    expect((facts.requiredDocuments as unknown[]).length).toBe(11);
    expect((facts.eligibilityNotes as unknown[]).length).toBeGreaterThan(0);
  });
});

describe('multi-schedule bid security', () => {
  const headers = ['Schedule Name', 'Bid Security (INR)', 'Mode of Payment'];
  const page = (rows: string[][]) => toDetails({ fields: [], notes: [], tables: [{ section: 'Bid Security Details', headers, rows }] }).facts;
  it('keeps schedule amounts apart instead of passing one off as the total', () => {
    const facts = page([['JVR OCP', 'Rs.5000000.00', 'BG'], ['VK OC', '', 'BG']]);
    expect(facts.bidSecurity).toBeNull();
    expect(facts.bidSecuritySchedules).toEqual([{ schedule: 'JVR OCP', raw: 'Rs.5000000.00', amount: 5000000 }]);
  });
  it('reads the labelled form used on product tenders, keeping percentages as text', () => {
    const labelled = (value: string) =>
      toDetails({ tables: [], notes: [], fields: [{ section: 's', label: 'Bid Security/EMD/Proposal Security Amount(in INR)', value }] }).facts.bidSecurity;
    expect(labelled('Rs. 25000.00')).toEqual({ raw: 'Rs. 25000.00', amount: 25000 });
    expect(labelled('2.00 % of Quoted value')).toEqual({ raw: '2.00 % of Quoted value', amount: null });
  });
  it('uses the amount when there is a single row', () => {
    expect(page([['A', 'Rs.100.00', 'BG']]).bidSecurity).toEqual({ raw: 'Rs.100.00', amount: 100 });
  });
});

describe('document lists', () => {
  it('reads the one-value AP download link', () => {
    const refs = parseDocumentsPage(fixture('ap_docs.html').toString('utf8'));
    expect(refs.map((r) => r.download)).toEqual([{ id: '1241128' }, { id: '1241135' }]);
  });
  it('reads the three-value Telangana download link', () => {
    const [ref] = parseDocumentsPage(fixture('tg_docs.html').toString('utf8'));
    expect(ref!.download).toEqual({ id: '913377', name: 'E0426O0174R Bid Doc.zip', path: 'TenderDocuments' });
  });
});

describe('page forms', () => {
  it('keeps fields that a malformed page pushes outside the form tree', () => {
    const html = '<table><form name="f"><tr><td><input name="a" value="1"></td></tr></table><div><input type="hidden" name="CSRFToken" value="x"></div></form><input name="other">';
    expect(readFormFields(html, 'f')).toEqual({ a: '1', CSRFToken: 'x' });
  });
});
