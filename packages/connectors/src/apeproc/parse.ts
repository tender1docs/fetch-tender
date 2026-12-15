// Page readers for the portal software shared by the AP and Telangana sites.
import * as cheerio from 'cheerio';
import { cleanText, parseIndianDate, parseMoney } from '@tender/core/normalise';
import type { DetailPage, DocumentRef, Listing, ListType, TenderDetails } from '../types';

export function readFormFields(html: string, formName: string): Record<string, string> {
  // Read the raw text between the form tags: these pages are malformed, and an HTML tree
  // places many of a form's fields outside it although a browser still submits them.
  const opening = new RegExp(`<form\\b[^>]*\\b(?:name|id)\\s*=\\s*"${formName}"[^>]*>`, 'i').exec(html);
  if (!opening) throw new Error(`form "${formName}" not found; the site layout may have changed`);
  const start = opening.index + opening[0].length;
  const end = html.indexOf('</form>', start);
  const $ = cheerio.load(html.slice(start, end < 0 ? undefined : end));
  const fields: Record<string, string> = {};
  $('input[name]').each((_, el) => {
    const type = ($(el).attr('type') ?? 'text').toLowerCase();
    if (!['submit', 'button', 'radio', 'checkbox'].includes(type)) fields[$(el).attr('name')!] = $(el).attr('value') ?? '';
  });
  return fields;
}

/** The list endpoint returns plain JSON on some portals and base64 JSON on others. */
export function decodeList(body: Buffer): unknown[][] {
  const text = body.toString('utf8').trim();
  const json = text.startsWith('{') ? text : Buffer.from(text, 'base64').toString('utf8');
  let parsed: { aaData?: unknown };
  try {
    parsed = JSON.parse(json);
  } catch {
    throw new Error('tender list was not JSON; the session may have been rejected');
  }
  if (!Array.isArray(parsed.aaData)) throw new Error('tender list has no rows field; the site may have changed');
  return parsed.aaData as unknown[][];
}

export function toListing(row: unknown[], columns: string[], listType: ListType): Listing {
  if (row.length !== columns.length) {
    throw new Error(`list has ${row.length} columns, expected ${columns.length}; check this site's column settings`);
  }
  const cell = (name: string) => cleanText(String(row[columns.indexOf(name)] ?? ''));
  const externalId = cell('externalId');
  if (!externalId) throw new Error('list row without a tender id');
  const view = /viewBtn\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)/.exec(cell('actions'));
  return {
    externalId,
    listType,
    title: cell('title'),
    department: cell('department'),
    category: cell('category').toUpperCase(),
    noticeNumber: cell('noticeNumber'),
    estimatedValueRaw: cell('estimatedValue'),
    estimatedValue: parseMoney(cell('estimatedValue')),
    publishedAt: parseIndianDate(cell('publishedAt')),
    bidStartAt: parseIndianDate(cell('bidStartAt')),
    closingAt: parseIndianDate(cell('closingAt')),
    sourceRef: view ? { indentId: view[1]!, tenderCategory: view[2]!, procurementId: view[3]! } : null,
    rawRow: row.slice(0, columns.indexOf('actions')),
  };
}

export function parseDetailPage(html: string): DetailPage {
  const $ = cheerio.load(html);
  $('script, style').remove();
  const page: DetailPage = { fields: [], tables: [], notes: [] };
  let section = 'Summary';
  const openTables = new Map<unknown, DetailPage['tables'][number]>();

  $('.card-title, .panel-title, tr').each((_, el) => {
    const node = $(el);
    if (!node.is('tr')) {
      section = cleanText(node.text()) || section;
      return;
    }
    if (node.find('table').length) return; // layout wrapper
    const cells = node.children('td, th');
    const values = cells.map((_, c) => cleanText($(c).text())).get();
    if (!values.some(Boolean)) return;

    const table = node.closest('table')[0];
    const open = openTables.get(table);
    if (open) {
      open.rows.push(values);
      return;
    }
    const isHeader =
      values.length >= 3 &&
      (cells.toArray().every((c) => $(c).is('th')) ||
        node.parent().is('thead') ||
        /^s\.?\s*no\.?$/i.test(values[0]!) ||
        values.includes('Mode of Payment'));
    if (isHeader) {
      const created = { section, headers: values, rows: [] };
      openTables.set(table, created);
      page.tables.push(created);
    } else if (values.length === 1) {
      page.notes.push({ section, text: values[0]! });
    } else if (values.length % 2 === 0) {
      for (let i = 0; i < values.length; i += 2) {
        if (values[i]) page.fields.push({ section, label: values[i]!, value: values[i + 1]! });
      }
    }
  });
  return page;
}

const SECURITY_AMOUNT = /^bid security.*(amount|\(inr\))/i;
const EMPTY = /^(n\/?a|not applicable|nil|-+|\(\s*\))?$/i;

