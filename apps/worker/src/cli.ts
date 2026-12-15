import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { loginToDrive } from '@tender/docs';
import { config, connectDb, disconnectDb, KeywordSet, matchTender, Site, Tender } from '@tender/core';
import { discover } from './discover';
import { extractSite } from './extract';
import { guardDrive } from './guards';
import { checkDrive, moveFilesToDrive } from './move';
import { createBackup, restoreBackup, testRestore } from './backup';
import { sortSite } from './sort';
import { deleteOldTenders } from './cleanup';
import { enrich, prepareTracking, track } from './enrich';
import { providerFromConfig } from './llm';
import { matchSite } from './match';
import { loadSites, seedSites } from './sites';

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { site: { type: 'string' }, name: { type: 'string' }, include: { type: 'string' }, exclude: { type: 'string' }, limit: { type: 'string' }, from: { type: 'string' }, into: { type: 'string' }, client: { type: 'string' }, 'dry-run': { type: 'boolean' }, 'matched-only': { type: 'boolean' } },
});
const words = (list?: string) => (list ?? '').split(',').map((w) => w.trim()).filter(Boolean);

async function setHidden(hidden: boolean) {
  if (!values.site) throw new Error('need --site key');
  const done = await Site.updateOne({ key: values.site }, { hidden, enabled: !hidden });
  if (!done.matchedCount) throw new Error(`no site with key "${values.site}"`);
  console.log(`${values.site}: ${hidden ? 'hidden and paused' : 'shown and fetching again'}`);
}

