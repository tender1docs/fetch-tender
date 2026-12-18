import mongoose, { Schema, type InferSchemaType } from 'mongoose';

const { Mixed, ObjectId } = Schema.Types;

const siteSchema = new Schema({
  key: { type: String, required: true, unique: true },
  name: { type: String, required: true },
  baseUrl: { type: String, required: true },
  connectorId: { type: String, required: true },
  connectorOptions: { type: Mixed, default: {} },
  enabled: { type: Boolean, default: true },
  /** Kept out of the dashboard. Its saved tenders stay in the database. */
  hidden: { type: Boolean, default: false },
  schedule: { type: String, default: '0 6 * * *' },
  /** How deep keywords are searched. Chosen per site after analysing it. */
  matchDepth: { type: String, enum: ['list', 'details', 'documents'], default: 'list' },
  matchFields: { type: [String], default: ['title', 'category', 'noticeNumber'] },
  requestDelayMs: { type: Number, default: 1000 },
}, { timestamps: true });

const keywordSetSchema = new Schema({
  name: { type: String, required: true, unique: true },
  include: { type: [String], default: [] },
  exclude: { type: [String], default: [] },
  siteKeys: { type: [String], default: [] }, // empty = all sites
  enabled: { type: Boolean, default: true },
}, { timestamps: true });

const matchSchema = new Schema({
  keywordSet: String, keyword: String, field: String, snippet: String,
}, { _id: false });

const tenderSchema = new Schema({
  siteKey: { type: String, required: true },
  externalId: { type: String, required: true },
  listType: { type: String, enum: ['current', 'upcoming'], default: 'current' },
  title: String,
  department: String,
  category: String,
  noticeNumber: String,
  estimatedValue: { type: Number, default: null },
  estimatedValueRaw: String,
  publishedAt: { type: Date, default: null },
  bidStartAt: { type: Date, default: null },
  closingAt: { type: Date, default: null },
  /** Site-specific ids needed to open details and documents. */
  sourceRef: { type: Mixed, default: {} },
  rawRow: { type: Mixed },
  contentHash: String,
  contentChangedAt: Date,
  details: { type: Mixed, default: null },
  detailsFetchedAt: Date,
  documentsFetchedAt: Date,
  /** Set once every file has arrived at least once; later fetches are compared with that copy. */
  documentsBaselineAt: Date,
  /** Last time the page and all files were read successfully. */
  checkedAt: Date,
  matches: { type: [matchSchema], default: [] },
  isMatch: { type: Boolean, default: false },
  matchedAt: Date,
  /** Fetches in a row where the website's list no longer showed this open tender. */
  missedFetches: Number,
  missingSince: Date,
  /** Set when a tender first matches; cleared once the team has been told. */
  announceNew: Boolean,
  /** Last time the change check tried this tender, so one broken page cannot hold up the rest. */
  trackTriedAt: Date,
  /** AI readings of the current material that came back unusable. */
  aiFailure: { inputHash: String, count: Number },
  firstSeenAt: { type: Date, required: true, immutable: true },
  lastSeenAt: { type: Date, required: true },
}, { timestamps: true, minimize: false });
tenderSchema.index({ siteKey: 1, externalId: 1 }, { unique: true });
// One for each way the dashboard orders the list, for matches and for every tender.
const LIST_ORDERS: Record<string, 1 | -1>[] = [{ closingAt: 1 }, { firstSeenAt: -1 }, { estimatedValue: -1 }];
for (const order of LIST_ORDERS) {
  tenderSchema.index({ ...order, _id: 1 });
  tenderSchema.index({ isMatch: 1, ...order, _id: 1 });
  // The same lists grouped by state.
  tenderSchema.index({ siteKey: 1, ...order, _id: 1 });
  tenderSchema.index({ isMatch: 1, siteKey: 1, ...order, _id: 1 });
}
// The scheduler works one website at a time (served by { siteKey, closingAt, _id } above).
tenderSchema.index({ siteKey: 1, isMatch: 1 });
tenderSchema.index({ siteKey: 1, announceNew: 1 }, { partialFilterExpression: { announceNew: true } });
tenderSchema.index({ category: 1 });

