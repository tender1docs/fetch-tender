const zone = 'Asia/Kolkata';
const dateTime = new Intl.DateTimeFormat('en-IN', { timeZone: zone, day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' });
const dayKey = new Intl.DateTimeFormat('en-CA', { timeZone: zone });
const number = new Intl.NumberFormat('en-IN', { maximumFractionDigits: 2 });

export const when = (value?: string | null) => (value ? dateTime.format(new Date(value)) : 'Not stated');

/** Short "how long ago" for the last-fetched badge. Clamped to the past — a fetch is never in the future. */
export function ago(value?: string | null, now = new Date()): string {
  if (!value) return '';
  const s = Math.max(0, Math.round((now.getTime() - new Date(value).getTime()) / 1000));
  if (s < 45) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} hr ago`;
  const d = Math.round(h / 24);
  return `${d} day${d === 1 ? '' : 's'} ago`;
}

/** Rupees the way tenders are discussed here: lakh and crore. Portals show 0 when no value is given. */
export function rupees(value?: number | null): string {
  if (!value) return 'Not disclosed';
  if (value >= 1e7) return `₹${number.format(value / 1e7)} crore`;
  if (value >= 1e5) return `₹${number.format(value / 1e5)} lakh`;
  return `₹${number.format(value)}`;
}

export type Urgency = 'today' | 'soon' | 'week' | 'later' | 'closed' | 'unknown';

/** Days are counted on the Indian calendar, which is what tender deadlines use. */
export function timeLeft(closingAt?: string | null, now = new Date()): { urgency: Urgency; count: string; unit: string } {
  if (!closingAt) return { urgency: 'unknown', count: '?', unit: 'no date' };
  const end = new Date(closingAt);
  if (end < now) return { urgency: 'closed', count: '–', unit: 'closed' };
  const days = Math.round((Date.parse(dayKey.format(end)) - Date.parse(dayKey.format(now))) / 86_400_000);
  if (days === 0) {
    const hours = Math.floor((end.getTime() - now.getTime()) / 3600_000);
    return { urgency: 'today', count: hours < 1 ? '<1' : String(hours), unit: hours === 1 || hours < 1 ? 'hour left' : 'hours left' };
  }
  return { urgency: days <= 2 ? 'soon' : days <= 7 ? 'week' : 'later', count: String(days), unit: days === 1 ? 'day left' : 'days left' };
}

export type DeadlineTone = 'urgent' | 'soon' | 'closed' | 'none';

/** Colour band for a closing date when scanning the list: urgent (fewer than 5 days left), soon (5+), closed, or no date. */
export function deadlineTone(closingAt?: string | null, now = new Date()): DeadlineTone {
  if (!closingAt) return 'none';
  const end = new Date(closingAt);
  if (end < now) return 'closed';
  const days = Math.round((Date.parse(dayKey.format(end)) - Date.parse(dayKey.format(now))) / 86_400_000);
  return days < 5 ? 'urgent' : 'soon';
}

export const STATUS_LABELS: Record<string, string> = { new: 'Not reviewed', interested: 'Interested', rejected: 'Rejected', applied: 'Bid submitted' };

export const STAGES: Record<string, string> = { discover: 'Fetch tender list', sort: 'AI sorting', match: 'Match keywords', details: 'Fetch tender pages', documents: 'Download documents', track: 'Check tracked tenders', extract: 'AI reading', cleanup: 'Clear old files', backup: 'Database backup' };
