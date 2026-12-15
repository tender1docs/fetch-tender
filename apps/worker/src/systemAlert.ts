// Tells the team when a step of the system keeps failing, so it does not sit unnoticed on the Activity page.
import { notifyOnce } from './announce';

/** At most one alert a day (India time) for each thing that failed. Never throws: the real error matters more. */
export async function warnSystem(what: string, title: string, detail: string, now = new Date()) {
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(now);
  await notifyOnce(`system:${what}:${day}`, { kind: 'system', title, detail: detail.slice(0, 300) })
    .catch((error: Error) => console.error('could not save an alert:', error.message));
}
