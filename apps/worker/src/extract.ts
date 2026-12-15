// Sends matched tenders to the AI. A tender is only sent again when something changed.
import { createHash } from 'node:crypto';
import type { SiteConfig } from '@tender/connectors';
import { aiGate, CircuitOpenError, config, Extraction, PassageLabel, Tender, TenderDocument } from '@tender/core';
import { fileStore, MAX_TEXT } from '@tender/docs';
import { addUsage, BadAnswer, citedNames, locateQuotes, usageSince, type LlmUsage, classifyPassages, extractTender, findPassages, PROMPT_VERSION, transcribeScan, verifyQuotes, type Decision, type LabelCache, type LlmProvider } from '@tender/llm';
import { warnAiDown } from './aiAlert';
import { reviewProviderFromConfig } from './llm';
import { withRun } from './runs';

/** Each failed reading is already two paid attempts. */
const MAX_FAILED_READS = 2;

/** A reading that ran past the deadline. Counted like a failed reading, so a monster document eventually gives up instead of blocking every run. */
export class TenderTooSlowError extends Error {}

export function websiteText(tender: any): string {
  const lines = [`Title: ${tender.title}`, `Department: ${tender.department}`];
  for (const f of tender.details?.fields ?? []) lines.push(`${f.label}: ${f.value}`);
  for (const t of tender.details?.tables ?? []) lines.push(`${t.section}\n${[t.headers, ...t.rows].map((r: string[]) => r.join(' | ')).join('\n')}`);
  for (const n of tender.details?.notes ?? []) lines.push(`${n.section}: ${n.text}`);
  return lines.join('\n');
}

/**
 * Reads one tender with the AI and returns the reading without saving it, so tests can run exactly what the worker runs.
 * Conditions and contract terms come from the whole text of every file, passage by passage, never from a cut-down copy.
 */
/** Saved decisions, kept in the database. */
export const labelCache: LabelCache = {
  async get(keys) {
    const rows = await PassageLabel.find({ key: { $in: keys } }).lean();
    return new Map(rows.map((r) => [r.key, { kind: r.kind, type: r.type ?? 'other', topic: r.topic ?? 'other', unsure: !!r.unsure } as Decision]));
  },
  async set(entries) {
    await PassageLabel.bulkWrite([...entries].map(([key, d]) => ({
      updateOne: { filter: { key }, update: { $setOnInsert: { key, ...d } }, upsert: true },
    })), { timestamps: false });
  },
};

/** A bare tiny number ("0", "1", "999") is a truncated figure, not a value. With a unit word ("1.5 crore") the figure is kept as written. */
const tinyBareAmount = (value: string) => /^[₹\d,\.\s]+$/.test(value) && Number(value.replace(/[^\d.]/g, '')) < 100;

/** A spreadsheet row flattened into cells ("item3,1.00,Nos,,,...") is fragments, not a condition. */
export const sheetFragment = (text: string) => {
  const commas = (text.match(/,/g) ?? []).length;
  const letters = (text.match(/\p{L}/gu) ?? []).length;
  return text.includes(',,') || text.trim().endsWith(',') || text.trim().length < 50 || (commas >= 6 && letters < commas * 10);
};

/** An item sourced from an Excel file only survives when it reads as a genuine requirement, not a price-schedule header or shredded row. */
export const keepSheetItem = (text: string) =>
  !sheetFragment(text)
  && /\b(turnover|experience|licence|license|registration|registered|emd|security deposit|gst|pan|solvency|blacklist|minimum|eligible|eligibility|qualification|certificat\w*|declaration|not less|at least)\b/i.test(text)
  && /\d/.test(text);

/** What nobody read, said plainly, so a person knows to open it: whole files, pages without text, cut-off ends. */
function unreadParts(named: { doc: any; name: string }[], texts: { name: string; text: string }[], scans: { name: string }[]) {
  const out: string[] = [];
  for (const { doc, name } of named) {
    const text = texts.find((t) => t.name === name)?.text;
    if (text === undefined) {
      if (!scans.some((s) => s.name === name)) out.push(`${name} (could not be read)`);
      continue;
    }
    if (doc.textMethod === 'pdf') {
      // Splitting on the page markers gives: before, number, content, number, content…
      const parts = text.split(/^\[page (\d+)\]$/m);
      const empty = parts.flatMap((part, i) => (i % 2 === 1 && (parts[i + 1]?.match(/\p{L}|\p{N}/gu) ?? []).length < 20 ? [part] : []));
      if (empty.length) out.push(`${name} (no readable text on page ${empty.slice(0, 15).join(', ')}${empty.length > 15 ? ' and more' : ''})`);
    }
    if (text.length >= MAX_TEXT - 10) out.push(`${name} (very long: the end was cut off)`);
  }
  return out;
}

