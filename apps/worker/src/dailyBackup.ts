// The daily backup, recorded like any other step so a failure shows on the Activity page.
import { readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { config, logEvent, Run } from '@tender/core';
import { createBackup } from './backup';
import { withRun } from './runs';
import { warnSystem } from './systemAlert';

const DUE_AFTER_MS = 24 * 3600_000;
/** Local backup files kept on this machine; older ones are removed so daily backups cannot fill the disk. */
const KEEP_BACKUPS = 14;

/** Removes local backup files beyond the newest few. Housekeeping only: it must never fail the backup itself. */
async function pruneOldBackups() {
  try {
    const files = (await readdir(config.BACKUP_DIR)).filter((f) => f.startsWith('tender-backup-') && f.endsWith('.jsonl.gz'));
    if (files.length <= KEEP_BACKUPS) return;
    const timed = await Promise.all(files.map(async (f) => ({ f, at: (await stat(join(config.BACKUP_DIR, f))).mtimeMs })));
    timed.sort((a, b) => b.at - a.at);
    for (const old of timed.slice(KEEP_BACKUPS)) await rm(join(config.BACKUP_DIR, old.f));
  } catch { /* keeping or removing old files must not hide whether tonight's backup worked */ }
}

export async function dailyBackup() {
  try {
    await withRun('all', 'backup', async (log) => {
      const info = await createBackup();
      log.add('records', Object.values(info.counts).reduce((a, b) => a + b, 0));
      log.add('kilobytes', Math.ceil(info.bytes / 1024));
      logEvent('backup.done', { location: info.location, bytes: info.bytes, driveProblem: info.driveProblem });
      await pruneOldBackups();
      if (info.driveProblem) {
        log.add('keptOnThisComputer');
        await warnSystem('backup-drive', 'The backup was kept on this computer', `Google Drive did not take it, so it was saved here instead. Problem: ${info.driveProblem}`);
      }
    });
  } catch (error) {
    logEvent('backup.failed', { error: (error as Error).message });
    await warnSystem('backup', 'The daily backup failed', `Old tenders are not deleted while there is no recent backup. Problem: ${(error as Error).message}`);
  }
}

/** A backup missed while the computer was off is made at start. */
export async function backupIfDue(now = Date.now()) {
  if (!(await Run.exists({ stage: 'backup', status: 'ok', startedAt: { $gt: new Date(now - DUE_AFTER_MS) } }))) await dailyBackup();
}
