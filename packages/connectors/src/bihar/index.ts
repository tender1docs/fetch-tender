// Connector for Bihar's portal. Public pages only: no sign-in, and the portal asks for no captcha here.
// Its pages give every visitor a short-lived guest pass, which each request for data carries.
import { HttpSession } from '../http';
import { fetchTrusting } from '../trusted-fetch';
import type { Connector, ConnectorSession, DocumentRef, Listing, SiteConfig } from '../types';
import { SECTIGO_OV_R36 } from './certificate';
import { parseDepartments, parseDetails, parseDocuments, parseList } from './parse';

/** The whole state; departments sit under it. */
const ORG_ID = '538';
/** The portal's pass lasts 15 minutes; a new one is taken well before that. */
const PASS_LIFE_MS = 10 * 60_000;

function open(site: SiteConfig): ConnectorSession {
  const base = site.baseUrl.endsWith('/') ? site.baseUrl : site.baseUrl + '/';
  const http = new HttpSession(base, site.requestDelayMs ?? 1500, undefined, fetchTrusting(SECTIGO_OV_R36));

  let pass: { value: string; takenAt: number } | undefined;
  async function guestPass() {
    if (pass && Date.now() - pass.takenAt < PASS_LIFE_MS) return pass.value;
    const response = await http.request('rest/login/provideTokenObject', {
      method: 'POST', headers: { 'Auth-Token': 'X-Requested-With', Authorization: '' },
    });
    const visitor = JSON.parse(response.body.toString('utf8')) as { jwt?: string; userTypeId?: number };
    if (!visitor.jwt || visitor.userTypeId !== 0) throw new Error('the site did not give a guest pass; it may have changed');
    pass = { value: visitor.jwt, takenAt: Date.now() };
    return pass.value;
  }

  async function data(path: string, options: { json?: unknown } = {}): Promise<any> {
    const response = await http.request(path, {
      ...options, method: 'POST', timeoutMs: 180_000,
      headers: { 'Auth-Token': 'X-Requested-With', Authorization: await guestPass() },
    });
    try {
      return JSON.parse(response.body.toString('utf8'));
    } catch {
      pass = undefined;
      throw new Error(`${path.split('?')[0]}: the site did not return data`);
    }
  }

  /** The last tender page read, so its details and file list come from one request. */
  let last: { id: string; at: number; body: any } | undefined;
  async function tenderData(listing: Pick<Listing, 'sourceRef' | 'externalId'>) {
    const id = listing.sourceRef?.tenderId;
    if (!id) throw new Error(`tender ${listing.externalId} has no page link on the list`);
    if (last?.id === id && Date.now() - last.at < 60_000) return last.body;
    const body = await data(`rest/quotation/previewTenderByTenderId?tenderId=${encodeURIComponent(id)}`);
    // Guards against saving another tender's page as this one.
    if (String(body?.orgtenderid) !== listing.externalId) throw new Error(`page for tender ${listing.externalId} did not show that tender`);
    last = { id, at: Date.now(), body };
    return body;
  }

  return {
    async list(type) {
      if (type !== 'current') return [];
      const departments = parseDepartments(await data(`rest/organization/loadAllDeptWithParent?orgId=${ORG_ID}`));
      const rows = await data('rest/openarea/getTenderList', {
        json: {
          orgId: ORG_ID, deptId: '', dateParam: '', startDate: null, endDate: null, closeDateFrom: '', closeDateTo: '',
          procatId: '', typeId: '', textFilter: null,
        },
      });
      return parseList(rows, departments);
    },
    async details(listing) {
      return parseDetails(await tenderData(listing));
    },
    async documents(listing) {
      const tenderId = listing.sourceRef?.tenderId ?? '';
      return parseDocuments(await tenderData(listing)).map((ref) => ({ ...ref, download: { ...ref.download, tenderId } }));
    },
    async download(ref: DocumentRef, maxBytes: number) {
      const { tempGrpId, tenderId, fileName, size } = ref.download;
      // The same form the page's download button sends.
      const response = await http.request('rest/openarea/downloadattachment.action', {
        form: { Authorization: await guestPass(), tempGrpId: tempGrpId!, tenderId: tenderId!, fileName: fileName!, orgId: ORG_ID },
        maxBytes, timeoutMs: 300_000,
      });
      // An error comes back as a web page, which must not be saved as the file.
      if (!/attachment/i.test(response.headers.get('content-disposition') ?? '')) throw new Error(`site did not return a file for "${ref.fileName}"`);
      if (size && response.body.length !== Number(size)) {
        throw new Error(`"${ref.fileName}" arrived incomplete (${response.body.length} of ${size} bytes)`);
      }
      return response.body;
    },
  };
}

export const biharConnector: Connector = { id: 'eproc2-bihar', open };

export const BIHAR_SITES = [
  {
    key: 'br', name: 'Bihar eProcurement', baseUrl: 'https://eproc2.bihar.gov.in/EPSV2Web/',
    connectorId: biharConnector.id, connectorOptions: { listTypes: ['current'] }, requestDelayMs: 1500,
  },
];