export async function readTender(
  provider: LlmProvider, tender: any, documents: any[], cache?: LabelCache, review?: LlmProvider,
  keepScan?: (id: unknown, text: string) => Promise<unknown>,
) {
  const website = websiteText(tender);
  // Files in different archives can share a name, so repeats get a number.
  const named = citedNames(documents);
  const texts = named.filter(({ doc }) => doc.text && !doc.needsOcr).map(({ doc, name }) => ({ name, text: doc.text! }));
  // A scan is turned into text once and saved, so it is read like every other file from then on.
  const transcribed: { id: unknown; name: string; text: string }[] = [];
  const scans: { name: string; data: Buffer }[] = [];
  const ocrUsage: LlmUsage = { inputTokens: 0, outputTokens: 0 };
  // Scans are transcribed a few at a time: each is one slow AI call, and waiting for them in turn was a large part of the slowest readings.
  const scanDocs = named.filter(({ doc }) => doc.needsOcr && doc.storagePath && /\.pdf$/i.test(doc.fileName ?? ''));
  const scanResults: { doc: any; name: string; scan: { name: string; data: Buffer } | null; done: Awaited<ReturnType<typeof transcribeScan>> }[] = new Array(scanDocs.length);
  let nextScan = 0;
  const scanWorker = async () => {
    while (nextScan < scanDocs.length) {
      const i = nextScan++;
      const { doc, name } = scanDocs[i]!;
      // The same file (same checksum) in another tender was already turned into text once: identical bytes, identical text, no new paid reading.
      let done: Awaited<ReturnType<typeof transcribeScan>> = null;
      if (doc.sha256) {
        const twin = await TenderDocument.findOne({ _id: { $ne: doc._id }, sha256: doc.sha256, textMethod: 'ocr-ai', needsOcr: false, text: { $ne: null } }).select('text').lean();
        if (twin?.text) done = { text: twin.text, usage: { inputTokens: 0, outputTokens: 0 } };
      }
      // A stored copy that cannot be read must not lose the whole reading; the document is reported as unread instead.
      let scan: { name: string; data: Buffer } | null = null;
      if (!done) { try { scan = { name, data: await fileStore(config).read(doc.storagePath!) }; } catch { scan = null; } }
      // Pages the file is known to have; a transcription that skips any of them is not used.
      const pages = [...String(doc.text ?? '').matchAll(/^\[page (\d+)\]$/gm)].map((m) => Number(m[1]));
      if (!done && scan) { try { done = await transcribeScan(provider, scan, pages); } catch { done = null; } }
      if (done) {
        addUsage(ocrUsage, done.usage);
        // Saved at once: it was paid for, and a later failure must not lose it.
        await keepScan?.(doc._id, done.text);
      }
      scanResults[i] = { doc, name, scan, done };
    }
  };
  await Promise.all(Array.from({ length: Math.min(3, scanDocs.length || 1) }, scanWorker));
  for (const { doc, name, scan, done } of scanResults) {
    if (!done) { if (scan) scans.push(scan); continue; } // could not be transcribed: the AI looks at the file itself, as before
    transcribed.push({ id: doc._id, name, text: done.text });
    texts.push({ name, text: done.text });
  }
  // Files read from a scan (now, or earlier) are never shown as checked word for word.
  const fromPictures = [...new Set([...transcribed.map((t) => t.name), ...named.filter(({ doc }) => doc.textMethod === 'ocr-ai').map(({ name }) => name)])];

  // Spreadsheet (Excel) texts are mostly price schedules shredded into comma-joined cell rows. They are labelled only with budget the real documents did not use, and a sheet-sourced item is kept only when it reads as a genuine condition (see keepSheetItem).
  const sheetNames = new Set(named.filter(({ doc }) => doc.textMethod === 'sheet' && /\.(xls|xlsx|csv)$/i.test(doc.fileName ?? '')).map(({ name }) => name));
  // Passage labelling gets the same text budget as the main reading. On a multi-megabyte tender the uncapped text meant hundreds of batches and quota blow-outs.
  const withinBudget: { name: string; text: string }[] = [];
  let budgetLeft = config.LLM_TEXT_BUDGET;
  for (const t of [...texts.filter((t) => !sheetNames.has(t.name)), ...texts.filter((t) => sheetNames.has(t.name))]) {
    if (budgetLeft <= 0) break;
    withinBudget.push({ name: t.name, text: t.text.slice(0, budgetLeft) });
    budgetLeft -= t.text.length;
  }
  // The main reading and passage labelling use the same texts and do not depend on each other, so they run together instead of one after the other.
  const [output, labelled] = await Promise.all([
    extractTender(provider, { website, documents: texts, scans }, config.LLM_TEXT_BUDGET),
    classifyPassages(provider, findPassages(withinBudget), { cache, review, votes: config.AI_LABEL_VOTES }),
  ]);
  // The scan's items are the documents' own passages. The main reading adds only what it found in scanned files.
  const fromScans = <T extends { file: string }>(items: T[]) => items.filter((item) => output.coverage.scans.includes(item.file));
  const merged = {
    ...output.result,
    // "Estimated value: 0" (or a truncated "1") means the website did not say, so it is not shown as a value.
    estimatedValue: output.result.estimatedValue && tinyBareAmount(output.result.estimatedValue.value) ? null : output.result.estimatedValue,
    // Rows of the website's own document table ("As per tender document | 1 | COMMON") are not documents to submit.
    requiredDocuments: output.result.requiredDocuments.filter((d) => !/^as per tender document\b/i.test(d.item) && (d.item.match(/\p{L}/gu) ?? []).length >= 2),
    eligibility: [...labelled.eligibility, ...fromScans(output.result.eligibility)]
      .filter((i) => !sheetNames.has(i.file) || keepSheetItem(i.requirement)),
    contractTerms: [...labelled.contractTerms, ...fromScans(output.result.contractTerms)]
      .filter((i) => !sheetNames.has(i.file) || keepSheetItem(i.term)),
  };
  const checks = verifyQuotes(merged as any, [{ name: 'website', text: website }, ...texts], [...output.coverage.scans, ...fromPictures]);
  const usage = [output.usage, labelled.usage, ocrUsage].reduce((sum, part) => addUsage(sum, part), { inputTokens: 0, outputTokens: 0 } as LlmUsage);
  // What each part of the reading cost, so savings can be aimed at the part that costs most.
  const usageParts = { facts: output.usage, labels: usageSince(labelled.usage, labelled.reviewUsage), review: labelled.reviewUsage, scans: ocrUsage };
  return { website, transcribed, usageParts, result: { ...merged, checks, coverage: { ...output.coverage, omitted: [...new Set([...output.coverage.omitted, ...unreadParts(named, texts, scans)])] }, passages: { ...labelled.stats, scansRead: transcribed.length } }, usage };
}

