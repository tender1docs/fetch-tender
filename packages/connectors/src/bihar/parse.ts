// Readers for the data behind the public pages of Bihar's portal (eProc2).
import { cleanText } from '@tender/core/normalise';
import type { DetailPage, DocumentRef, Listing, TenderDetails } from '../types';

const text = (value: unknown) => cleanText(value === null || value === undefined ? '' : String(value));
const date = (value: unknown) => (Number(value) > 0 ? new Date(Number(value)) : null);
/** The portal sends 0 when no value is stated. */
const amount = (value: unknown) => (Number(value) > 0 ? Number(value) : null);
const money = (value: unknown) => (amount(value) === null ? null : { raw: text(value), amount: amount(value) });

const indianTime = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Kolkata', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true,
});
const shown = (value: unknown) => (date(value) ? indianTime.format(date(value)!) + ' IST' : '');

export function parseDepartments(data: unknown): Map<number, string> {
  if (!Array.isArray(data) || !data.length) throw new Error('department list was empty; the site may have changed');
  return new Map(data.map((d: any) => [Number(d.organizationId), text(d.organizationName)]));
}

/** The "Latest Tenders" list: every open tender. */
export function parseList(data: unknown, departments: Map<number, string>): Listing[] {
  if (!Array.isArray(data)) throw new Error('tender list was not a list; the site may have changed');
  const found = new Map<string, Listing>();
  for (const row of data as any[]) {
    // "currentOrgTenderId" is the tender number people see; "currenttenderid" is what opens its page.
    const externalId = text(row.currentOrgTenderId);
    const closingAt = date(row.currentbidEndDate);
    if (!externalId || !row.currenttenderid || !closingAt) throw new Error('a tender has no number or due date; the site may have changed');
    const title = text(row.currentdescription);
    const noticeNumber = text(row.currenttenderrefno);
    found.set(externalId, {
      externalId, listType: 'current', title, noticeNumber, closingAt,
      department: departments.get(Number(row.currentdeptid)) ?? '',
      category: '',
      estimatedValue: amount(row.currentpacamt),
      estimatedValueRaw: amount(row.currentpacamt) === null ? '' : text(row.currentpacamt),
      publishedAt: date(row.currentTenderPublishDate),
      bidStartAt: date(row.currentbidStartDate),
      sourceRef: { tenderId: text(row.currenttenderid) },
      rawRow: [externalId, noticeNumber, title, row.currentbidStartDate, row.currentbidEndDate, row.currentpacamt],
    });
  }
  return [...found.values()];
}

interface Block { type: string; section: string; groupId: string; open: boolean; fields: { code: string; label: string; kind: number; value: unknown }[] }

function blocks(data: any): Block[] {
  if (!Array.isArray(data?.templates) || !data.templates.length) throw new Error('tender page not recognised');
  return data.templates.map((t: any) => ({
    type: text(t.shortName),
    section: text(t.subProcess?.description) || text(t.longName),
    groupId: text(t.templategroupId),
    // "N" means the site asks for a signed undertaking by a signed-in bidder before the files.
    open: t.isDownloadPossible !== 'N',
    fields: (t.templateFieldList ?? []).map((f: any) => ({ code: text(f.code), label: text(f.longName), kind: Number(f.controlTypeId), value: f.value })),
  }));
}

const FILE = 108;
const DATE = 104;
const get = (block: Block, code: string) => block.fields.find((f) => f.code === code)?.value;

