// Works out the status shown in the list: open, postponed, corrigendum, closed or removed.
export type TenderState = 'open' | 'postponed' | 'corrigendum' | 'closed' | 'removed';

interface Change { field: string; from: unknown; to: unknown }
const CORRIGENDUM_NAME = /corrigendum|addendum|amendment|extension|revised/i;
const time = (value: unknown) => (value ? new Date(value as string).getTime() : NaN);

/** The closing date moved later at some point. */
export const wasPostponed = (changes: Change[]) =>
  changes.some((c) => c.field === 'closingAt' && time(c.to) > time(c.from));

/** A file was added or replaced after the first full copy, or a file is named like a corrigendum. */
export const hasCorrigendum = (changes: Change[], fileNames: string[] = []) =>
  changes.some((c) => c.field.startsWith('document: ') && c.to !== null) || fileNames.some((n) => CORRIGENDUM_NAME.test(n));

export function tenderState(
  tender: { closingAt?: Date | null; missingSince?: Date | null }, changes: Change[], fileNames: string[] = [], now = new Date(),
): TenderState {
  if (tender.closingAt && tender.closingAt < now) return 'closed';
  if (tender.missingSince) return 'removed';
  if (wasPostponed(changes)) return 'postponed';
  if (hasCorrigendum(changes, fileNames)) return 'corrigendum';
  return 'open';
}
