import { createHash } from 'node:crypto';
import { mkdir, rename, stat, writeFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { extensionOf } from './extract';

/** Files are named by their content, so names from websites never touch the disk. */
export async function storeFile(root: string, name: string, data: Buffer) {
  const sha256 = createHash('sha256').update(data).digest('hex');
  const ext = extensionOf(name);
  const relative = join(sha256.slice(0, 2), ext ? `${sha256}.${ext}` : sha256);
  const target = join(root, relative);
  if (!(await stat(target).catch(() => null))) {
    await mkdir(join(root, sha256.slice(0, 2)), { recursive: true });
    await writeFile(target + '.part', data);
    await rename(target + '.part', target);
  }
  return { sha256, storagePath: relative };
}

export function storedFilePath(root: string, storagePath: string): string {
  const base = resolve(root);
  const full = resolve(base, storagePath);
  if (!full.startsWith(base + sep)) throw new Error('invalid storage path');
  return full;
}

export const checksum = (data: Buffer) => createHash('sha256').update(data).digest('hex');
