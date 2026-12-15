// Tells the team when the AI does not answer, so nothing waits on it silently.
import { Relevance, Tender } from '@tender/core';
import { notifyOnce } from './announce';

const CLOSING_SOON_MS = 3 * 86_400_000;

/** At most one alert a day (India time). It says how many tenders may close before the AI gets to them. */
export async function warnAiDown(reason: string, now = new Date()) {
  const checked = await Relevance.find({ related: { $ne: null } }).distinct('tenderId');
  const soon = await Tender.countDocuments({ _id: { $nin: checked }, closingAt: { $gt: now, $lte: new Date(now.getTime() + CLOSING_SOON_MS) } });
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(now);
  await notifyOnce(`ai-down:${day}`, {
    kind: 'ai', title: 'The AI is not answering',
    detail: `${soon} open ${soon === 1 ? 'tender closes' : 'tenders close'} within 3 days and ${soon === 1 ? 'has' : 'have'} not been checked by AI. Please look at the tender list yourself. Problem: ${reason.slice(0, 120)}`,
  });
}
