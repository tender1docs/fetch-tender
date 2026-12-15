// Moves files already on this machine into Google Drive. Safe to run again: finished files are skipped.
import { checksum, fileStore, isOnDrive } from '@tender/docs';
import { config, TenderDocument } from '@tender/core';

export async function moveFilesToDrive(report: (line: string) => void = () => {}) {
  const files = fileStore(config);
  if (!files.usesDrive) throw new Error('set DRIVE_ENABLED=true, DRIVE_CREDENTIALS_FILE and DRIVE_FOLDER_ID in .env first');
  const records = await TenderDocument.find({ storagePath: { $ne: null } }).select('storagePath sha256 fileName').lean();
  // Identical files are stored once, so each location is moved once for all its records.
  const local = new Map(records.filter((r) => !isOnDrive(r.storagePath!)).map((r) => [r.storagePath!, r]));
  let moved = 0;
  const failed: string[] = [];
  for (const [path, record] of local) {
    try {
      const data = await files.read(path);
      if (record.sha256 && checksum(data) !== record.sha256) throw new Error('the copy on this machine does not match its record');
      const saved = await files.save(record.fileName ?? 'file', data);
      await TenderDocument.updateMany({ storagePath: path }, { $set: { storagePath: saved.storagePath } }, { timestamps: false });
      // The local copy goes only after Drive confirmed the content and the records point there.
      await files.remove(path);
      moved++;
      report(`moved ${record.fileName}`);
    } catch (error) {
      failed.push(`${record.fileName}: ${(error as Error).message}`);
      report(`FAILED ${record.fileName}: ${(error as Error).message}`);
    }
  }
  return { moved, failed };
}

/** Uploads a small file, reads it back and bins it, to prove the key and folder work. */
export async function checkDrive() {
  const files = fileStore(config);
  if (!files.usesDrive) throw new Error('set DRIVE_ENABLED=true, DRIVE_CREDENTIALS_FILE and DRIVE_FOLDER_ID in .env first');
  const data = Buffer.from(`Tender monitor connection test ${new Date().toISOString()}\n`);
  const saved = await files.save('connection-test.txt', data);
  try {
    if (!(await files.read(saved.storagePath)).equals(data)) throw new Error('the file read back is different');
  } finally {
    await files.remove(saved.storagePath);
  }
}
