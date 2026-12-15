// Turns the answers of the NIC state portals' new website into our shapes.
import { cleanText, parseMoney } from '@tender/core/normalise';
import type { Listing, TenderDetails } from '../types';

export const DOCUMENTS_NOTE = 'This website asks for a security code (CAPTCHA) before it gives out files, '
  + 'so they are not downloaded automatically. Open the tender on the website, or type the code here.';

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** "28-Nov-2026 05:00 PM" (Indian time). "NA" and blanks give null. */
export function parsePortalDate(input: unknown): Date | null {
  const m = /^(\d{2})-([A-Za-z]{3})-(\d{4}) (\d{2}):(\d{2}) ([AP]M)$/.exec(cleanText(String(input ?? '')));
  if (!m) return null;
  const [, day, name, year, hour, minute, half] = m;
  const month = MONTHS.indexOf(name!.toLowerCase());
  if (month < 0) return null;
  const hours = (Number(hour) % 12) + (half === 'PM' ? 12 : 0);
  return new Date(Date.UTC(Number(year), month, Number(day), hours, Number(minute)) - 330 * 60_000);
}

type Row = Record<string, any>;

/** A value worth showing. The portal writes "NA" or "Nil" for blanks. */
const value = (input: unknown) => {
  const text = cleanText(String(input ?? ''));
  return /^(na|nil|null)?$/i.test(text) ? '' : text;
};
const chain = (input: unknown) => value(input).split('||').map(cleanText).filter(Boolean).join(' / ');

export function parseList(rows: Row[]): Listing[] {
  return rows.flatMap((row) => {
    const externalId = value(row.tenderId);
    const workItemId = value(row.workItemId);
    if (!externalId || !workItemId) return [];
    return [{
      externalId,
      listType: 'current' as const,
      title: value(row.tenderTitle),
      department: chain(row.orgDept),
      category: '',
      noticeNumber: value(row.tenderRefNo),
      estimatedValue: null,
      estimatedValueRaw: '',
      publishedAt: parsePortalDate(row.publishDate),
      bidStartAt: null,
      closingAt: parsePortalDate(row.closingDate),
      sourceRef: { workItemId },
      rawRow: [row.publishDate, row.closingDate, row.openingDate, row.tenderTitle, row.tenderRefNo, row.orgDept],
    }];
  });
}

const money = (input: unknown) => (value(input) ? { raw: value(input), amount: parseMoney(value(input)) } : null);

export function parseDetails(body: Row): TenderDetails {
  const tender: Row = body.tenderDetails ?? {};
  const other: Row = body.tenderOtherInfo ?? {};
  const basic: Row = other.tenderBasicDetails ?? {};
  const work: Row = other.tenderWorkItemDetails ?? {};
  const dates: Row = other.tenderCriticalDates ?? {};
  const emd: Row = other.emdfeeDetails ?? {};
  const fee: Row = other.tenderFeeDetails ?? {};
  const authority: Row = other.tenderInvitingAuthority ?? {};

  const fields: TenderDetails['fields'] = [];
  const add = (section: string, label: string, input: unknown) => {
    if (value(input)) fields.push({ section, label, value: value(input) });
  };
  add('Tender', 'Tender ID', tender.tenderId);
  add('Tender', 'Reference number', tender.tenderRefNo);
  add('Tender', 'Organisation', chain(tender.orgChain));
  add('Tender', 'Tender type', basic.tenderType);
  add('Tender', 'Category', basic.tenderCategory);
  add('Tender', 'Form of contract', basic.formOfContract);
  add('Work', 'Title', work.tenderTitle);
  add('Work', 'Description', work.workDescription);
  add('Work', 'Qualification', work.preQualDetails);
  add('Work', 'Tender value', work.tenderValue);
  add('Work', 'Product category', work.productCategory);
  add('Work', 'Location', work.location);
  add('Work', 'Period of work (days)', work.periodOfWork);
  add('Work', 'Bid validity (days)', work.bidValidity);
  add('Fees', 'EMD amount', emd.emdAmount);
  add('Fees', 'EMD exemption allowed', emd.emdExemptionAllowed);
  add('Fees', 'Tender fee', fee.tenderFee);
  add('Fees', 'Processing fee', fee.processingFee);
  add('Dates', 'Published', dates.publishDate);
  add('Dates', 'Bid submission starts', dates.bidSubStartDate);
  add('Dates', 'Bid submission ends', dates.bidSubEndDate);
  add('Dates', 'Bid opening', dates.bidOpeningDate);
  add('Dates', 'Pre-bid meeting', work.preBidMeetingDate);
  add('Authority', 'Inviting officer', authority.invitingOfficer);
  add('Authority', 'Address', authority.invitingOfficerAddress);

  // Names only: the files sit behind the CAPTCHA. A new or renamed one still shows as a change.
  const files = [...(other.nitDocuments ?? []), ...(other.workItemDocuments ?? [])] as Row[];
  const tables = files.length ? [{
    section: 'Files on the website', headers: ['File', 'Description'],
    rows: files.map((f) => [value(f.documentName), value(f.description)]),
  }] : [];
  const corrigendums = (other.tenderCorrigendums ?? []) as Row[];
  if (corrigendums.length) {
    // Internal codes differ between visits, so they would look like changes.
    const headers = Object.keys(corrigendums[0]!).filter((k) => !/id$|code$/i.test(k));
    tables.push({ section: 'Corrigendums', headers, rows: corrigendums.map((c) => headers.map((h) => value(c[h]))) });
  }

  const days = Number(value(work.bidValidity));
  return {
    fields,
    tables,
    notes: [{ section: 'Files on the website', text: DOCUMENTS_NOTE }],
    facts: {
      estimatedValue: money(work.tenderValue),
      bidSecurity: money(emd.emdAmount),
      tenderFee: money(fee.tenderFee),
      bidValidityDays: days > 0 ? days : null,
      bidStartAt: parsePortalDate(dates.bidSubStartDate),
      preBidAt: parsePortalDate(work.preBidMeetingDate),
      tenderType: value(basic.tenderType) || null,
      typeOfWork: value(basic.tenderCategory) || null,
      formOfContract: value(basic.formOfContract) || null,
      officer: value(authority.invitingOfficer) || null,
      documentsNote: DOCUMENTS_NOTE,
    },
  };
}
