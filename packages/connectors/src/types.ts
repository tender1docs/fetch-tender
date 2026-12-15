export type ListType = 'current' | 'upcoming';

export interface SiteConfig {
  key: string;
  baseUrl: string;
  connectorId: string;
  connectorOptions?: Record<string, unknown>;
  requestDelayMs?: number;
}

export interface Listing {
  externalId: string;
  listType: ListType;
  title: string;
  department: string;
  category: string;
  noticeNumber: string;
  estimatedValue: number | null;
  estimatedValueRaw: string;
  publishedAt: Date | null;
  bidStartAt: Date | null;
  closingAt: Date | null;
  /** Whatever the connector needs later to open this tender. */
  sourceRef: Record<string, string> | null;
  rawRow: unknown;
}

export interface DetailPage {
  fields: { section: string; label: string; value: string }[];
  tables: { section: string; headers: string[]; rows: string[][] }[];
  notes: { section: string; text: string }[];
}

export interface TenderDetails extends DetailPage {
  facts: Record<string, unknown>;
}

export interface DocumentRef {
  externalDocId: string;
  fileName: string;
  description: string;
  sizeText: string;
  /** Connector-specific values needed to download the file. */
  download: Record<string, string>;
}

/** A picture the website wants a person to read before it hands over a file. */
export interface Captcha {
  image: Buffer;
  contentType: string;
}

/** How far a long list has got, such as departments read out of all of them. Shown while the list is fetched. */
export type Progress = Record<string, number>;

/** For long lists read in groups (departments, keywords): what to leave out, and when to stop early. */
export interface ListOptions {
  /** Groups already saved by an earlier, unfinished fetch. They are not asked for again. */
  skip?: ReadonlySet<string>;
  /** Only tenders published since then are needed. Used by sites that list newest first. */
  since?: Date;
  /** Checked between groups. When it says stop, the list ends with ListStoppedError. */
  shouldStop?: () => boolean;
}

export interface ConnectorSession {
  /** True when `list` honours `options.skip`, so a cut-short fetch can continue from where it stopped. */
  resumable?: boolean;
  /** Every file sits behind a captcha, so the daily fetch leaves files alone. */
  manualFiles?: boolean;
  /** `keywords` is only given to sites set to be searched by keyword. */
  list(type: ListType, keywords?: string[], onBatch?: (listings: Listing[], label: string) => Promise<void> | void, onProgress?: (progress: Progress) => void, options?: ListOptions): Promise<Listing[]>;
  details(listing: Pick<Listing, 'sourceRef' | 'listType' | 'externalId'>): Promise<TenderDetails>;
  documents(listing: Pick<Listing, 'sourceRef' | 'listType' | 'externalId'>): Promise<DocumentRef[]>;
  /**
   * Only valid for refs returned by the latest documents() call. Websites that ask for a captcha leave this out,
   * because nobody is there to read the picture.
   */
  download(ref: DocumentRef, maxBytes: number): Promise<Buffer>;
  /** Sites that ask a person to read a picture before a file can be downloaded. */
  captcha?(ref: DocumentRef): Promise<Captcha>;
  /** Downloads a file with the answer to the picture from captcha(), in the same website session. */
  downloadWithCaptcha?(ref: DocumentRef, captcha: string, maxBytes: number): Promise<Buffer>;
  /** The website session's cookies, for when the picture and the answer arrive in separate requests. */
  sessionState?(): Record<string, string>;
  /** Picks the website session back up from sessionState(). */
  restoreSessionState?(state: Record<string, string>): void;
}

export interface Connector {
  id: string;
  open(site: SiteConfig): ConnectorSession;
}
