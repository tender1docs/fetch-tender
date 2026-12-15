import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import mongoose from 'mongoose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { config, connectDb, disconnectDb, Tender, TenderDocument } from '@tender/core';
import { setDriveFactory } from '@tender/docs';
import { createBackup, restoreBackup, testRestore } from '../src/backup';

const base = 'mongodb://127.0.0.1:27017/';
const url = process.env.TEST_MONGO_URL ?? `${base}tender_test_backup`;
const restored = `${base}tender_test_backup_restored`;
let dir = '';

const inRestored = async <T>(work: (db: NonNullable<mongoose.Connection['db']>) => Promise<T>) => {
  const connection = await mongoose.createConnection(restored).asPromise();
  try { return await work(connection.db!); } finally { await connection.close(); }
};

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'backup-'));
  Object.assign(config, { BACKUP_DIR: dir, MONGO_URL: url, DRIVE_ENABLED: 'false', DRIVE_CREDENTIALS_FILE: '', DRIVE_FOLDER_ID: '' });
  const db = await connectDb(url);
  await db.dropDatabase();
  await inRestored((d) => d.dropDatabase());
  const tender = await Tender.create({ siteKey: 's', externalId: '1', title: 'తెలుగు\nsecond\u2028third\u2029line', estimatedValue: 5.5, firstSeenAt: new Date(), lastSeenAt: new Date() });
  await TenderDocument.create({ tenderId: tender._id, externalDocId: '1', text: 'x'.repeat(100_000) });
});
afterAll(async () => { await inRestored((d) => d.dropDatabase()); await disconnectDb(); await rm(dir, { recursive: true, force: true }); });

describe('database backup', () => {
  it('restores every record exactly, with its ids, dates and numbers', async () => {
    const info = await createBackup();
    expect(info.counts).toMatchObject({ tenders: 1, tenderdocuments: 1 });
    await restoreBackup(info.location, restored);
    for (const name of ['tenders', 'tenderdocuments']) {
      const original = await mongoose.connection.db!.collection(name).find().toArray();
      expect(await inRestored((d) => d.collection(name).find().toArray())).toEqual(original);
    }
  });

  it('will not restore over existing records', async () => {
    const info = await createBackup();
    await expect(restoreBackup(info.location, restored)).rejects.toThrow('not empty');
  });

  it('rejects a file that was cut off, before writing anything', async () => {
    const info = await createBackup();
    const lines = gunzipSync(await readFile(info.location)).toString().trim().split('\n');
    const broken = join(dir, 'broken.jsonl.gz');
    await writeFile(broken, gzipSync(lines.slice(0, -1).join('\n') + '\n'));
    await inRestored((d) => d.dropDatabase());
    await expect(restoreBackup(broken, restored)).rejects.toThrow('cut off');
    expect(await inRestored((d) => d.collection('tenders').countDocuments())).toBe(0);
  });

  it('keeps the backup on this computer when Google Drive fails, and says why', async () => {
    Object.assign(config, { DRIVE_ENABLED: 'true', DRIVE_CREDENTIALS_FILE: 'key.json', DRIVE_FOLDER_ID: 'folder' });
    setDriveFactory(() => ({ put: async () => { throw new Error('invalid_grant'); }, get: async () => Buffer.alloc(0), remove: async () => {} }));
    try {
      const info = await createBackup();
      expect(info.driveProblem).toContain('invalid_grant');
      expect(info.location.startsWith(dir)).toBe(true);
      expect(gunzipSync(await readFile(info.location)).toString()).toContain('"end":true');
    } finally {
      Object.assign(config, { DRIVE_ENABLED: 'false', DRIVE_CREDENTIALS_FILE: '', DRIVE_FOLDER_ID: '' });
      setDriveFactory();
    }
  });

  it('can prove a backup works and leaves no extra database behind', async () => {
    const info = await createBackup();
    expect(await testRestore(info.location)).toMatchObject({ tenders: 1 });
    const { databases } = await mongoose.connection.db!.admin().listDatabases();
    expect(databases.filter((d) => d.name.includes('restore_check'))).toEqual([]);
  });
});