export function parseDetails(data: any): TenderDetails {
  const all = blocks(data);
  const preview = data.tenderPreviewMap ?? {};
  const authority = data.tenderIssuingAuthority ?? {};
  const page: DetailPage = { fields: [], tables: [], notes: [] };
  const add = (section: string, label: string, value: unknown) => {
    if (text(value)) page.fields.push({ section, label, value: text(value) });
  };
  const hierarchy = Object.entries(preview.creatorDetail?.OrgHirarchy ?? {}).sort(([a], [b]) => Number(a) - Number(b)).map(([, name]) => text(name));
  add('Tender', 'Department', hierarchy.join(' > '));
  add('Tender', 'Tender reference number', data.tenderrefno);
  add('Tender', 'Description', data.description);
  add('Tender', 'Tender type', preview.tenderType);
  add('Tender', 'Form of contract', preview.catagory?.categoryDescription);
  add('Tender', 'Estimated value', amount(data.pacamt));
  add('Tender', 'Offer validity (days)', data.offerValidity);
  add('Tender', 'Dealing officer', preview.creatorDetail?.DealingOfficer);
  add('Tender inviting authority', 'Name', authority.tenderIssuingAuthorityName);
  add('Tender inviting authority', 'Designation', authority.tenderIssuingAuthorityDesignation);
  add('Tender inviting authority', 'Address', authority.address);
  add('Tender inviting authority', 'Phone', authority.contactNo);
  add('Tender inviting authority', 'Email', authority.email);

  for (const block of all.filter((b) => b.type === 'rfqdate' || b.type === 'prebiddiscussion')) {
    for (const f of block.fields) add(block.section, f.label, f.kind === DATE ? shown(f.value) : f.value);
  }

  // Each remaining block is one row; blocks of the same kind make one table.
  const table = (section: string, columns: [string, string][], rows: Block[]) => {
    const values = rows.map((b) => columns.map(([code]) => text(get(b, code)))).filter((r) => r.some(Boolean));
    if (values.length) page.tables.push({ section, headers: columns.map(([, label]) => label), rows: values });
  };
  const of = (type: string) => all.filter((b) => b.type === type);
  const payments = of('rfqpayment');
  table('Payment', [['payment_type', 'Payment'], ['amount', 'Amount'], ['payment_mode', 'Mode of Payment'], ['exemption_flag', 'Exemption']], payments);
  table('Attachments', [['label', 'Label'], ['file_name', 'File name']], of('rfqattachment'));
  table('Required documents', [['supporting_doc', 'Document Name'], ['mandatory_flag', 'Mandatory']], of('requiredbidderattachment'));
  table('General particulars', [['unf1', 'Description']], of('general_particulars_rh'));
  for (const boq of all.filter((b) => b.type.startsWith('boq'))) {
    table(boq.section || 'BOQ', [['item_code', 'Item code'], ['item_name', 'Item name'], ['uom', 'Unit'], ['item_qty', 'Quantity'], ['sor_rate', 'Estimated cost']], [boq]);
  }
  const terms = of('br_rfq_technical')
    .map((b) => ({ section: b.section || 'Terms and Conditions', text: [get(b, 'unf1'), get(b, 'unf2')].map(text).filter(Boolean).join(': ') }))
    .filter((n) => n.text);
  page.notes.push(...terms);

  const paid = (kind: RegExp) => payments.filter((b) => kind.test(text(get(b, 'payment_type'))));
  const emd = paid(/^emd$/i);
  const one = (rows: Block[]) => (rows.length === 1 ? money(get(rows[0]!, 'amount')) : null);
  const when = (type: string, code: string) => date(all.find((b) => b.type === type)?.fields.find((f) => f.code === code)?.value);
  const days = Number(data.offerValidity);
  return {
    ...page,
    facts: {
      department: hierarchy.at(-1) ?? null,
      estimatedValue: money(data.pacamt),
      tenderFee: one(paid(/^tender fee$/i)),
      transactionFee: one(paid(/processing fee/i)),
      bidSecurity: one(emd),
      bidSecuritySchedules: emd.length > 1 ? emd.map((b, i) => ({ schedule: `EMD ${i + 1}`, raw: text(get(b, 'amount')), amount: amount(get(b, 'amount')) })) : [],
      paymentModes: text(emd[0] ? get(emd[0], 'payment_mode') : '') || null,
      bidStartAt: when('rfqdate', 'bid_start_date'),
      closingAt: when('rfqdate', 'bid_end_date'),
      preBidAt: when('prebiddiscussion', 'meeting_start_date'),
      bidValidityDays: days > 0 ? days : null,
      tenderType: text(preview.tenderType) || null,
      formOfContract: text(preview.catagory?.categoryDescription) || null,
      officer: text(preview.creatorDetail?.DealingOfficer) || null,
      contact: text(authority.contactNo) || null,
      email: text(authority.email) || null,
      requiredDocuments: of('requiredbidderattachment')
        .map((b) => ({ name: text(get(b, 'supporting_doc')), type: get(b, 'mandatory_flag') === 'Y' ? 'Mandatory' : 'Optional' }))
        .filter((d) => d.name),
      eligibilityNotes: terms,
    },
  };
}

/** The tender's own files. A file value reads "group/stored name|size|name" (the size is not always there). */
export function parseDocuments(data: any): DocumentRef[] {
  const refs = new Map<string, DocumentRef>();
  for (const block of blocks(data)) {
    if (!block.open) continue;
    for (const field of block.fields) {
      const value = typeof field.value === 'string' ? field.value : '';
      if (field.kind !== FILE || !value.includes('|')) continue;
      const [stored, ...rest] = value.split('|');
      const size = rest.length > 1 && /^\d+$/.test(rest[0]!) ? rest[0]! : '';
      refs.set(stored!, {
        externalDocId: stored!,
        fileName: rest.at(-1) || stored!.replace(/^\d+\/\d+_/, ''),
        description: text(get(block, 'label')) || block.section,
        sizeText: size ? `${size} bytes` : '',
        download: { tempGrpId: block.groupId, fileName: value, size },
      });
    }
  }
  return [...refs.values()];
}