export async function extractForTender(provider: LlmProvider, tender: any) {
  const documents = await TenderDocument.find({ tenderId: tender._id, removedAt: null }).sort({ externalDocId: 1, innerPath: 1 }).lean();
  const website = websiteText(tender);
  // Only the tender itself counts: changing the AI model or our instructions must not re-read everything.
  const inputHash = createHash('sha256').update(JSON.stringify([PROMPT_VERSION, website, documents.map((d) => d.sha256)])).digest('hex');
  if (await Extraction.exists({ tenderId: tender._id, inputHash })) return null;
  const failed = tender.aiFailure?.inputHash === inputHash ? tender.aiFailure.count : 0;
  if (failed >= MAX_FAILED_READS) return 'gave-up' as const;

  let read;
  // The deadline only stops waiting: calls already sent may still finish, and scan texts they save are kept.
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new TenderTooSlowError(`AI reading stopped after ${Math.round(config.AI_TENDER_DEADLINE_MS / 60_000)} minutes; this tender is too big to read in one go`)),
      config.AI_TENDER_DEADLINE_MS,
    );
    timer.unref?.();
  });
  try {
    read = await Promise.race([
      readTender(provider, tender, documents, labelCache, reviewProviderFromConfig(), (_id, text) =>
        TenderDocument.updateOne({ _id }, { $set: { text, textMethod: 'ocr-ai', needsOcr: false } }, { timestamps: false })),
      deadline,
    ]);
  } catch (error) {
    if (error instanceof BadAnswer || error instanceof TenderTooSlowError) {
      await Tender.updateOne({ _id: tender._id }, { $set: { aiFailure: { inputHash, count: failed + 1 } } }, { timestamps: false });
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
  // A big jump in what was found since the last reading is flagged for a person, not quietly accepted.
  const previous: any = await Extraction.findOne({ tenderId: tender._id }).sort({ createdAt: -1 }).lean();
  const count = (r: any) => (r?.eligibility?.length ?? 0) + (r?.contractTerms?.length ?? 0);
  const before = count(previous?.result), after = count(read.result);
  const swing = previous && before >= 5 && Math.abs(after - before) / before > 0.4 ? { before, after } : undefined;
  // Quote locations are worked out once, here, while the texts are already in memory; the dashboard used to re-search megabytes of document text on every open.
  const transcribedText = new Map(read.transcribed.map((t: any) => [String(t.id), t.text]));
  const texts = new Map(citedNames(documents).map(({ doc, name }: any) => [name, transcribedText.get(String(doc._id)) ?? doc.text ?? '']));
  const locations = locateQuotes(read.result as any, texts);
  return Extraction.create({
    tenderId: tender._id, provider: provider.name, llmModel: provider.model, promptVersion: PROMPT_VERSION, inputHash,
    websiteText: read.website, result: swing ? { ...read.result, swing } : read.result, usage: { ...read.usage, parts: read.usageParts }, locations,
  });
}

export async function extractSite(site: SiteConfig, provider: LlmProvider, limit = 0) {
  return withRun(site.key, 'extract', async (log) => {
    // Only tenders whose documents have all arrived, so the AI never sees half a tender.
    const query = Tender.find({
      siteKey: site.key, isMatch: true, documentsFetchedAt: { $ne: null },
      $or: [{ closingAt: null }, { closingAt: { $gt: new Date() } }],
    }).sort({ closingAt: 1 }).lean();
    const tenders = await query;
    let failures = 0;
    let sent = 0;
    let stopError: unknown;
    let next = 0;
    // A few readings at a time: each one is minutes of waiting on the AI, and doing them one by one left whole runs crawling.
    const worker = async () => {
      for (;;) {
        if (stopError || failures >= 3) return;
        if (limit && sent >= limit) return;
        const tender = tenders[next++];
        if (!tender) return;
        if (!(await aiGate()).allowed) { log.add('skippedOverBudget'); stopError = 'budget'; return; }
        try {
          const saved = await extractForTender(provider, tender);
          if (saved === 'gave-up') { log.add('gaveUp'); continue; }
          failures = 0;
          if (!saved) { log.add('upToDate'); continue; }
          sent++;
          log.add('extracted');
          log.add('inputTokens', (saved.usage as any).inputTokens);
          log.add('outputTokens', (saved.usage as any).outputTokens);
          if ((saved.usage as any).cachedInputTokens) log.add('cachedInputTokens', (saved.usage as any).cachedInputTokens);
        } catch (error) {
          // A file store problem is not the AI's fault.
          if (!(error instanceof BadAnswer) && !/drive|storage/i.test((error as Error).message)) await warnAiDown((error as Error).message);
          if (error instanceof CircuitOpenError) { stopError = error; return; }
          log.error(`tender ${tender.externalId}: ${(error as Error).message}`);
          if (error instanceof BadAnswer) {
            sent++; // paid for, so it counts against this run's limit
            log.add('inputTokens', error.usage.inputTokens);
            log.add('outputTokens', error.usage.outputTokens);
            if (error.usage.cachedInputTokens) log.add('cachedInputTokens', error.usage.cachedInputTokens);
          }
          if (++failures >= 3) { stopError = new Error('stopped after 3 AI failures in a row'); return; }
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(5, tenders.length || 1) }, worker));
    if (stopError && stopError !== 'budget') throw stopError;
  });
}
