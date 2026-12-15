import { apeprocConnector, KNOWN_SITES as APEPROC_SITES } from './apeproc/index';
import { BIHAR_SITES, biharConnector } from './bihar/index';
import { CHIPS_SITES, chipsConnector } from './chips/index';
import { KPPP_SITES, kpppConnector } from './kppp/index';
import { GEM_SITES, gemConnector } from './gem/index';
import { GEPNIC_SITES, gepnicConnector } from './gepnic/index';
import type { Connector } from './types';

export * from './types';
export { CaptchaRejectedError, ListStoppedError, onWebsiteActivity, OutageError, SessionExpiredError } from './http';
/** Ready-made settings for the portals checked so far. */
export const KNOWN_SITES = [...APEPROC_SITES, ...CHIPS_SITES, ...BIHAR_SITES, ...KPPP_SITES, ...GEM_SITES, ...GEPNIC_SITES];

const connectors = new Map<string, Connector>([
  [apeprocConnector.id, apeprocConnector],
  [chipsConnector.id, chipsConnector],
  [biharConnector.id, biharConnector],
  [kpppConnector.id, kpppConnector],
  [gemConnector.id, gemConnector],
  [gepnicConnector.id, gepnicConnector],
]);

export function getConnector(id: string): Connector {
  const connector = connectors.get(id);
  if (!connector) throw new Error(`unknown connector "${id}"`);
  return connector;
}
export const connectorIds = () => [...connectors.keys()];