/** History of what moved on a tender (budget, dates...). Old values are never lost. */
const tenderChangeSchema = new Schema({
  tenderId: { type: ObjectId, ref: 'Tender', required: true },
  siteKey: String,
  externalId: String,
  fields: [{ _id: false, field: String, from: Mixed, to: Mixed }],
  detectedAt: { type: Date, required: true },
  /** Older records have no value here, so they are never announced after the fact. */
  announced: { type: Boolean, default: false },
  /**
   * Names this exact change on this day. A step that is cut off and run again finds the same change again;
   * the name makes the second record impossible instead of a duplicate.
   */
  dedupeKey: { type: String, unique: true, sparse: true },
}, { minimize: false });
tenderChangeSchema.index({ tenderId: 1, detectedAt: -1 });
// Holds only the few changes still waiting to be announced.
tenderChangeSchema.index({ siteKey: 1, detectedAt: 1 }, { partialFilterExpression: { announced: false } });

const documentSchema = new Schema({
  tenderId: { type: ObjectId, ref: 'Tender', required: true, index: true },
  externalDocId: { type: String, required: true },
  fileName: String,
  /** Path inside the downloaded archive; empty for the downloaded file itself. */
  innerPath: { type: String, default: '' },
  description: String,
  sizeBytes: Number,
  sha256: String,
  storagePath: String,
  text: String,
  textMethod: String,
  needsOcr: { type: Boolean, default: false },
  error: String,
  /** Set when the website no longer offers the file. Our copy is kept. */
  removedAt: { type: Date, default: null },
  /** Set when the stored copy was cleared after the tender closed. The record and its text stay. */
  clearedAt: { type: Date, default: null },
}, { timestamps: true });
documentSchema.index({ tenderId: 1, externalDocId: 1, innerPath: 1 }, { unique: true });

const extractionSchema = new Schema({
  tenderId: { type: ObjectId, ref: 'Tender', required: true, index: true },
  provider: String,
  llmModel: String,
  promptVersion: String,
  inputHash: { type: String, index: true },
  /** The tender page text the AI was given, kept so quotes from it can be checked again later. */
  websiteText: String,
  result: Mixed,
  usage: Mixed,
  /** Page and line of every cited quote, saved at reading time so opening a tender does not re-search megabytes of document text. */
  locations: Mixed,
}, { timestamps: true, minimize: false });
extractionSchema.index({ tenderId: 1, createdAt: -1 });

const userSchema = new Schema({
  email: { type: String, required: true, unique: true, lowercase: true, trim: true },
  name: String,
  passwordHash: { type: String, required: true },
  role: { type: String, enum: ['admin', 'member'], default: 'member' },
  enabled: { type: Boolean, default: true },
  /** Raised to sign a user out everywhere. */
  tokenVersion: { type: Number, default: 0 },
}, { timestamps: true });

/** Team-wide decision on a tender, kept apart so scraping never touches it. */
const tenderStatusSchema = new Schema({
  tenderId: { type: ObjectId, ref: 'Tender', required: true, unique: true },
  status: { type: String, enum: ['new', 'interested', 'rejected', 'applied'], default: 'new' },
  notes: [{ text: String, by: String, at: Date }],
  updatedBy: String,
  /** Only shortlisted tenders are re-checked for postponements, corrigenda and other changes. */
  shortlisted: { type: Boolean, default: false },
  shortlistedAt: Date,
  shortlistedBy: String,
  /** Recorded by the team. Once there is a result, the tender is no longer checked. */
  result: {
    type: new Schema({
      outcome: { type: String, enum: ['won', 'lost', 'awarded', 'cancelled'], required: true },
      winner: String, amount: Number, note: String, by: String, at: Date,
    }, { _id: false }),
    default: undefined,
  },
}, { timestamps: true });

