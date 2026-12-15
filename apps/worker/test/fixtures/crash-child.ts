// A real worker process for the crash test: runs one fetch job, slowly, until it is killed or finishes.
import { connectDb, disconnectDb } from '@tender/core';
import { runNextJob, type Steps } from '../../src/jobs';

await connectDb(process.env.CRASH_TEST_DB!);
const noop = async () => {};
const { discover } = await import('../../src/discover');
const steps = { discover, sort: noop, match: noop, enrich: noop, track: noop, extract: noop, announce: noop, cleanup: noop } as unknown as Steps;
await runNextJob(steps);
await disconnectDb();
process.exit(0);
