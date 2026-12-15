// Connector for the portal software used by AP and Telangana. Plain HTTP only.
import { HttpSession } from '../http';
import type { Connector, ConnectorSession, DocumentRef, Listing, ListType, SiteConfig } from '../types';
import { decodeList, parseDetailPage, parseDocumentsPage, readFormFields, toDetails, toListing } from './parse';

const PAGE_SIZE = 1000;
const MAX_PAGES = 100;

const EMPTY_FILTERS = ('nTenderID nDepartmentID subDeptId ddlDistrict ddlMandal biddingType sProcurementType mECVValue1 ' +
  'mECVValue2 dtBidClosingselect dtBidClosing1 dtBidClosing2 dtTenderOpening1 dtTenderOpening2 hdnSearch4 hdnSearch ' +
  'hdncorrigendumsDetails hdncorrigendumsDetails1 hdnnoSearch hdncorrigendumsDetails2 hdnadvsearch hdnPreviousPage ' +
  'hdnIndentID hdnTenderCategory hdnProcurementID typeOfWorkFromConsolidation popUPRequestParameter ' +
  'selectedCircleDivison selectedDepartmentID selectedProcurementType selectedTypeofWork aid hdnFromStatus').split(' ');

export function listQuery(type: ListType, columnCount: number, start: number, length: number): string {
  const query = new URLSearchParams();
  for (const name of EMPTY_FILTERS) query.set(name, '');
  const set = (values: Record<string, string | number>) =>
    Object.entries(values).forEach(([k, v]) => query.set(k, String(v)));
  set({
    hdnType: type, hdnPreviousPge: 'TenderDetailsHome.html',
    hdnEncryptNames: 'hdnEncryptNames', hdnEncryptValues: 'hdnEncryptValues',
    sEcho: 1, iColumns: columnCount, sColumns: ','.repeat(columnCount - 1),
    iDisplayStart: start, iDisplayLength: length, iSortCol_0: 5, sSortDir_0: 'desc', iSortingCols: 1,
  });
  for (let i = 0; i < columnCount; i++) set({ [`mDataProp_${i}`]: i, [`bSortable_${i}`]: String(i < columnCount - 1) });
  return query.toString();
}

