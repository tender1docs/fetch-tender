// Runs in a background thread: reads the text out of one file at a time, so the main thread stays free.
import { parentPort } from 'node:worker_threads';
import { extractText } from './extract';

parentPort!.on('message', async ({ name, data }: { name: string; data: Uint8Array }) => {
  parentPort!.postMessage(await extractText(name, Buffer.from(data.buffer, data.byteOffset, data.byteLength)));
});
