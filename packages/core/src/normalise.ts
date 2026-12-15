// Converts the differing date and money formats of each portal into one shape.
// Anything that cannot be read with certainty becomes null; nothing is guessed.

const IST_OFFSET_MINUTES = 330;

/** "27/11/2026 06:00 PM" (Indian time) -> Date. */
export function parseIndianDate(input: string | null | undefined): Date | null {
  const m = /(\d{1,2})[/-](\d{1,2})[/-](\d{4})(?:\s+(\d{1,2}):(\d{2})(?::\d{2})?\s*([AP]M)?)?/i.exec(input ?? '');
  if (!m) return null;
  const [, dd, mm, yyyy, hh = '0', min = '0', ampm] = m;
  let hour = Number(hh);
  if (ampm) {
    if (hour < 1 || hour > 12) return null;
    hour = (hour % 12) + (ampm.toUpperCase() === 'PM' ? 12 : 0);
  }
  const day = Number(dd), month = Number(mm), year = Number(yyyy), minute = Number(min);
  if (hour > 23 || minute > 59) return null;
  const asUtc = new Date(Date.UTC(year, month - 1, day, hour, minute));
  if (asUtc.getUTCDate() !== day || asUtc.getUTCMonth() !== month - 1) return null;
  return new Date(asUtc.getTime() - IST_OFFSET_MINUTES * 60_000);
}

/** "₹ 2,95,07,88,956", "118170000000.00", "Rs.59015779.00", "29500 (INR)" -> number. */
export function parseMoney(input: string | null | undefined): number | null {
  const cleaned = (input ?? '')
    .replace(/₹|\bINR\b|\bRs\b\.?|\(\s*\)|\/-/gi, ' ')
    .replace(/\(\s*\)/g, ' ')
    .replace(/[,\s]/g, '');
  return /^\d+(\.\d+)?$/.test(cleaned) ? Number(cleaned) : null;
}

export function cleanText(input: string | null | undefined): string {
  return (input ?? '').replace(/\s+/g, ' ').trim();
}
