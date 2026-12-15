// Splits tender documents into passages. No AI is involved: the same documents always give the same passages, in
// the same order. Every passage is handed to the AI, so none can be left out for using unusual words.
// Each passage is the document's own text.
import type { SourceText } from './select';

export interface Passage {
  /** Counted across all files, in file order. */
  id: number;
  file: string;
  text: string;
}

const MARKER = /^\[(page \d+|sheet .+)\]$/;
// "1." "2)" "a)" "(i)" and bullets start a new item.
const LIST_ITEM = /^\s*(?:\(?\d{1,3}[.)]|\(?[a-zA-Z]\)|\(?[ivxIVX]{1,5}\)|[-•*▪●])\s+\S/;
const MAX = 700;

// A full stop after these is not the end of a sentence ("Rs. 5 crore", "Sl. No.").
const ABBREVIATIONS = new Set(['rs', 'no', 'nos', 'sl', 'dt', 'ref', 'sri', 'smt', 'dr', 'mr', 'mrs', 'ms', 'vs', 'viz', 'govt', 'dept', 'ltd', 'pvt', 'co', 'sq', 'km', 'kg', 'mt', 'approx']);
function sentences(block: string): string[] {
  const out: string[] = [];
  let start = 0;
  const end = /[.;?!]\s+(?=[A-Z0-9(])/g;
  for (let m = end.exec(block); m; m = end.exec(block)) {
    const before = block.slice(start, m.index).match(/([A-Za-z]+|\d+)$/)?.[1] ?? '';
    // Not at an abbreviation, a single letter ("a."), or a list number ("1.").
    if (m[0][0] === '.' && (ABBREVIATIONS.has(before.toLowerCase()) || /^[A-Za-z]$/.test(before) || /^\d{1,3}$/.test(before))) continue;
    out.push(block.slice(start, m.index + 1));
    start = m.index + m[0].length;
  }
  out.push(block.slice(start));
  return out.filter(Boolean);
}

/** One clause or sentence group at a time, never joining text across a blank line, a page break or a list item. */
export function splitPassages(text: string): string[] {
  const blocks: string[] = [];
  let buffer: string[] = [];
  const flush = () => {
    const joined = buffer.join(' ').replace(/\s+/g, ' ').trim();
    if (joined) blocks.push(joined);
    buffer = [];
  };
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || MARKER.test(trimmed)) { flush(); continue; }
    if (LIST_ITEM.test(line) && buffer.length) flush();
    buffer.push(trimmed);
  }
  flush();

  const pieces: string[] = [];
  for (const block of blocks) {
    if (block.length <= MAX) { pieces.push(block); continue; }
    let current = '';
    for (const sentence of sentences(block)) {
      if (current && current.length + 1 + sentence.length > MAX) { pieces.push(current); current = sentence; }
      else current = current ? `${current} ${sentence}` : sentence;
    }
    if (current) pieces.push(current);
  }
  return pieces;
}

/** Every passage of every file, numbered in order. */
export function findPassages(documents: SourceText[]): Passage[] {
  const passages: Passage[] = [];
  for (const doc of documents) {
    for (const text of splitPassages(doc.text)) passages.push({ id: passages.length + 1, file: doc.name, text });
  }
  return passages;
}
