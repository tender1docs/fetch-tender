// Page readers for Chhattisgarh's e-procurement portal (CHiPS).
import * as cheerio from 'cheerio';
import { cleanText, parseIndianDate, parseMoney } from '@tender/core/normalise';
import type { DocumentRef, Listing, TenderDetails, DetailPage } from '../types';

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** Reads "2026-11-16 10:00:00 AM" (list) and "16 Nov, 2026 10:00:00 AM IST" (tender page), both Indian time. */
export function parseCgDate(input: string | null | undefined): Date | null {
  const text = cleanText(input);
  const listed = /^(\d{4})-(\d{2})-(\d{2})\s+(\d{1,2}:\d{2})(?::\d{2})?\s*([AP]M)/i.exec(text);
  if (listed) return parseIndianDate(`${listed[3]}/${listed[2]}/${listed[1]} ${listed[4]} ${listed[5]}`);
  const shown = /^(\d{1,2})\s+([A-Za-z]{3})[a-z]*,?\s+(\d{4})\s+(\d{1,2}:\d{2})(?::\d{2})?\s*([AP]M)/i.exec(text);
  if (!shown) return null;
  const month = MONTHS.indexOf(shown[2]!.toLowerCase()) + 1;
  return month ? parseIndianDate(`${shown[1]}/${month}/${shown[3]} ${shown[4]} ${shown[5]}`) : null;
}

const withoutComments = (html: string) => html.replace(/<!--[\s\S]*?-->/g, '');
const ROW_LINK = /viewRfq\(\s*'?(\d+)'?\s*,\s*'?(\d+)'?\s*\)/;

/** The open tenders on the home page, after its "Load live data" button. */
export function parseList(html: string): Listing[] {
  const found = new Map<string, Listing>();
  for (const part of withoutComments(html).split(/<tr(?=[\s>])/i).slice(1)) {
    const row = part.slice(0, part.search(/<\/tr>/i) >>> 0);
    const link = ROW_LINK.exec(row);
    if (!link) continue;
    const $ = cheerio.load(`<table><tbody><tr${row}</tr></tbody></table>`);
    const cells = $('tr').first().children('td');
    if (cells.length < 6) throw new Error('a tender row has fewer columns than expected; the site may have changed');
    const cell = (i: number) => cleanText(cells.eq(i).text());
    // Long descriptions are cut short on screen; the full text sits in the pop-up beside it.
    const title = cleanText(cells.eq(4).find('.tooltiptext').text()) || cell(4);
    const closingAt = parseCgDate(cell(3));
    if (!cell(1) || !closingAt) throw new Error('a tender row has no number or due date; the site may have changed');
    const [, rfqId, rfqPartNumber] = link;
    found.set(rfqId!, {
      externalId: rfqId!,
      listType: 'current',
      title,
      // The list does not name the department; each tender's own page does.
      department: '',
      category: '',
      noticeNumber: cell(1),
      estimatedValueRaw: cell(5),
      estimatedValue: parseMoney(cell(5)),
      publishedAt: null,
      bidStartAt: parseCgDate(cell(2)),
      closingAt,
      sourceRef: { rfqId: rfqId!, rfqPartNumber: rfqPartNumber! },
      rawRow: [cell(1), cell(2), cell(3), title, cell(5), cell(6)],
    });
  }
  return [...found.values()];
}

/** Changes every time the page is opened, so keeping it would report a change on every check. */
const VOLATILE = /^time left$/i;

