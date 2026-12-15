// Database backups: one compressed file holding every record, with the record counts at the end so a cut-off
// file is noticed. It goes to Google Drive when that is set up, otherwise to the backup folder on this machine.
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip, createGzip, gunzipSync } from 'node:zlib';
import mongoose from 'mongoose';
import { config } from '@tender/core';
import { fileStore, isOnDrive } from '@tender/docs';

const { EJSON } = mongoose.mongo.BSON;
const BATCH = 500;
/** The scheduler's lock describes the running process, not data. */
const SKIP = new Set(['locks']);

export interface BackupInfo {
  location: string; bytes: number; counts: Record<string, number>;
  /** Set when Drive failed and the backup was kept on this machine instead. */
  driveProblem?: string;
}

export async function createBackup(now = new Date()): Promise<BackupInfo> {
  const db = mongoose.connection.db!;
  const names = (await db.listCollections({ type: 'collection' }).toArray()).map((c) => c.name)
    .filter((n) => !SKIP.has(n) && !n.startsWith('system.')).sort();
  const counts: Record<string, number> = {};
  async function* lines() {
    yield JSON.stringify({ format: 1, createdAt: now.toISOString() }) + '\n';
    for (const name of names) {
      counts[name] = 0;
      for await (const record of db.collection(name).find()) {
        counts[name]++;
        // Escaped as a precaution: these two are legal inside JSON text, but some line readers split on them.
        yield EJSON.stringify({ c: name, d: record }, { relaxed: false }).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029') + '\n';
      }
    }
    yield JSON.stringify({ end: true, counts }) + '\n';
  }
  await mkdir(config.BACKUP_DIR, { recursive: true });
  const name = `tender-backup-${now.toISOString().replace(/[:.]/g, '-')}.jsonl.gz`;
  const path = join(config.BACKUP_DIR, name);
  await pipeline(Readable.from(lines()), createGzip(), createWriteStream(path + '.part'));
  const data = await readFile(path + '.part');
  const files = fileStore(config);
  let driveProblem: string | undefined;
  if (files.usesDrive) {
    try {
      const { storagePath } = await files.save(name, data);
      await rm(path + '.part');
      return { location: storagePath, bytes: data.length, counts };
    } catch (error) {
      // A backup on this machine is far better than none: deleting old tenders waits for a recent backup.
      driveProblem = (error as Error).message;
    }
  }
  await writeFile(path, data);
  await rm(path + '.part');
  return { location: path, bytes: data.length, counts, ...(driveProblem ? { driveProblem } : {}) };
}

/** Reads a backup from a file on this machine or from Drive ("drive:<id>"). */
async function* readBackup(location: string) {
  const input: Readable = isOnDrive(location)
    ? Readable.from(gunzipSync(await fileStore(config).read(location)))
    : createReadStream(location).pipe(createGunzip());
  let header = false;
  let ended = false;
  for await (const line of createInterface({ input, crlfDelay: Infinity })) {
    if (!line) continue;
    if (!header) {
      if (JSON.parse(line).format !== 1) throw new Error('this is not a tender backup file');
      header = true;
      continue;
    }
    const entry = EJSON.parse(line, { relaxed: false }) as { c?: string; d?: Record<string, unknown>; end?: boolean };
    if (entry.end) {
      ended = true;
      // Read the counts as plain numbers.
      yield { counts: JSON.parse(line).counts as Record<string, number> };
    } else {
      yield { collection: entry.c!, record: entry.d! };
    }
  }
  if (!ended) throw new Error('the backup file is cut off');
}

/** Puts a backup into an empty database. It never writes over existing records. */
export async function restoreBackup(location: string, targetUrl: string) {
  // The whole file is read once before anything is written.
  let expected: Record<string, number> = {};
  for await (const entry of readBackup(location)) if (entry.counts) expected = entry.counts;
  const target = await mongoose.createConnection(targetUrl, { serverSelectionTimeoutMS: 8000 }).asPromise();
  try {
    const db = target.db!;
    for (const { name } of await db.listCollections({ type: 'collection' }).toArray()) {
      if (await db.collection(name).countDocuments({}, { limit: 1 })) {
        throw new Error(`the target database is not empty ("${name}" has records); restore into a new one`);
      }
    }
    const waiting = new Map<string, Record<string, unknown>[]>();
    const flush = async (name: string) => {
      const records = waiting.get(name);
      if (records?.length) await db.collection(name).insertMany(records);
      waiting.set(name, []);
    };
    for await (const entry of readBackup(location)) {
      if (!entry.collection) continue;
      const records = waiting.get(entry.collection) ?? [];
      records.push(entry.record!);
      waiting.set(entry.collection, records);
      if (records.length >= BATCH) await flush(entry.collection);
    }
    for (const name of waiting.keys()) await flush(name);
    const restored: Record<string, number> = {};
    for (const [name, count] of Object.entries(expected)) {
      restored[name] = await db.collection(name).countDocuments();
      if (restored[name] !== count) throw new Error(`restore of "${name}" gave ${restored[name]} records, expected ${count}`);
    }
    return restored;
  } finally {
    await target.close();
  }
}

/** Proves a backup works by restoring it into a temporary database, which is removed afterwards. */
export async function testRestore(location: string) {
  const url = new URL(config.MONGO_URL);
  url.pathname = `/${mongoose.connection.name}_restore_check_${Date.now()}`;
  try {
    return await restoreBackup(location, url.toString());
  } finally {
    const temp = await mongoose.createConnection(url.toString()).asPromise();
    await temp.dropDatabase();
    await temp.close();
  }
}