const commands: Record<string, () => Promise<void>> = {
  /** Takes a website off the dashboard and stops fetching it; nothing is deleted: --site key */
  async hide() {
    await setHidden(true);
  },
  /** Puts a hidden website back on the dashboard and resumes fetching: --site key */
  async show() {
    await setHidden(false);
  },
  /** Deletes closed tenders older than the Settings limit. Add --dry-run to only count them. */
  async 'delete-old'() {
    const dryRun = !!values['dry-run'];
    const result = await deleteOldTenders({ dryRun, force: !dryRun });
    const before = result.cutoff ? `closed before ${result.cutoff.toISOString().slice(0, 10)}` : '';
    console.log(`${dryRun ? 'would delete' : 'deleted'} ${result.tenders} tenders and ${result.files} file records ${before}`);
  },
  async seed() {
    await seedSites();
    console.log('sites ready');
  },
  async match() {
    for (const site of await loadSites(values.site)) {
      const run = await matchSite(site.key);
      console.log(site.key, run.status, JSON.stringify(run.counts), run.errorMessages.join(' | '));
    }
  },
  /** AI decides which open tenders are related: [--site key] --limit n [--matched-only] (paid) */
  async sort() {
    const limit = Number(values.limit);
    if (!limit) throw new Error('sorting is paid: give --limit n');
    const provider = providerFromConfig();
    for (const site of await loadSites(values.site)) {
      try {
        const run = await sortSite(site, provider, limit, { onlyMatched: !!values['matched-only'] });
        console.log(site.key, run.status, JSON.stringify(run.counts), run.errorMessages.join(' | '));
        await matchSite(site.key);
      } catch (error) {
        console.error(site.key, 'failed:', (error as Error).message);
        process.exitCode = 1;
      }
    }
  },
  /** Proves the Drive key and folder work, using a small test file. */
  async 'drive-check'() {
    await checkDrive();
    console.log('Google Drive works: uploaded, read back and removed a test file');
  },
  /** Moves the files on this machine into Google Drive. */
  async 'drive-move'() {
    const result = await moveFilesToDrive((line) => console.log(line));
    console.log(`moved ${result.moved}, failed ${result.failed.length}`);
    if (result.failed.length) process.exitCode = 1;
  },
  /** Makes a database backup now. */
  async backup() {
    const info = await createBackup();
    console.log(`backup saved to ${info.location} (${Math.ceil(info.bytes / 1024)} KB)`, JSON.stringify(info.counts));
  },
  /** Proves a backup restores, using a temporary database that is removed: --from <file or drive:id> */
  async 'backup-test'() {
    if (!values.from) throw new Error('need --from <backup file or drive:id>');
    console.log('restored and counted correctly:', JSON.stringify(await testRestore(values.from)));
  },
  /** Restores into an empty database: --from <file or drive:id> --into <mongodb address> */
  async restore() {
    if (!values.from || !values.into) throw new Error('need --from <backup file or drive:id> and --into <address of an empty database>');
    console.log('restored:', JSON.stringify(await restoreBackup(values.from, values.into)));
  },
  /** Fetches details and documents: [--site key] [--limit n] */
  async enrich() {
    for (const site of await loadSites(values.site)) {
      try {
        const run = await enrich(site, { limit: Number(values.limit) || 0 });
        console.log(site.key, 'documents', run.status, JSON.stringify(run.counts), run.errorMessages.join(' | '));
      } catch (error) {
        console.error(site.key, 'failed:', (error as Error).message);
        process.exitCode = 1;
      }
    }
  },
  /** Re-checks relevant tenders for changes: [--site key] */
  async track() {
    await prepareTracking();
    for (const site of await loadSites(values.site)) {
      try {
        const run = await track(site);
        console.log(site.key, run.status, JSON.stringify(run.counts), run.errorMessages.join(' | '));
      } catch (error) {
        console.error(site.key, 'failed:', (error as Error).message);
        process.exitCode = 1;
      }
    }
  },
  /** Reads matched tenders with the AI: [--site key] [--limit n] */
  async extract() {
    const provider = providerFromConfig();
    for (const site of await loadSites(values.site)) {
      try {
        const run = await extractSite(site, provider, Number(values.limit) || 0);
        console.log(site.key, run.status, JSON.stringify(run.counts), run.errorMessages.join(' | '));
      } catch (error) {
        console.error(site.key, 'failed:', (error as Error).message);
        process.exitCode = 1;
      }
    }
  },
  /** Saves (or replaces) a keyword set: --name x --include "a,b" [--exclude "c"] */
  async keywords() {
    if (!values.name || !words(values.include).length) throw new Error('need --name and --include');
    await KeywordSet.updateOne({ name: values.name }, { include: words(values.include), exclude: words(values.exclude) }, { upsert: true });
    console.log(`keyword set "${values.name}" saved; run the match command to apply it`);
  },
  /** Shows what keywords would match, without saving anything. */
  async try() {
    const rule = { name: 'try', include: words(values.include), exclude: words(values.exclude) };
    const totals: Record<string, number> = {};
    const samples: string[] = [];
    let matched = 0;
    for await (const t of Tender.find(values.site ? { siteKey: values.site } : {}).lean().cursor()) {
      const hits = matchTender(['title', 'department', 'category', 'noticeNumber'].map((field) => ({ field, text: String((t as any)[field] ?? '') })), [rule]);
      if (!hits.length) continue;
      matched++;
      for (const h of hits) totals[h.keyword] = (totals[h.keyword] ?? 0) + 1;
      if (samples.length < 8) samples.push(`[${t.siteKey} ${t.externalId}] ${hits[0]!.keyword} in ${hits[0]!.field}: ${hits[0]!.snippet}`);
    }
    console.log('tenders matched:', matched, JSON.stringify(totals));
    console.log(samples.join('\n'));
  },
  async scrape() {
    // One site failing must not stop the others.
    for (const site of await loadSites(values.site)) {
      try {
        const run = await discover(site);
        console.log(site.key, run.status, JSON.stringify(run.counts), run.errorMessages.join(' | '));
      } catch (error) {
        console.error(site.key, 'failed:', (error as Error).message);
        process.exitCode = 1;
      }
    }
  },
};

/** Signs in to Google once, so files go to that account's My Drive: [--client downloaded-key.json] */
async function driveLogin() {
  const folder = join(homedir(), '.config', 'tender');
  const keyFile = join(folder, 'drive.json');
  const { folderId } = await loginToDrive({
    clientFile: values.client ?? join(folder, 'google-oauth.json'),
    outFile: keyFile,
    showAddress: (address) => console.log(`Open this address in your browser and click Allow:\n\n${address}\n`),
  });
  console.log(`Signed in. Add these two lines to .env:\n\nDRIVE_CREDENTIALS_FILE=${keyFile}\nDRIVE_FOLDER_ID=${folderId}`);
}

// Signing in needs no database, so it runs on its own.
if (positionals[0] === 'drive-login') {
  await driveLogin();
  process.exit(0);
}

const command = commands[positionals[0] ?? ''];
if (!command) {
  console.error(`usage: npm run cli -- <${Object.keys(commands).join('|')}> [--site key]`);
  process.exit(1);
}
await connectDb(config.MONGO_URL);
guardDrive();
try {
  await command();
} finally {
  await disconnectDb();
}
