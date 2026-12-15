// Where downloaded files live: Google Drive when it is set up, otherwise this machine's storage folder.
// A stored location is either "drive:<file id>" or a path inside the storage folder.
import { createHash } from 'node:crypto';
import { readFile, unlink } from 'node:fs/promises';
import { driveStore, type DriveStore } from './drive';
import { storedFilePath, storeFile } from './storage';

const DRIVE = 'drive:';

export interface FileSettings {
  STORAGE_DIR: string;
  DRIVE_CREDENTIALS_FILE: string;
  DRIVE_FOLDER_ID: string;
  /** "true" saves new files to Google Drive. Anything else keeps them on this machine. */
  DRIVE_ENABLED?: string;
}

export const isOnDrive = (location: string) => location.startsWith(DRIVE);

let makeDrive = driveStore;
let open: { key: string; store: DriveStore } | undefined;

/** Test hook: puts a stand-in in place of Google Drive. Call with nothing to restore the real one. */
export function setDriveFactory(factory: typeof driveStore = driveStore) {
  makeDrive = factory;
  open = undefined;
}

type DriveGuard = <T>(work: () => Promise<T>) => Promise<T>;
const unguarded: DriveGuard = (work) => work();
let guarded: DriveGuard = unguarded;
/** Lets the app put a circuit breaker around every Drive call. */
export function setDriveGuard(next: DriveGuard = unguarded) {
  guarded = next;
}

export function fileStore(settings: FileSettings) {
  const { STORAGE_DIR: root, DRIVE_CREDENTIALS_FILE: credentialsFile, DRIVE_FOLDER_ID: folderId } = settings;
  const enabled = settings.DRIVE_ENABLED === 'true';
  const hasKeys = !!credentialsFile && !!folderId;
  // Switched on but half set up is an error: files must never land on this machine by mistake.
  if (enabled && !hasKeys) throw new Error('DRIVE_ENABLED is true: set both DRIVE_CREDENTIALS_FILE and DRIVE_FOLDER_ID');
  // Switched off, new files stay on this machine. Files already in Drive can still be read while the keys are set.
  const usesDrive = enabled;
  const drive = () => {
    if (!hasKeys) throw new Error('this file is in Google Drive, but Drive is not set up in .env');
    const key = JSON.stringify([credentialsFile, folderId]);
    if (open?.key !== key) open = { key, store: makeDrive({ credentialsFile, folderId }) };
    return open.store;
  };

  return {
    usesDrive,
    async save(name: string, data: Buffer): Promise<{ sha256: string; storagePath: string }> {
      if (!usesDrive) return storeFile(root, name, data);
      const sha256 = createHash('sha256').update(data).digest('hex');
      // The start of the checksum keeps same-named files apart for someone browsing the folder.
      const readable = `${sha256.slice(0, 12)}-${name.replace(/[\r\n/\\]/g, '_').slice(-150)}`;
      const store = drive();
      return { sha256, storagePath: DRIVE + (await guarded(() => store.put(sha256, readable, data))) };
    },
    async read(location: string): Promise<Buffer> {
      if (!isOnDrive(location)) return readFile(storedFilePath(root, location));
      const store = drive();
      return guarded(() => store.get(location.slice(DRIVE.length)));
    },
    async remove(location: string): Promise<void> {
      if (isOnDrive(location)) {
        const store = drive();
        return guarded(() => store.remove(location.slice(DRIVE.length)));
      }
      await unlink(storedFilePath(root, location)).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
      });
    },
  };
}