function tenderPart(html: string): string {
  const clean = withoutComments(html).replace(/<(script|style|select|marquee)\b[\s\S]*?<\/\1>/gi, '');
  const from = clean.indexOf('Organization Name');
  if (from < 0) throw new Error('tender page not recognised');
  // Below the tender the page lists news about other tenders, which changes by itself and must be left out.
  const rest = clean.slice(from);
  const news = /viewNotice\s*\(|<th[^>]*>\s*Dated\s*</i.exec(rest);
  const to = news ? from + Math.max(0, rest.lastIndexOf('<table', news.index)) : clean.length;
  return clean.slice(clean.lastIndexOf('<table', from), to > from ? to : clean.length);
}

export function parseDetails(html: string): TenderDetails {
  const $ = cheerio.load(tenderPart(html));
  const page: DetailPage = { fields: [], tables: [], notes: [] };
  const open = new Map<unknown, DetailPage['tables'][number]>();
  $('tr').each((_, el) => {
    const node = $(el);
    if (node.find('table').length) return;
    const values = node.children('td, th').map((_, c) => cleanText($(c).text())).get().filter(Boolean);
    if (!values.length || /^no data found$/i.test(values[0]!)) return;
    const table = node.closest('table')[0];
    if (/^sl\.?\s*no\.?$/i.test(values[0]!)) {
      const created = { section: 'Tender', headers: values, rows: [] as string[][] };
      open.set(table, created);
      page.tables.push(created);
    } else if (open.has(table)) {
      open.get(table)!.rows.push(values);
    } else if (values.length % 2 === 0) {
      for (let i = 0; i < values.length; i += 2) {
        if (!VOLATILE.test(values[i]!)) page.fields.push({ section: 'Tender', label: values[i]!, value: values[i + 1]! });
      }
    }
  });

  // The documents a bidder must send sit in one table per envelope, whose headings are not on the page itself.
  const required = $('table[id^="rfqAttachmentTable"] tr').map((_, el) => {
    const cells = $(el).children('td').map((_, c) => cleanText($(c).text())).get();
    return cells.length >= 4 && /^\d+$/.test(cells[0]!) ? { name: cells[1]!, type: cells[2]! } : null;
  }).get().filter(Boolean) as { name: string; type: string }[];
  if (required.length) {
    page.tables.push({ section: 'Required documents', headers: ['Document Name', 'Document Type'], rows: required.map((r) => [r.name, r.type]) });
  }

  const field = (pattern: RegExp) => page.fields.find((f) => pattern.test(f.label))?.value ?? null;
  const money = (raw: string | null) => (raw === null ? null : { raw, amount: parseMoney(raw) });
  const number = (raw: string | null) => (raw && /^\d+(\.\d+)?$/.test(raw) ? Number(raw) : null);
  return {
    ...page,
    facts: {
      department: field(/^organization name$/i),
      estimatedValue: money(field(/^estimated value$/i)),
      tenderFee: money(field(/^tender\/processing\/bid fees$/i)),
      bidSecurity: money(field(/^emd\/bid security$/i)),
      paymentModes: field(/^emd\/bid security payment options$/i),
      bidStartAt: parseCgDate(field(/^bid submission start date$/i)),
      closingAt: parseCgDate(field(/^bid due date$/i)),
      tenderType: field(/^nit type$/i),
      typeOfWork: field(/^procurement category$/i),
      officer: field(/^rfq processor$/i),
      bidValidityDays: number(field(/^bid validity period/i)),
      periodOfCompletionMonths: number(field(/work completion time \(in months\)/i)),
      requiredDocuments: required,
      eligibilityNotes: [],
    },
  };
}

/** Attachment links of this tender. Their one-time token makes each link valid for the current visit only. */
export function parseDocuments(html: string, rfqId: string): DocumentRef[] {
  const part = tenderPart(html);
  const $ = cheerio.load(html);
  const labels = new Map<string, string>();
  const tender = cheerio.load(part);
  tender('tr').each((_, el) => {
    const cells = tender(el).children('td').map((_, c) => cleanText(tender(c).text())).get().filter(Boolean);
    if (cells.length >= 3 && /^\d+$/.test(cells[0]!)) labels.set(cells[1]!, cells[2]!);
  });
  const refs = new Map<string, DocumentRef>();
  $('[href*="openAttachment"], [onclick*="openAttachment"]').each((_, el) => {
    const source = $(el).attr('href')?.includes('openAttachment') ? $(el).attr('href')! : $(el).attr('onclick')!;
    const path = /\/CHEPS\/business\/doc\.action\?[^'"]*openAttachment[^'"]*/.exec(source)?.[0]
      ?? /\/CHEPS\/business\/doc\.action\?[^'"]*/.exec(source)?.[0];
    if (!path) return;
    const query = new URLSearchParams(path.slice(path.indexOf('?') + 1));
    const stored = query.get('fileName');
    if (!stored || query.get('entityId') !== rfqId || query.get('entityName') !== 'rfq') return;
    refs.set(stored, {
      externalDocId: stored,
      // The portal puts two reference numbers in front of the uploaded name.
      fileName: stored.replace(/^\d+_\d+_/, ''),
      description: labels.get(stored) ?? '',
      sizeText: '',
      download: { path },
    });
  });
  return [...refs.values()];
}
