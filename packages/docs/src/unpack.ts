import yauzl, { type Entry, type ZipFile } from 'yauzl';

export interface UnpackedFile {
  /** Path inside the archive, "" for a file that was not an archive. Display only: never used on disk. */
  innerPath: string;
  name: string;
  data: Buffer;
}

export interface UnpackLimits {
  maxFiles: number;
  maxTotalBytes: number;
  maxDepth: number;
}

export const DEFAULT_LIMITS: UnpackLimits = { maxFiles: 600, maxTotalBytes: 600_000_000, maxDepth: 4 };

const isZip = (name: string, data: Buffer) => /\.zip$/i.test(name) && data.subarray(0, 2).toString() === 'PK';

/** Opens ZIPs, including ZIPs inside ZIPs. Limits protect the server from hostile archives. */
export async function unpack(fileName: string, data: Buffer, limits = DEFAULT_LIMITS) {
  const files: UnpackedFile[] = [];
  const problems: string[] = [];
  let totalBytes = 0;

  async function walk(name: string, content: Buffer, path: string, depth: number): Promise<void> {
    if (!isZip(name, content)) {
      files.push({ innerPath: path, name, data: content });
      return;
    }
    if (depth >= limits.maxDepth) {
      problems.push(`${path || name}: archives nested too deeply`);
      return;
    }
    await readZip(content, async (entry, read) => {
      const entryPath = path ? `${path}/${entry.fileName}` : entry.fileName;
      if (files.length >= limits.maxFiles) throw new Error('archive has too many files');
      totalBytes += entry.uncompressedSize;
      if (totalBytes > limits.maxTotalBytes) throw new Error('archive is too large when unpacked');
      try {
        await walk(entry.fileName.split('/').pop()!, await read(), entryPath, depth + 1);
      } catch (error) {
        if (/archive (has too many|is too large)/.test((error as Error).message)) throw error;
        problems.push(`${entryPath}: ${(error as Error).message}`);
      }
    });
  }

  try {
    await walk(fileName, data, '', 0);
  } catch (error) {
    problems.push((error as Error).message);
  }
  return { files, problems };
}

function readZip(data: Buffer, onEntry: (entry: Entry, read: () => Promise<Buffer>) => Promise<void>) {
  return new Promise<void>((resolve, reject) => {
    // Entry names are only labels here, so odd names are tolerated rather than rejected.
    yauzl.fromBuffer(data, { lazyEntries: true, decodeStrings: true, validateEntrySizes: true }, (openError, zip?: ZipFile) => {
      if (openError || !zip) return reject(openError ?? new Error('could not open archive'));
      zip.on('error', reject);
      zip.on('end', () => resolve());
      zip.on('entry', (entry: Entry) => {
        if (/\/$/.test(entry.fileName) || /(^|\/)(__MACOSX|\.DS_Store|Thumbs\.db)/.test(entry.fileName)) return zip.readEntry();
        const read = () =>
          new Promise<Buffer>((done, fail) => {
            zip.openReadStream(entry, (error, stream) => {
              if (error || !stream) return fail(error ?? new Error('could not read entry'));
              const chunks: Buffer[] = [];
              stream.on('data', (c: Buffer) => chunks.push(c));
              stream.on('error', fail);
              stream.on('end', () => done(Buffer.concat(chunks)));
            });
          });
        onEntry(entry, read).then(() => zip.readEntry(), reject);
      });
      zip.readEntry();
    });
  });
}
