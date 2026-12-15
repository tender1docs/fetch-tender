// Loaded before every test file. Tests wipe the database they use, so they may only ever open a database on
// this computer whose name says it is for tests. A wrong TEST_MONGO_URL fails at once instead of wiping real data.
import mongoose from 'mongoose';

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

/** Throws unless the address is a local database whose name contains "test". */
export function assertTestDatabase(uri: string) {
  const parts = /^mongodb(\+srv)?:\/\/(?:[^@/]*@)?([^/?]+)\/?([^?]*)/.exec(uri);
  const hosts = parts?.[2]?.split(',').map((h) => h.replace(/:\d+$/, '')) ?? [];
  const name = parts?.[3] || 'test';
  const local = !!parts && !parts[1] && hosts.length > 0 && hosts.every((h) => LOCAL_HOSTS.has(h));
  if (!local || !/test/i.test(name)) {
    throw new Error(`tests may only use a database on this computer with "test" in its name, not "${name}" on ${hosts.join(', ') || 'an unknown server'}`);
  }
}

const connection = mongoose.Connection.prototype as unknown as { openUri: (uri: string, ...rest: unknown[]) => unknown };
const openUri = connection.openUri;
connection.openUri = function (this: unknown, uri: string, ...rest: unknown[]) {
  assertTestDatabase(uri);
  return openUri.call(this, uri, ...rest);
};