tenderStatusSchema.index({ shortlisted: 1 }, { partialFilterExpression: { shortlisted: true } });
tenderStatusSchema.index({ 'result.outcome': 1 }, { partialFilterExpression: { 'result.outcome': { $exists: true } } });

/** What the AI said about one tender and one keyword, so it is asked only once. */
const relevanceSchema = new Schema({
  tenderId: { type: ObjectId, ref: 'Tender', required: true },
  siteKey: { type: String, required: true, index: true },
  keyword: { type: String, required: true },
  /** Empty until the AI has given a usable answer. */
  related: { type: Boolean, default: null },
  /** The headline that was answered. A different headline is asked again. */
  fingerprint: String,
  failedFingerprint: String,
  failures: { type: Number, default: 0 },
  llmModel: String,
  checkedAt: Date,
});
relevanceSchema.index({ tenderId: 1, keyword: 1 }, { unique: true });

const notificationSchema = new Schema({
  /** Empty for alerts about the system itself, such as the AI not answering. */
  tenderId: { type: ObjectId, ref: 'Tender' },
  kind: { type: String, enum: ['new', 'changed', 'removed', 'result', 'missed', 'ai', 'system'], required: true },
  title: String,
  detail: String,
  readBy: { type: [ObjectId], default: [] },
  /** Fixed name for this notification, so re-running the same step never writes it twice. */
  dedupeKey: { type: String, unique: true, sparse: true },
}, { timestamps: { createdAt: true, updatedAt: false } });
notificationSchema.index({ createdAt: -1 });
// Lets the alerts list find which tenders have alerts from the index alone, not by reading every alert.
notificationSchema.index({ tenderId: 1 });

const runSchema = new Schema({
  siteKey: { type: String, required: true, index: true },
  stage: { type: String, required: true },
  status: { type: String, enum: ['running', 'ok', 'partial', 'failed', 'stopped'], default: 'running' },
  startedAt: { type: Date, required: true },
  finishedAt: Date,
  counts: { type: Mixed, default: {} },
  errorMessages: { type: [String], default: [] },
}, { minimize: false });
runSchema.index({ startedAt: -1 });
runSchema.index({ siteKey: 1, stage: 1, startedAt: -1 });

/** Work waiting for the worker process. The dashboard adds jobs; only the worker runs them. */
const jobSchema = new Schema({
  type: { type: String, enum: ['pipeline', 'rematch'], required: true },
  siteKey: { type: String, required: true },
  status: { type: String, enum: ['queued', 'running', 'done', 'failed'], default: 'queued' },
  requestedBy: String,
  /** Failed or cut-short tries before this one. */
  attempts: { type: Number, default: 0 },
  /** A retry waits until this time. */
  runAfter: { type: Date, default: null },
  startedAt: Date,
  finishedAt: Date,
  error: String,
  /** What the whole worker used while this job ran (shared with jobs running beside it), to size the server. */
  resources: { type: Schema.Types.Mixed, default: undefined },
}, { timestamps: true });
// At most one waiting job of each kind per site.
jobSchema.index({ type: 1, siteKey: 1 }, { unique: true, partialFilterExpression: { status: 'queued' } });
jobSchema.index({ status: 1, createdAt: 1 });

export const Job = mongoose.model('Job', jobSchema);

/**
 * A long list being fetched in groups (departments, keywords). Each group is noted once its tenders are saved,
 * so a fetch cut short by a restart or a failure continues from there instead of starting again.
 */
const listCheckpointSchema = new Schema({
  /** "<site>:<list type>". */
  _id: { type: String, required: true },
  startedAt: { type: Date, required: true },
  groups: { type: [String], default: [] },
}, { versionKey: false });
export const ListCheckpoint = mongoose.model('ListCheckpoint', listCheckpointSchema);

