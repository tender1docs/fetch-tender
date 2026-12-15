// Connector for the Government e-Marketplace. Public pages only: no sign-in.
// GeM holds tens of thousands of bids, so it is searched for the saved keywords instead of read in full.
import { HttpSession, ListStoppedError } from '../http';
import type { Connector, ConnectorSession, Listing, SiteConfig } from '../types';
import { documentRefs, parseSearch, toDetails } from './parse';

const PAGE = 'all-bids';
/** Ten bids a page. A keyword with more than this is too broad to be useful. */
const MAX_PAGES = 200;

/** The same search the page's own search box sends. */
export const searchPayload = (keyword: string, page: number) => ({
  page,
  param: { searchBid: keyword, searchType: 'fullText' },
  filter: { bidStatusType: 'ongoing_bids', byType: 'all', highBidValue: '', byEndDate: { from: '', to: '' }, sort: 'Bid-End-Date-Oldest' },
});

function open(site: SiteConfig): ConnectorSession {
  const base = site.baseUrl.endsWith('/') ? site.baseUrl : site.baseUrl + '/';
  // Few connector retries: the proxy in front of GeM already retries each request several times with fresh connections, so deep retry stacks here only multiply stalls.
  const http = new HttpSession(base, site.requestDelayMs ?? 1500, Number(process.env.WEBSITE_RETRIES) || 2);

  /** The page hands every visitor a token that each search must send back. */
  async function visit() {
    const html = (await http.request(PAGE, { timeoutMs: 120_000 })).body.toString('utf8');
    const token = /csrf_bd_gem_nk['"]\s*:\s*['"]([0-9a-f]+)['"]/.exec(html)?.[1];
    if (!token) throw new Error('GeM did not show its bid list; it may be showing a bot check');
    return token;
  }

  return {
    resumable: true,
    async list(type, keywords = [], onBatch, onProgress, options = {}) {
      if (type !== 'current') return [];
      const words = [...new Set(keywords.map((k) => k.trim().toLowerCase()).filter(Boolean))];
      if (!words.length) throw new Error('GeM is searched by keyword; enable a keyword set for it first');
      let token = await visit();
      let tokenAt = Date.now();
      const found = new Map<string, Listing>();
      const report = (done: number) => onProgress?.({ keywords: words.length, keywordsDone: done, requests: http.stats.requests, retries: http.stats.retries });
      report(0);
      for (const [index, word] of words.entries()) {
        // Already saved by an earlier fetch that was cut short.
        if (options.skip?.has(word)) { report(index + 1); continue; }
        if (options.shouldStop?.()) throw new ListStoppedError(`stopped after ${index} of ${words.length} keywords; the next start continues from there`);
        const batch: Listing[] = [];
        const fetchPage = async (page: number) => {
          // GeM's CSRF cookie lasts 20 minutes; refresh before it expires on long keyword lists.
          if (Date.now() - tokenAt > 15 * 60_000) {
            token = await visit();
            tokenAt = Date.now();
          }
          const response = await http.request('all-bids-data', {
            form: { payload: JSON.stringify(searchPayload(word, page)), csrf_bd_gem_nk: token },
            headers: { Referer: base + PAGE, 'X-Requested-With': 'XMLHttpRequest' },
            acceptStatuses: [404],
            timeoutMs: 120_000,
          });
          return parseSearch(response.body.toString('utf8'));
        };
        // Pages are independent searches, so a site may fetch several at once (parallelPages, default sequential).
        const parallel = Math.max(1, Number(site.connectorOptions?.parallelPages) || 1);
        let seen = 0;
        let total = Infinity;
        let nextPage = 1;
        let tooBroad = false;
        let keywordFailed = false;
        const worker = async () => {
          for (;;) {
            if (keywordFailed || seen >= total) return;
            const page = nextPage++;
            if (page > MAX_PAGES) { tooBroad = true; return; }
            let result: Awaited<ReturnType<typeof fetchPage>>;
            try {
              result = await fetchPage(page);
            } catch {
              // One page that never answers must not throw away the whole keyword (and stall every later run at the same keyword): keep what arrived, move on.
              keywordFailed = true;
              return;
            }
            for (const listing of result.listings) {
              if (!found.has(listing.externalId)) batch.push(listing);
              found.set(listing.externalId, listing);
            }
            seen += result.rows;
            total = result.total;
            if (!result.rows) return;
          }
        };
        await Promise.all(Array.from({ length: parallel }, worker));
        if (tooBroad) throw new Error(`keyword "${word}" has more than ${MAX_PAGES} pages of bids; make it more specific`);
        if (onBatch) await onBatch(batch, word);
        report(index + 1);
      }
      return [...found.values()];
    },
    async details(listing) {
      if (!listing.sourceRef) throw new Error(`tender ${listing.externalId} has no page link on the list`);
      return toDetails(listing.sourceRef);
    },
    async documents(listing) {
      if (!listing.sourceRef) throw new Error(`tender ${listing.externalId} has no page link on the list`);
      return documentRefs(listing.sourceRef, listing.externalId);
    },
    async download(ref, maxBytes) {
      const response = await http.request(ref.download.path!, { maxBytes, timeoutMs: 300_000, headers: { Referer: base + PAGE } });
      // An error or bot check comes back as a web page, which must not be saved as the file.
      if (response.body.subarray(0, 5).toString() !== '%PDF-') throw new Error(`site did not return a file for "${ref.fileName}"`);
      return response.body;
    },
  };
}

export const gemConnector: Connector = { id: 'gem-bidplus', open };

export const GEM_SITES = [
  {
    key: 'gem', name: 'Government e-Marketplace (GeM)', baseUrl: 'https://bidplus.gem.gov.in/',
    connectorId: gemConnector.id, connectorOptions: { listTypes: ['current'], searchByKeyword: true }, requestDelayMs: 1500,
    // Off until a real fetch has been checked.
    enabled: false,
  },
];
