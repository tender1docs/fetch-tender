// Downloads one tender's page and every file (ZIPs opened). Reads the database, never writes to it.
// Usage (repo root): npx tsx experiments/single-tender/fetch.ts ap:1010238
import { writeFile, mkdir } from 'node:fs/promises';
import mongoose from 'mongoose';
import { getConnector } from '@tender/connectors';
import { config, Tender } from '@tender/core';
import { extractText, unpack } from '@tender/docs';
import { loadSites } from '../../apps/worker/src/sites';

const [siteKey, externalId] = process.argv[2]!.split(':');
await mongoose.connect(config.MONGO_URL, { autoIndex: false });
const [site] = await loadSites(siteKey);
const tender: any = await Tender.findOne({ siteKey, externalId }).lean();
await mongoose.disconnect();

const session = getConnector(site!.connectorId).open(site!);
const details = await session.details(tender);
const dir = new URL('./files/', import.meta.url).pathname;
await mkdir(dir, { recursive: true });
const documents: object[] = [];
const refs = await session.documents(tender);
console.log(`${refs.length} downloads offered`);
let n = 0;
for (const ref of refs) {
  const data = await session.download(ref, 200_000_000);
  const { files, problems } = await unpack(ref.fileName, data);
  console.log(`${ref.fileName} (${data.length} bytes) -> ${files.length} files`, problems.join('; '));
  for (const file of files) {
    const read = await extractText(file.name, file.data);
    const saved = `${++n}.bin`;
    await writeFile(dir + saved, file.data);
    documents.push({ fileName: file.name, innerPath: file.innerPath, from: ref.fileName, saved, bytes: file.data.length, ...read });
    console.log(`  ${file.name} | ${file.data.length} bytes | ${read.method} | text ${read.text?.length ?? 0} | needsOcr ${read.needsOcr} ${read.error ?? ''}`);
  }
}
await writeFile(dir + 'tender.json', JSON.stringify({ title: tender.title, department: tender.department, details, offered: refs.length, documents }));
