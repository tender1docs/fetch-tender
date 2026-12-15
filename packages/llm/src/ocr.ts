// Turns a scanned PDF into text once, so it goes through the same fixed steps as every other file.
// The transcription is the AI's reading of a picture, so quotes from it are shown as "from a scan", never as checked.
import { z } from 'zod';
import type { LlmProvider, LlmUsage } from './types';

const schema = z.object({ pages: z.array(z.object({ page: z.number(), text: z.string() })) });

export const OCR_PROMPT = `Transcribe the attached scanned document exactly as printed, page by page, in reading order.
- Copy every word, number, amount and date exactly as it appears. Do not summarise, translate, correct spelling or leave anything out.
- Write each table row on one line, with the cells separated by " | ".
- Keep numbered and lettered items (1., a), (i)) at the start of their own line.
- If a part is unreadable, write [unreadable] for it. Never guess.
- "page" is the page number counted from the first page of the file. Return every page; give a blank page empty text.`;

/** The page text in the same "[page N]" layout the other files use, or null when the AI could not transcribe it. */
export async function transcribeScan(provider: LlmProvider, scan: { name: string; data: Buffer }, expected: number[] = []): Promise<{ text: string; usage: LlmUsage } | null> {
  if (!provider.capabilities.fileInput || scan.data.length > provider.capabilities.maxInlineFileBytes) return null;
  const { $schema, ...jsonSchema } = z.toJSONSchema(schema) as Record<string, unknown>;
  const response = await provider.generateJson({
    system: OCR_PROMPT, jsonSchema, temperature: 0, seed: 7,
    parts: [{ type: 'file', mimeType: 'application/pdf', data: scan.data, name: scan.name }],
  });
  const usage = response.usage;
  let parsed: unknown;
  try { parsed = JSON.parse(response.json); } catch { return null; } // an answer cut off halfway is not used
  const checked = schema.safeParse(parsed);
  if (!checked.success) return null;
  // Every page of the file must be answered for, blank ones with empty text.
  const answered = new Set(checked.data.pages.map((p) => p.page));
  if (expected.some((n) => !answered.has(n))) return null;
  const pages = checked.data.pages.filter((p) => p.text.trim());
  const letters = pages.reduce((n, p) => n + (p.text.match(/\p{L}/gu) ?? []).length, 0);
  if (!pages.length || letters < 200) return null;
  return { text: pages.map((p) => `[page ${p.page}]\n${p.text.trim()}`).join('\n\n'), usage };
}
