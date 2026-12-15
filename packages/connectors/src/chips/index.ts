// Connector for Chhattisgarh's portal. Public pages only: no sign-in, and the portal asks for no captcha here.
import { HttpSession } from '../http';
import { readFormFields } from '../apeproc/parse';
import type { Connector, ConnectorSession, DocumentRef, Listing, SiteConfig } from '../types';
import { parseDetails, parseDocuments, parseList } from './parse';

const HOME = 'security/getSignInAction.do';

function open(site: SiteConfig): ConnectorSession {
  const base = site.baseUrl.endsWith('/') ? site.baseUrl : site.baseUrl + '/';
  const http = new HttpSession(base, site.requestDelayMs ?? 1500);
  const referer = { Referer: base + HOME };

  /** The hidden fields a click on a tender sends. They belong to the current visit. */
  let viewForm: Record<string, string> | undefined;

  async function loadList() {
    const first = await http.request(HOME);
    // The same request the home page's "Load live data" button makes.
    const form = readFormFields(first.body.toString('utf8'), 'loadForm');
    const live = await http.request(HOME, { form: { ...form, loadAlldata: 'Y' }, headers: referer, timeoutMs: 180_000 });
    const html = live.body.toString('utf8');
    viewForm = readFormFields(html, 'viewRfqForm');
    return html;
  }

  async function tenderPage(listing: Pick<Listing, 'sourceRef' | 'externalId'>) {
    const ref = listing.sourceRef;
    if (!ref?.rfqId) throw new Error(`tender ${listing.externalId} has no page link on the list`);
    // A visit that has gone stale is started again once.
    for (let fresh = !viewForm; ; fresh = true) {
      if (!viewForm || fresh) await loadList();
      const response = await http.request('business/rfq.action', {
        form: { ...viewForm!, rfqId: ref.rfqId, rfqPartNumber: ref.rfqPartNumber ?? '1' }, headers: referer,
      });
      const html = response.body.toString('utf8');
      // Guards against saving an error page, or another tender's page, as this one.
      if (html.includes('Organization Name') && new RegExp(`\\b${listing.externalId}\\b`).test(html)) return html;
      if (fresh) throw new Error(`page for tender ${listing.externalId} did not show that tender`);
    }
  }

  return {
    async list(type) {
      return type === 'current' ? parseList(await loadList()) : [];
    },
    async details(listing) {
      const details = parseDetails(await tenderPage(listing));
      if (!details.fields.length) throw new Error(`no details found for tender ${listing.externalId}`);
      return details;
    },
    async documents(listing) {
      return parseDocuments(await tenderPage(listing), listing.sourceRef!.rfqId!);
    },
    async download(ref: DocumentRef, maxBytes: number) {
      const response = await http.request(new URL(ref.download.path!, base).href, { maxBytes, timeoutMs: 300_000, headers: referer });
      // An error comes back as a web page, which must not be saved as the file.
      if (/text\/html/i.test(response.headers.get('content-type') ?? '') && !/attachment|filename/i.test(response.headers.get('content-disposition') ?? '')) {
        throw new Error(`site did not return a file for "${ref.fileName}"`);
      }
      return response.body;
    },
  };
}

export const chipsConnector: Connector = { id: 'chips-cg', open };

export const CHIPS_SITES = [
  {
    key: 'cg', name: 'Chhattisgarh eProcurement', baseUrl: 'https://eproc.cgstate.gov.in/CHEPS/',
    connectorId: chipsConnector.id, connectorOptions: { listTypes: ['current'] }, requestDelayMs: 1500,
  },
];
