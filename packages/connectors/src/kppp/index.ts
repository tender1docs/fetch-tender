// Connector for Karnataka Public Procurement Portal (KPPP). Public APIs only: no sign-in or captcha.
import { HttpSession } from '../http';
import type { Connector, ConnectorSession, DocumentRef, Listing, SiteConfig } from '../types';
import { parseDetails, parseDocuments, parseList } from './parse';

const API_PREFIX = 'supplier-registration-service/v1/api/portal-service/';
const PAGE_SIZE = 100;

type Category = 'GOODS' | 'WORKS' | 'SERVICES';

const CATEGORY_ENDPOINTS: Record<
  Category,
  { search: string; fullView: string; files: string; download: string }
> = {
  GOODS: {
    search: `${API_PREFIX}search-eproc-tenders`,
    fullView: 'goods-tender-full-view',
    files: 'get-goods-tender-files',
    download: 'goods-tender-file',
  },
  WORKS: {
    search: `${API_PREFIX}works/search-eproc-tenders`,
    fullView: 'works-tender-full-view',
    files: 'get-works-tender-files',
    download: 'works-tender-file',
  },
  SERVICES: {
    search: `${API_PREFIX}services/search-eproc-tenders`,
    fullView: 'service-tender-full-view',
    files: 'get-services-tender-files',
    download: 'services-tender-file',
  },
};

function getCategoryConfig(raw?: string) {
  const key = (raw ?? 'GOODS').toUpperCase() as Category;
  return CATEGORY_ENDPOINTS[key] ?? CATEGORY_ENDPOINTS.GOODS;
}

function open(site: SiteConfig): ConnectorSession {
  const base = site.baseUrl.endsWith('/') ? site.baseUrl : site.baseUrl + '/';
  const http = new HttpSession(base, site.requestDelayMs ?? 500);

  async function fetchCategory(category: Category, onBatch?: (listings: Listing[], label: string) => Promise<void> | void): Promise<Listing[]> {
    const ep = CATEGORY_ENDPOINTS[category];
    const all: Listing[] = [];
    const fetchPage = async (page: number) => {
      const response = await http.request(`${ep.search}?page=${page}&size=${PAGE_SIZE}`, {
        method: 'POST',
        json: { category, status: 'PUBLISHED' },
        timeoutMs: 60_000,
      });
      const rows = JSON.parse(response.body.toString('utf8'));
      const totalHeader = response.headers.get('x-total-count');
      return { rows: Array.isArray(rows) ? rows : [], total: totalHeader ? Number(totalHeader) : NaN };
    };
    const first = await fetchPage(0);
    const firstParsed = parseList(first.rows, 'current');
    all.push(...firstParsed);
    if (firstParsed.length) await onBatch?.(firstParsed, `${category} page 1`);
    if (first.rows.length >= PAGE_SIZE) {
      // Pages are independent once the total is known, so a site may fetch several at once (parallelPages, default sequential).
      const parallel = Math.max(1, Number(site.connectorOptions?.parallelPages) || 1);
      let nextPage = 1;
      let knownTotal = first.total;
      const worker = async () => {
        for (;;) {
          if (Number.isFinite(knownTotal) && nextPage * PAGE_SIZE >= knownTotal) return;
          const page = nextPage++;
          const { rows, total } = await fetchPage(page);
          if (Number.isFinite(total)) knownTotal = total;
          const parsed = parseList(rows, 'current');
          if (parsed.length) {
            all.push(...parsed);
            await onBatch?.(parsed, `${category} page ${page + 1}`);
          }
          if (rows.length < PAGE_SIZE) { knownTotal = page * PAGE_SIZE + rows.length; return; }
        }
      };
      await Promise.all(Array.from({ length: parallel }, worker));
    }
    return all;
  }

  return {
    async list(type, _keywords, onBatch) {
      if (type !== 'current') return [];
      const categories: Category[] = ['GOODS', 'WORKS', 'SERVICES'];
      const results: Listing[] = [];
      for (const cat of categories) {
        results.push(...(await fetchCategory(cat, onBatch)));
      }
      return results;
    },

    async details(listing) {
      const nitId = listing.sourceRef?.nitId;
      if (!nitId) throw new Error(`tender ${listing.externalId} has no nitId`);
      const ep = getCategoryConfig(listing.sourceRef?.category);
      const response = await http.request(`${API_PREFIX}${encodeURIComponent(nitId)}/${ep.fullView}`, {
        timeoutMs: 60_000,
      });
      const body = JSON.parse(response.body.toString('utf8'));
      const details = parseDetails(body);
      if (!details.fields.length) throw new Error(`no details found for tender ${listing.externalId}`);
      return details;
    },

    async documents(listing) {
      const nitId = listing.sourceRef?.nitId;
      if (!nitId) throw new Error(`tender ${listing.externalId} has no nitId`);
      const category = listing.sourceRef?.category ?? 'GOODS';
      const ep = getCategoryConfig(category);
      const response = await http.request(`${API_PREFIX}${encodeURIComponent(nitId)}/${ep.files}`, {
        timeoutMs: 60_000,
      });
      const files = JSON.parse(response.body.toString('utf8'));
      return parseDocuments(files, nitId, category);
    },

    async download(ref: DocumentRef, maxBytes: number) {
      const { nitId, uuid, category } = ref.download;
      if (!nitId || !uuid) throw new Error(`missing download reference for "${ref.fileName}"`);
      const ep = getCategoryConfig(category);
      const response = await http.request(
        `${API_PREFIX}${encodeURIComponent(nitId)}/${ep.download}/${encodeURIComponent(uuid)}/download-file`,
        { maxBytes, timeoutMs: 300_000 },
      );
      if (
        /text\/html/i.test(response.headers.get('content-type') ?? '') &&
        !/attachment|filename/i.test(response.headers.get('content-disposition') ?? '')
      ) {
        throw new Error(`site did not return a file for "${ref.fileName}"`);
      }
      return response.body;
    },
  };
}

export const kpppConnector: Connector = { id: 'kppp-karnataka', open };

export const KPPP_SITES = [
  {
    key: 'ka',
    name: 'Karnataka eProcurement (KPPP)',
    baseUrl: 'https://kppp.karnataka.gov.in/',
    connectorId: kpppConnector.id,
    connectorOptions: { listTypes: ['current'] },
    requestDelayMs: 500,
  },
];
