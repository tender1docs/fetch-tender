// The whole file path with a stand-in for Google Drive: download, re-check, move old files, clear.
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { ConnectorSession } from '@tender/connectors';
import { config, connectDb, disconnectDb, Settings, Tender, TenderDocument } from '@tender/core';
import { fileStore, setDriveFactory } from '@tender/docs';
import { clearFiles } from '../src/cleanup';
import { fetchDocuments } from '../src/enrich';
import { checkDrive, moveFilesToDrive } from '../src/move';
import type { RunLog } from '../src/runs';

const drive = new Map<string, Buffer>();
let uploads = 0;
let failing = false;
const fake = () => ({
  put: async (sha256: string, _name: string, data: Buffer) => {
    if (failing) throw new Error('Drive is unreachable');
    if (!drive.has(sha256)) { drive.set(sha256, data); uploads++; }
    return sha256;
  },
  get: async (id: string) => drive.get(id)!,
  remove: async (id: string) => void drive.delete(id),
});

let root = '';
const useDrive = (on: boolean) => Object.assign(config, { DRIVE_ENABLED: on ? 'true' : 'false', DRIVE_CREDENTIALS_FILE: on ? 'key.json' : '', DRIVE_FOLDER_ID: on ? 'folder' : '' });
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'drive-flow-'));
  config.STORAGE_DIR = root;
  setDriveFactory(fake);
  const db = await connectDb(process.env.TEST_MONGO_URL ?? 'mongodb://127.0.0.1:27017/tender_test_drive');
  await db.dropDatabase();
});
beforeEach(async () => {
  drive.clear(); uploads = 0; failing = false;
  await Promise.all([Tender.deleteMany({}), TenderDocument.deleteMany({}), Settings.deleteMany({})]);
  await rm(root, { recursive: true, force: true });
});
afterAll(async () => { useDrive(false); setDriveFactory(); await disconnectDb(); await rm(root, { recursive: true, force: true }); });

const session = {
  documents: async () => [{ externalDocId: '1', fileName: 'terms.txt', description: '', sizeText: '', download: {} }],
  download: async () => Buffer.from('the terms'),
} as unknown as ConnectorSession;
const log = () => {
  const errors: string[] = [];
  return { errors, counts: {}, add: () => {}, error: (m: string) => void errors.push(m), problems: () => errors.length } as RunLog & { errors: string[] };
};
const create = (more: object = {}) => Tender.create({ siteKey: 's', externalId: '1', firstSeenAt: new Date(), lastSeenAt: new Date(), ...more });
const fetch = async () => { const l = log(); const done = await fetchDocuments(session, await Tender.findOne().lean(), l); return { done, errors: l.errors }; };
const localFiles = async () => (await readdir(root, { recursive: true, withFileTypes: true }).catch(() => [])).filter((f) => f.isFile()).length;

describe('files in Google Drive', () => {
  it('sends unzipped files to Drive, keeps nothing on this machine, and uploads once', async () => {
    useDrive(true);
    await create();
    expect((await fetch()).done).toBe(true);
    await fetch();
    const doc = (await TenderDocument.findOne().lean())!;
    expect(doc.storagePath).toMatch(/^drive:/);
    expect((await fileStore(config).read(doc.storagePath!)).toString()).toBe('the terms');
    expect(uploads).toBe(1);
    expect(await localFiles()).toBe(0);
  });

  it('saves no record when the upload fails, and tries again next time', async () => {
    useDrive(true);
    await create();
    failing = true;
    const first = await fetch();
    expect(first.done).toBe(false);
    expect(first.errors.join()).toContain('unreachable');
    expect(await TenderDocument.countDocuments()).toBe(0);
    expect(await localFiles()).toBe(0);
    failing = false;
    expect((await fetch()).done).toBe(true);
    expect(await TenderDocument.countDocuments()).toBe(1);
  });

  it('refuses half a setup instead of quietly storing on this machine', () => {
    expect(() => fileStore({ STORAGE_DIR: root, DRIVE_ENABLED: 'true', DRIVE_CREDENTIALS_FILE: 'key.json', DRIVE_FOLDER_ID: '' })).toThrow('both');
  });

  it('keeps new files on this machine while the switch is off, even with the keys set, and still opens old Drive files', async () => {
    useDrive(true);
    await create();
    await fetch();
    const onDrive = (await TenderDocument.findOne().lean())!;
    Object.assign(config, { DRIVE_ENABLED: 'false' });
    await TenderDocument.deleteMany({});
    await Tender.updateMany({}, { $unset: { documentsFetchedAt: 1, documentsBaselineAt: 1 } });
    expect((await fetch()).done).toBe(true);
    const local = (await TenderDocument.findOne().lean())!;
    expect(local.storagePath).not.toMatch(/^drive:/);
    expect(await localFiles()).toBe(1);
    expect(uploads).toBe(1);
    expect((await fileStore(config).read(onDrive.storagePath!)).toString()).toBe('the terms');
  });

  it('moves old files across, leaving a file in place while its upload fails', async () => {
    useDrive(false);
    await create();
    await fetch();
    const before = (await TenderDocument.findOne().lean())!;
    useDrive(true);
    failing = true;
    expect(await moveFilesToDrive()).toMatchObject({ moved: 0, failed: [expect.stringContaining('unreachable')] });
    await expect(stat(join(root, before.storagePath!))).resolves.toBeTruthy();
    failing = false;
    expect(await moveFilesToDrive()).toEqual({ moved: 1, failed: [] });
    const after = (await TenderDocument.findOne().lean())!;
    expect(after.storagePath).toMatch(/^drive:/);
    expect(after.updatedAt).toEqual(before.updatedAt);
    expect(await localFiles()).toBe(0);
    expect(await moveFilesToDrive()).toEqual({ moved: 0, failed: [] });
  });

  it('clears a closed tender’s file from Drive', async () => {
    useDrive(true);
    await create({ closingAt: new Date(Date.now() - 86_400_000) });
    await fetch();
    await Settings.create({ _id: 'app', clearFilesEnabled: true });
    expect(await clearFiles()).toBe(1);
    expect(drive.size).toBe(0);
  });

  it('checks the connection with a test file and leaves nothing behind', async () => {
    useDrive(true);
    await checkDrive();
    expect(uploads).toBe(1);
    expect(drive.size).toBe(0);
  });
});
