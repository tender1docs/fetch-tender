import type { DocumentRef, ListType, Listing, TenderDetails } from '../types';

/** Parses KPPP date strings like "02-12-2026 10:22:27" (IST) into a Date. */
export function parseKpppDate(raw: unknown): Date | null {
  if (typeof raw !== 'string') return null;
  const m = raw.trim().match(/^(\d{2})-(\d{2})-(\d{4})\s+(\d{2}):(\d{2}):(\d{2})$/);
  if (!m) return null;
  const [, dd, mm, yyyy, hh, min, ss] = m;
  const d = new Date(`${yyyy}-${mm}-${dd}T${hh}:${min}:${ss}+05:30`);
  return Number.isNaN(d.getTime()) ? null : d;
}

export function parseList(rows: unknown, listType: ListType = 'current'): Listing[] {
  if (!Array.isArray(rows)) return [];
  const listings: Listing[] = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const r = row as Record<string, unknown>;
    const tenderNumber = String(r.tenderNumber ?? r.id ?? '').trim();
    if (!tenderNumber || r.nitId == null) continue;
    const ecvNum = r.ecv != null && r.ecv !== '' ? Number(r.ecv) : NaN;
    listings.push({
      externalId: tenderNumber,
      listType,
      title: String(r.title ?? r.description ?? '').trim(),
      department: String(r.deptName ?? '').trim(),
      category: String(r.categoryText ?? r.category ?? '').trim(),
      noticeNumber: tenderNumber,
      estimatedValue: Number.isFinite(ecvNum) ? ecvNum : null,
      estimatedValueRaw: r.ecv != null ? String(r.ecv) : '',
      publishedAt: parseKpppDate(r.publishedDate),
      bidStartAt: null,
      closingAt: parseKpppDate(r.tenderClosureDate),
      sourceRef: {
        nitId: String(r.nitId),
        id: String(r.id ?? ''),
        category: String(r.category ?? 'GOODS').toUpperCase(),
      },
      rawRow: r,
    });
  }
  return listings;
}

const NIT_FIELD_LABELS: [string, string][] = [
  ['evaluationTypeText', 'Evaluation Type'],
  ['invitingStrategyText', 'Inviting Strategy'],
  ['bidValueTypeText', 'Bid Value Type'],
  ['tenderFee', 'Tender Fee'],
  ['emd', 'EMD'],
  ['denominationTypeText', 'Currency'],
  ['publishedDate', 'Published Date'],
  ['tenderQueryClose', 'Query Close Date'],
  ['tenderReceiptClose', 'Receipt Close Date'],
  ['technicalBidOpen', 'Technical Bid Open'],
  ['preQualificationBidOpen', 'Pre-Qualification Bid Open'],
  ['preBidMeetingDate', 'Pre-Bid Meeting Date'],
  ['bidValidityPeriod', 'Bid Validity (Days)'],
  ['noOfCalls', 'Number of Calls'],
  ['publishedByPost', 'Published By Post'],
  ['publishedByUser', 'Published By User'],
  ['contactPerson', 'Contact Person'],
];

export function parseDetails(body: unknown): TenderDetails {
  const fields: TenderDetails['fields'] = [];
  const facts: Record<string, unknown> = {};
  if (!body || typeof body !== 'object') return { fields, tables: [], notes: [], facts };

  const root = body as Record<string, unknown>;
  const nit = (root.noticeInvitingTenderDTO && typeof root.noticeInvitingTenderDTO === 'object'
    ? root.noticeInvitingTenderDTO
    : root) as Record<string, unknown>;

  for (const [key, label] of NIT_FIELD_LABELS) {
    const val = nit[key];
    if (val === null || val === undefined || val === '') continue;
    const str = String(val).trim();
    if (!str) continue;
    fields.push({ section: 'Tender Details', label, value: str });
    facts[key] = val;
  }

  return { fields, tables: [], notes: [], facts };
}

export function parseDocuments(files: unknown, nitId: string, category: string): DocumentRef[] {
  if (!Array.isArray(files)) return [];
  const refs: DocumentRef[] = [];
  for (const item of files) {
    if (!item || typeof item !== 'object') continue;
    const f = item as Record<string, unknown>;
    const uuid = String(f.uuid ?? '').trim();
    const fileName = String(f.fileName ?? '').trim();
    if (!uuid || !fileName) continue;
    refs.push({
      externalDocId: uuid,
      fileName,
      description: String(f.fileDescription ?? f.documentType ?? f.documentName ?? '').trim(),
      sizeText: '',
      download: {
        nitId,
        uuid,
        category: category.toUpperCase(),
        fileName,
      },
    });
  }
  return refs;
}