export function toDetails(page: DetailPage): TenderDetails {
  const field = (...patterns: RegExp[]): string | null => {
    for (const pattern of patterns) {
      const hit = page.fields.find((f) => pattern.test(f.label) && !EMPTY.test(f.value));
      if (hit) return hit.value;
    }
    return null;
  };
  /** Some portals show a value as a column of a small table instead of a label. */
  const column = (pattern: RegExp): string | null => {
    for (const table of page.tables) {
      const index = table.headers.findIndex((h) => pattern.test(h));
      const value = index >= 0 ? table.rows[0]?.[index] : undefined;
      if (value && !EMPTY.test(value)) return value;
    }
    return null;
  };
  const money = (raw: string | null) => (raw === null ? null : { raw, amount: parseMoney(raw) });
  const number = (raw: string | null) => (raw && /^\d+(\.\d+)?$/.test(raw) ? Number(raw) : null);

  const requiredDocuments = page.tables.find((t) => t.headers.some((h) => /^document name$/i.test(h)));
  const nameAt = requiredDocuments?.headers.findIndex((h) => /^document name$/i.test(h)) ?? -1;
  const typeAt = requiredDocuments?.headers.findIndex((h) => /^document type$/i.test(h)) ?? -1;

  // Telangana lists bid security in a table, with one row per schedule on multi-part tenders.
  const securityTable = page.tables.find((t) => t.headers.some((h) => SECURITY_AMOUNT.test(h)));
  const amountAt = securityTable?.headers.findIndex((h) => SECURITY_AMOUNT.test(h)) ?? -1;
  const scheduleAt = securityTable?.headers.findIndex((h) => /^schedule name$/i.test(h)) ?? -1;
  const rows = securityTable?.rows ?? [];
  // With several schedules, no single row stands for the whole tender.
  const tableSecurity = rows.length === 1 ? column(SECURITY_AMOUNT) : null;
  const bidSecuritySchedules = rows.length > 1
    ? rows.filter((r) => r[amountAt] && !EMPTY.test(r[amountAt]!))
        .map((r) => ({ schedule: r[scheduleAt] ?? '', raw: r[amountAt]!, amount: parseMoney(r[amountAt]) }))
    : [];

  return {
    ...page,
    facts: {
      estimatedValue: money(field(/^estimated contract value/i)),
      tenderFee: money(field(/^(tender|bid document|tender document) (fee|cost)/i)),
      transactionFee: money(field(/^transaction fee/i)),
      bidSecurity: money(field(SECURITY_AMOUNT) ?? tableSecurity),
      bidSecuritySchedules,
      bidSecurityInFavourOf: field(/^bid security.*favou?r of/i) ?? column(/^bid security.*favou?r of/i),
      paymentModes: field(/^mode of payment/i) ?? column(/^mode of payment/i),
      periodOfCompletionMonths: number(field(/^period of completion/i)),
      bidValidityDays: number(field(/^bid validity/i)),
      bidStartAt: parseIndianDate(field(/^bid submission start date/i, /^start date/i)),
      preBidAt: parseIndianDate(field(/^pre.?bid meeting date/i, /^pre.?bid meeting opening date/i)),
      closingAt: parseIndianDate(field(/closing date/i)),
      tenderType: field(/^tender type/i),
      typeOfWork: field(/^type of (work|product|service)/i),
      formOfContract: field(/^form of contract/i),
      consortium: field(/^consortium/i),
      evaluationType: field(/^(tender )?evaluation type/i),
      officer: field(/^officer inviting/i),
      address: field(/^address/i),
      contact: field(/^contact details/i),
      email: field(/^e-?mail/i),
      requiredDocuments: (requiredDocuments?.rows ?? []).map((r) => ({ name: r[nameAt] ?? '', type: r[typeAt] ?? '' })),
      eligibilityNotes: page.notes.filter((n) => /terms|eligib/i.test(n.section)),
    },
  };
}

export function parseDocumentsPage(html: string): DocumentRef[] {
  const $ = cheerio.load(html);
  if (!/Tender Documents/i.test($('body').text())) throw new Error('documents page not recognised');
  const refs = new Map<string, DocumentRef>();
  $('a[onclick^="downloadFun"]').each((_, el) => {
    const args = [...($(el).attr('onclick') ?? '').matchAll(/'((?:[^'\\]|\\.)*)'/g)].map((m) => m[1]!.replace(/\\(.)/g, '$1'));
    const [id, name, path] = args;
    if (!id) return;
    const cells = $(el).closest('tr').children('td').map((_, c) => cleanText($(c).text())).get();
    refs.set(id, {
      externalDocId: id,
      fileName: cleanText($(el).text()) || name || id,
      description: cells[2] ?? '',
      sizeText: cells[3] ?? '',
      download: name !== undefined ? { id, name, path: path ?? '' } : { id },
    });
  });
  return [...refs.values()];
}
