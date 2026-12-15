// Works out what moved between two fetches of the same tender.
import type { DetailPage } from '@tender/connectors';

export interface FieldChange { field: string; from: string | null; to: string | null }

/** The page as "label -> value". Row order and serial numbers are not treated as changes. */
function flatten(page: DetailPage): Map<string, string> {
  const parts = new Map<string, string[]>();
  const add = (key: string, value: string) => parts.set(key, [...(parts.get(key) ?? []), value]);
  for (const f of page.fields ?? []) add(`${f.section} / ${f.label}`, f.value);
  for (const n of page.notes ?? []) add(`${n.section} (text)`, n.text);
  for (const t of page.tables ?? []) {
    const serial = t.headers.findIndex((h) => /^s\.?\s*no\.?$/i.test(h));
    for (const row of t.rows) add(`${t.section} (table)`, row.filter((cell, i) => i !== serial && cell).join(' | '));
  }
  return new Map([...parts].map(([key, values]) => [key, [...new Set(values)].sort().join('\n')]));
}

export function compareDetails(before: DetailPage, after: DetailPage): FieldChange[] {
  const old = flatten(before);
  const now = flatten(after);
  return [...new Set([...old.keys(), ...now.keys()])]
    .filter((key) => (old.get(key) ?? '') !== (now.get(key) ?? ''))
    .map((key) => ({ field: `details: ${key}`, from: old.get(key) || null, to: now.get(key) || null }));
}

export interface FileVersion { externalDocId: string; innerPath: string; fileName: string; sha256: string }

const slot = (f: FileVersion) => JSON.stringify([f.externalDocId, f.innerPath]);

/**
 * Compares files by their content, because a site may re-upload the same file under a new number.
 * `complete` is false when part of an archive could not be opened; nothing is then called removed.
 */
export function compareFiles(before: FileVersion[], after: FileVersion[], complete: boolean) {
  const oldContent = new Set(before.map((f) => f.sha256));
  const newContent = new Set(after.map((f) => f.sha256));
  const present = new Set(after.map(slot));
  const gone = complete ? before.filter((f) => !present.has(slot(f))) : [];
  const unexplained = new Set(gone.filter((f) => !newContent.has(f.sha256)));
  const oldBySlot = new Map(before.map((f) => [slot(f), f]));
  const changes: FieldChange[] = [];
  for (const file of after) {
    if (oldContent.has(file.sha256)) continue;
    const previous = oldBySlot.get(slot(file)) ?? [...unexplained].find((f) => f.fileName === file.fileName);
    if (previous) unexplained.delete(previous);
    changes.push({ field: `document: ${file.fileName}`, from: previous?.sha256 ?? null, to: file.sha256 });
  }
  for (const file of unexplained) changes.push({ field: `document: ${file.fileName}`, from: file.sha256, to: null });
  return { changes, gone };
}
