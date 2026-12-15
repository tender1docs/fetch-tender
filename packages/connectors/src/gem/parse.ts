import type { DocumentRef, Listing, TenderDetails } from '../types';

/** GeM wraps most values in a one-item list. */
const first = (value: unknown): unknown => (Array.isArray(value) ? value[0] : value);
const text = (value: unknown) => String(first(value) ?? '').replace(/\s+/g, ' ').trim();

/** GeM writes Indian clock time marked as if it were UTC; its own page shows the digits unchanged. */
export function parseGemDate(value: unknown): Date | null {
  const m = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.\d+)?Z?$/.exec(text(value));
  if (!m) return null;
  const date = new Date(`${m[1]}+05:30`);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** Which address holds the paper for each kind of bid, as GeM's own page chooses it. */
function documentPath(type: number, evaluation: number, id: string): string {
  if (type === 5) return `showdirectradocumentPdf/${id}`;
  // A reverse auction split into schedules offers a page of links, not one file.
  if (type === 2) return evaluation > 0 ? '' : `showradocumentPdf/${id}`;
  return `showbidDocument/${id}`;
}

/** One page of search results. Throws when the answer is not the expected shape. */
export function parseSearch(body: string): { total: number; rows: number; listings: Listing[] } {
  let answer: any;
  try {
    answer = JSON.parse(body);
  } catch {
    throw new Error('GeM did not return data; it may be showing a bot check');
  }
  if (answer?.code === 404 && answer?.message === 'No data found') {
    return { total: 0, rows: 0, listings: [] };
  }
  const result = answer?.response?.response;
  if (answer?.code !== 200 || !Array.isArray(result?.docs) || typeof result.numFound !== 'number') {
    throw new Error('GeM answered in an unexpected form');
  }
  const listings: Listing[] = [];
  for (const row of result.docs as Record<string, unknown>[]) {
    const number = text(row.b_bid_number);
    const id = text(row.b_id);
    if (!number || !/^\d+$/.test(id)) continue;
    const items = ([] as unknown[]).concat(row.b_category_name ?? []).map(text).filter(Boolean).join(', ');
    const ministry = text(row.ba_official_details_minName);
    const department = [ministry, text(row.ba_official_details_deptName)].filter(Boolean).join(', ');
    listings.push({
      externalId: number,
      listType: 'current',
      title: [items, text(row.bbt_title)].filter(Boolean).join(' - '),
      department,
      category: items,
      noticeNumber: number,
      estimatedValue: null,
      estimatedValueRaw: '',
      publishedAt: null,
      bidStartAt: parseGemDate(row.final_start_date_sort),
      closingAt: parseGemDate(row.final_end_date_sort),
      sourceRef: {
        bidId: id,
        documentPath: documentPath(Number(text(row.b_bid_type)), Number(text(row.b_eval_type)), id),
        items,
        quantity: text(row.b_total_quantity),
        department,
        parentBidNumber: text(row.b_bid_number_parent),
      },
      rawRow: row,
    });
  }
  return { total: result.numFound, rows: result.docs.length, listings };
}

/** GeM has no tender page; what is known comes from the search result, the rest is in the bid document. */
export function toDetails(ref: Record<string, string>): TenderDetails {
  const known: [string, string | undefined][] = [
    ['Items', ref.items], ['Quantity', ref.quantity], ['Department', ref.department], ['Original bid number', ref.parentBidNumber],
  ];
  const fields = known.filter(([, value]) => value).map(([label, value]) => ({ section: 'Bid', label, value: value! }));
  return { fields, tables: [], notes: [], facts: {} };
}

export function documentRefs(ref: Record<string, string>, bidNumber: string): DocumentRef[] {
  if (!ref.documentPath) return [];
  return [{
    externalDocId: ref.bidId!,
    fileName: `${bidNumber.replace(/[^\w-]+/g, '-')}.pdf`,
    description: 'Bid document',
    sizeText: '',
    download: { path: ref.documentPath },
  }];
}
