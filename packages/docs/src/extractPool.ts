// Reading PDFs and spreadsheets is heavy work. Done on the main thread, one big file would freeze everything
// else the worker does meanwhile: other websites, the dashboard's timers and the heartbeat that keeps its lock.
import { availableParallelism } from 'node:os';
import { Worker } from 'node:worker_threads';
import { extractText, type ExtractedText } from './extract';

/** A file that takes longer than this to read is given up on, and its thread replaced. */
export const READ_TIMEOUT_MS = 180_000;
/** Background readers. One CPU stays free for everything else. */
const THREADS = Math.max(1, Math.min(2, availableParallelism() - 1));

interface Reader { worker: Worker; busy: boolean }
const readers: Reader[] = [];
const waiting: (() => void)[] = [];

/**
 * The thread is TypeScript like the rest of the code, so it loads the same TypeScript support (tsx) itself.
 * Resolved only when a file is read: on Vercel there is no tsx and no thread file, and resolving at
 * startup there crashed the whole dashboard API. shortcut: the direct read below has no timeout or
 * thread isolation; revisit only if file reading on Vercel becomes a problem.
 */
function loaderArgs(): string[] | null {
  try {
    return ['--import', import.meta.resolve('tsx')];
  } catch {
    return null;
  }
}

function startReader(): Reader {
  const worker = new Worker(new URL('./extractThread.ts', import.meta.url), {
    execArgv: loaderArgs() ?? [],
    resourceLimits: { maxOldGenerationSizeMb: 1536 },
  });
  worker.unref();
  const reader = { worker, busy: false };
  readers.push(reader);
  return reader;
}

function drop(reader: Reader) {
  readers.splice(readers.indexOf(reader), 1);
  void reader.worker.terminate();
}

async function takeReader(): Promise<Reader> {
  for (;;) {
    const free = readers.find((r) => !r.busy) ?? (readers.length < THREADS ? startReader() : undefined);
    if (free) { free.busy = true; return free; }
    await new Promise<void>((resolve) => waiting.push(resolve));
  }
}

function giveBack(reader: Reader) {
  reader.busy = false;
  waiting.shift()?.();
}

/** Same as extractText, but the work happens in a background thread with a time limit. */
export async function extractTextInBackground(name: string, data: Buffer, timeoutMs = READ_TIMEOUT_MS): Promise<ExtractedText> {
  if (!loaderArgs()) return extractText(name, data);
  const reader = await takeReader();
  try {
    return await new Promise<ExtractedText>((resolve, reject) => {
      const timer = setTimeout(() => reject(Object.assign(new Error(`reading took longer than ${Math.round(timeoutMs / 1000)} s`), { timedOut: true })), timeoutMs);
      const finish = () => { clearTimeout(timer); reader.worker.off('message', onMessage); reader.worker.off('error', onError); };
      const onMessage = (result: ExtractedText) => { finish(); resolve(result); };
      const onError = (error: Error) => { finish(); reject(error); };
      reader.worker.on('message', onMessage);
      reader.worker.on('error', onError);
      reader.worker.postMessage({ name, data });
    });
  } catch (error) {
    drop(reader);
    if ((error as { timedOut?: boolean }).timedOut) return { text: null, method: 'failed', needsOcr: false, error: (error as Error).message };
    return { text: null, method: 'failed', needsOcr: false, error: (error as Error).message.slice(0, 300) };
  } finally {
    if (readers.includes(reader)) giveBack(reader);
    else waiting.shift()?.();
  }
}