function open(site: SiteConfig): ConnectorSession {
  const columns = site.connectorOptions?.columns as string[] | undefined;
  if (!columns?.includes('externalId') || !columns.includes('actions')) {
    throw new Error(`site "${site.key}" needs connectorOptions.columns`);
  }
  const base = site.baseUrl.endsWith('/') ? site.baseUrl : site.baseUrl + '/';
  const http = new HttpSession(base, site.requestDelayMs ?? 1000);
  const from = (page: string) => ({ headers: { Referer: base + page } });

  let listForm: { type: ListType; fields: Record<string, string> } | undefined;
  let documentForm: Record<string, string> | undefined;

  /** Walks home page -> list page, which is what unlocks the list and tender pages. */
  async function enterList(type: ListType) {
    if (listForm?.type === type) return listForm.fields;
    const home = await http.request('login.html');
    const loginFields = readFormFields(home.body.toString('utf8'), 'loginForm');
    const page = await http.request('TenderDetailsHome.html', {
      form: { ...loginFields, hdnType: type }, ...from('login.html'),
    });
    listForm = { type, fields: readFormFields(page.body.toString('utf8'), 'tenderDetailsHome') };
    return listForm.fields;
  }

  async function openTender(path: string, listing: Pick<Listing, 'sourceRef' | 'listType' | 'externalId'>, extra: Record<string, string>) {
    const ref = listing.sourceRef;
    if (!ref) throw new Error(`tender ${listing.externalId} has no page link on the list`);
    const fields = await enterList(listing.listType);
    // Telangana accepts a list page's security token for one tender only.
    listForm = undefined;
    const response = await http.request(path, {
      form: {
        ...fields, hdnPreviousPage: 'TenderDetailsHome.html',
        hdnIndentID: ref.indentId!, hdnProcurementID: ref.procurementId!, ...extra,
      },
      ...from('TenderDetailsHome.html'),
    });
    const html = response.body.toString('utf8');
    // Guards against saving an error page, or another tender's page, as this one.
    if (!html.includes(listing.externalId)) {
      throw new Error(`page for tender ${listing.externalId} did not show that tender`);
    }
    return html;
  }

  return {
    async list(type, _keywords, onBatch) {
      await enterList(type);
      const found = new Map<string, Listing>();
      for (let start = 0, page = 0; ; page++) {
        if (page >= MAX_PAGES) throw new Error('tender list did not end; stopping');
        const response = await http.request(
          `TenderDetailsHomeJson.html?${listQuery(type, columns.length, start, PAGE_SIZE)}`,
          { headers: { Referer: base + 'TenderDetailsHome.html', 'X-Requested-With': 'XMLHttpRequest' } },
        );
        const rows = decodeList(response.body);
        const before = found.size;
        const fresh: Listing[] = [];
        for (const row of rows) {
          const listing = toListing(row, columns, type);
          if (!found.has(listing.externalId)) fresh.push(listing);
          found.set(listing.externalId, listing);
        }
        // Handed over page by page, so a failure on a later page loses nothing already read.
        if (fresh.length) await onBatch?.(fresh, `page ${page + 1}`);
        // The portal reports no total, so stop when a page brings nothing new.
        if (!rows.length || found.size === before || rows.length < PAGE_SIZE) break;
        start += rows.length;
      }
      return [...found.values()];
    },

    async details(listing) {
      const html = await openTender('ViewTender.html', listing, { hdnTenderCategory: listing.sourceRef?.tenderCategory ?? '' });
      const details = toDetails(parseDetailPage(html));
      if (!details.fields.length) throw new Error(`no details found for tender ${listing.externalId}`);
      return details;
    },

    async documents(listing) {
      const html = await openTender('ViewTenderDocuments.html', listing, {
        popUPRequestParameter: 'popUPRequestParameter', hdnFromStatus: 'moretenders',
      });
      const refs = parseDocumentsPage(html);
      documentForm = refs.length ? readFormFields(html, 'viewTenderDocBean') : undefined;
      return refs;
    },

    async download(ref: DocumentRef, maxBytes: number) {
      if (!documentForm) throw new Error('open the documents page before downloading');
      const { id, name, path } = ref.download;
      const named = name !== undefined;
      const response = await http.request(named ? 'DownLoadFile.html' : 'DownLoadFile1.html', {
        form: { ...documentForm, hdndocIds: id!, ...(named ? { hdndocName: name, hdnsPath: path! } : {}) },
        maxBytes, timeoutMs: 300_000, ...from('ViewTenderDocuments.html'),
      });
      if (!/attachment/i.test(response.headers.get('content-disposition') ?? '')) {
        throw new Error(`site did not return a file for "${ref.fileName}"`);
      }
      return response.body;
    },
  };
}

export const apeprocConnector: Connector = { id: 'apeproc-family', open };

/** Ready-made settings for the two portals verified so far. */
export const KNOWN_SITES = [
  {
    key: 'ap', name: 'Andhra Pradesh eProcurement', baseUrl: 'https://tender.apeprocurement.gov.in/',
    connectorId: apeprocConnector.id,
    connectorOptions: { columns: ['department', 'externalId', 'noticeNumber', 'category', 'title', 'estimatedValue', 'bidStartAt', 'closingAt', 'actions'] },
  },
  {
    key: 'tg', name: 'Telangana eProcurement', baseUrl: 'https://tender.telangana.gov.in/',
    connectorId: apeprocConnector.id,
    // Telangana's portal offers no "upcoming" list.
    connectorOptions: { listTypes: ['current'], columns: ['department', 'externalId', 'noticeNumber', 'category', 'title', 'estimatedValue', 'publishedAt', 'bidStartAt', 'closingAt', 'actions'] },
  },
];