export async function enqueue(type: 'pipeline' | 'rematch', siteKey: string, requestedBy: string) {
  try {
    // A new request runs now, even when a delayed retry of the same job is already waiting.
    await Job.updateOne(
      { type, siteKey, status: 'queued' }, { $set: { runAfter: null, attempts: 0 }, $setOnInsert: { requestedBy } }, { upsert: true },
    );
  } catch (error) {
    if ((error as { code?: number }).code !== 11000) throw error; // already queued
  }
}

export const Site = mongoose.model('Site', siteSchema);
export const hiddenSiteKeys = (): Promise<string[]> => Site.find({ hidden: true }).distinct('key');
export const KeywordSet = mongoose.model('KeywordSet', keywordSetSchema);
export const Tender = mongoose.model('Tender', tenderSchema);
export const TenderChange = mongoose.model('TenderChange', tenderChangeSchema);
export const TenderDocument = mongoose.model('TenderDocument', documentSchema);
export const Extraction = mongoose.model('Extraction', extractionSchema);
export const User = mongoose.model('User', userSchema);
export const TenderStatus = mongoose.model('TenderStatus', tenderStatusSchema);
/** Shortlisted tenders that have no result yet: the ones still being tracked. */
export const trackedTenderIds = (): Promise<unknown[]> =>
  TenderStatus.find({ shortlisted: true, 'result.outcome': { $exists: false } }).distinct('tenderId');
export const Run = mongoose.model('Run', runSchema);

/** Settings changed from the dashboard. One document, id "app". */
const settingsSchema = new Schema({
  _id: { type: String, default: 'app' },
  /** Most rupees the AI may cost in one calendar month. 0 switches the AI off. */
  aiMonthlyBudgetRupees: { type: Number, default: 0 },
  /** Most rupees the AI may cost in one day (India time). 0 = no daily cap, only the monthly one. Paces a monthly budget so new tenders keep getting read all month. */
  aiDailyBudgetRupees: { type: Number, default: 0 },
  /** The two AI switches. Both also need a budget above zero. */
  aiSortingOn: { type: Boolean, default: true },
  aiReadingOn: { type: Boolean, default: true },
  /** Most tenders sorted, and most tenders read, per website in one run. */
  aiSortPerRun: { type: Number, default: 1000 },
  aiReadPerRun: { type: Number, default: 40 },
  /** Prices used to turn tokens into rupees. Change them when the provider changes its prices. */
  usdPerMillionInput: { type: Number, default: 0.75 },
  usdPerMillionOutput: { type: Number, default: 3.75 },
  rupeesPerUsd: { type: Number, default: 95 },
  /** Nothing is deleted until this is switched on. */
  clearFilesEnabled: { type: Boolean, default: false },
  /** Days after closing before a file nobody is interested in is cleared from storage. */
  clearFilesDaysAfterClose: { type: Number, default: 0 },
  /** Whole tenders are deleted only once this is switched on. */
  deleteTendersEnabled: { type: Boolean, default: false },
  /** Months after closing before a tender nobody shortlisted is deleted with everything saved about it. */
  deleteTendersMonthsAfterClose: { type: Number, default: 3 },
}, { timestamps: true });
export const Settings = mongoose.model('Settings', settingsSchema);
export const Relevance = mongoose.model('Relevance', relevanceSchema);
/** One saved decision per passage wording, so the same wording is always read the same way. */
const passageLabelSchema = new Schema({
  key: { type: String, required: true, unique: true },
  kind: { type: String, enum: ['eligibility', 'term', 'none'], required: true },
  type: String,
  topic: String,
  unsure: { type: Boolean, default: false },
}, { timestamps: true });
export const PassageLabel = mongoose.model('PassageLabel', passageLabelSchema);
export const Notification = mongoose.model('Notification', notificationSchema);

export type SiteDoc = InferSchemaType<typeof siteSchema>;
export type TenderDoc = InferSchemaType<typeof tenderSchema>;

export async function connectDb(url: string) {
  await mongoose.connect(url, { serverSelectionTimeoutMS: 8000 });
  return mongoose.connection;
}
export const disconnectDb = () => mongoose.disconnect();
