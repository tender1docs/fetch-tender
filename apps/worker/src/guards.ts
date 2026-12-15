// Puts the circuit breaker in front of the outside services: each website, the AI and Google Drive.
import { getConnector, OutageError, type ConnectorSession, type SiteConfig } from '@tender/connectors';
import { guard } from '@tender/core';
import { setDriveGuard } from '@tender/docs';
import { BadAnswer, type LlmProvider } from '@tender/llm';

/** Only failures to get an answer count. A strange page for one tender does not mean the website is down. */
export const isSiteOutage = (error: unknown) => error instanceof OutageError;
/** A reply that cannot be used still shows the AI answered. */
export const isAiOutage = (error: unknown) => !(error instanceof BadAnswer);
/** "Not found" is about one file. Anything else, including a bad key or no space, affects them all. */
export const isDriveOutage = (error: unknown) => (error as { status?: number }).status !== 404;

export function guardSession(siteKey: string, session: ConnectorSession): ConnectorSession {
  const run = <T>(work: () => Promise<T>) => guard(`website:${siteKey}`, work, isSiteOutage);
  return {
    manualFiles: session.manualFiles,
    resumable: session.resumable,
    list: (type, keywords, onBatch, onProgress, options) => run(() => session.list(type, keywords, onBatch, onProgress, options)),
    details: (listing) => run(() => session.details(listing)),
    documents: (listing) => run(() => session.documents(listing)),
    download: (ref, maxBytes) => run(() => session.download(ref, maxBytes)),
    // Passed through the same breaker: a picture that will not load is the website being down.
    captcha: session.captcha ? (ref) => run(() => session.captcha!(ref)) : undefined,
    downloadWithCaptcha: session.downloadWithCaptcha
      ? (ref, answer, maxBytes) => run(() => session.downloadWithCaptcha!(ref, answer, maxBytes))
      : undefined,
  };
}

export const openSite = (site: SiteConfig) => guardSession(site.key, getConnector(site.connectorId).open(site));

export const guardProvider = (provider: LlmProvider): LlmProvider =>
  ({ ...provider, generateJson: (request) => guard('ai', () => provider.generateJson(request), isAiOutage) });

/** Called once by each program that uses Drive. */
export const guardDrive = () => setDriveGuard((work) => guard('google-drive', work, isDriveOutage));
