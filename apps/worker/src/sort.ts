// The AI decides which open tenders are related to each keyword set. One question per tender per set,
// with all of the set's keywords in it. A tender is only asked again when its headline or the set changes.
import { createHash } from 'node:crypto';
import type { SiteConfig } from '@tender/connectors';
import { aiGate, CircuitOpenError, isExcluded, Relevance, Tender, type KeywordRule } from '@tender/core';
import { BadAnswer, findRelated, type LlmProvider } from '@tender/llm';
import { warnAiDown } from './aiAlert';
import { notifyOnce } from './announce';
import { rulesFor } from './match';
import { withRun } from './runs';

export const BATCH_SIZE = 100;
const GIVE_UP_AFTER = 3;
/** How far back a closed tender that was never checked is still looked at, for example after the AI was down. */
const MISSED_WITHIN_MS = 7 * 86_400_000;

/** Changes when the headline, the department, or the set's keywords change, so the question is asked again. */
export const fingerprint = (t: { title?: string | null; department?: string | null }, rule: KeywordRule) =>
  createHash('sha256').update(JSON.stringify([t.title ?? '', t.department ?? '', rule.include])).digest('hex');

/**
 * `limit` is the most tender checks to pay for in this run. With `onlyMatched`, only tenders the words already
 * flagged are checked, which is how a pile of word-only matches is cleaned up for a small cost.
 */
export async function sortSite(site: SiteConfig, provider: LlmProvider, limit: number, options: { onlyMatched?: boolean } = {}) {
  return withRun(site.key, 'sort', async (log) => {
    const rules = await rulesFor(site.key);
    const now = new Date();
    const wanted = 'title department category noticeNumber closingAt isMatch firstSeenAt';
    const onlyMatched = options.onlyMatched ? { isMatch: true } : {};
    const open = await Tender.find({ siteKey: site.key, ...onlyMatched, $or: [{ closingAt: null }, { closingAt: { $gt: now } }] })
      .select(wanted).sort({ closingAt: 1 }).lean();
    // Closed lately, and seen while still open. They come after the open ones.
    const closed = (await Tender.find({ siteKey: site.key, ...onlyMatched, closingAt: { $lte: now, $gt: new Date(now.getTime() - MISSED_WITHIN_MS) } })
      .select(wanted).sort({ closingAt: -1 }).lean()).filter((t) => t.firstSeenAt && t.closingAt && t.firstSeenAt < t.closingAt);
    const isClosed = new Set(closed.map((t) => String(t._id)));
    const tenders = [...open, ...closed];
    const asked = new Map((await Relevance.find({ siteKey: site.key }).lean()).map((r) => [`${r.tenderId} ${r.keyword}`, r]));

    for (const rule of rules) {
      const waiting: typeof tenders = [];
      for (const tender of tenders) {
        const fields = ['title', 'department', 'category', 'noticeNumber'].map((field) => ({ field, text: String((tender as any)[field] ?? '') }));
        // An exclude word settles it without paying for a question.
        if (isExcluded(fields, rule)) continue;
        const before = asked.get(`${tender._id} ${rule.name}`);
        const print = fingerprint(tender, rule);
        if (before && before.related !== null && before.fingerprint === print) { log.add('alreadySorted'); continue; }
        // A closed tender is only asked about if it was never answered.
        if (isClosed.has(String(tender._id)) && before && before.related !== null) continue;
        if (before?.failedFingerprint === print && (before.failures ?? 0) >= GIVE_UP_AFTER) { log.add('gaveUp'); continue; }
        waiting.push(tender);
      }

      let budget = limit;
      let failuresInRow = 0;
      let done = 0;
      for (let start = 0; start < waiting.length && budget > 0; start += BATCH_SIZE) {
        if (!(await aiGate()).allowed) { log.add('skippedOverBudget'); return; }
        const batch = waiting.slice(start, start + Math.min(BATCH_SIZE, budget));
        budget -= batch.length;
        done += batch.length;
        try {
          const { related, usage } = await findRelated(provider, rule.include, batch.map((t) => ({ title: t.title ?? '', department: t.department ?? '' })));
          // Notices first: if saving the answers then fails, the question is asked again and the notice is not repeated.
          for (const [i, t] of batch.entries()) {
            if (!related.has(i) || !isClosed.has(String(t._id)) || t.isMatch) continue;
            if (await notifyOnce(`missed:${t._id}`, { tenderId: t._id, kind: 'missed', title: t.title, detail: `Related to ${rule.name}, but it closed before the AI could check it. Check the website for an extension.` })) log.add('missed');
          }
          await Relevance.bulkWrite(batch.map((t, i) => ({ updateOne: {
            filter: { tenderId: t._id, keyword: rule.name }, upsert: true,
            update: {
              $set: { siteKey: site.key, related: related.has(i), fingerprint: fingerprint(t, rule), failures: 0, llmModel: provider.model, checkedAt: new Date() },
              $unset: { failedFingerprint: 1 as const },
            },
          } })));
          failuresInRow = 0;
          log.add('sorted', batch.length);
          log.add('related', related.size);
          log.add('inputTokens', usage.inputTokens);
          log.add('outputTokens', usage.outputTokens);
          if (usage.cachedInputTokens) log.add('cachedInputTokens', usage.cachedInputTokens);
        } catch (error) {
          if (!(error instanceof BadAnswer)) await warnAiDown((error as Error).message);
          if (error instanceof CircuitOpenError) throw error;
          log.error(`keyword set "${rule.name}": ${(error as Error).message}`);
          // Only unusable answers count against a tender. An outage must not stop it being asked later.
          if (error instanceof BadAnswer) {
            log.add('inputTokens', error.usage.inputTokens);
            log.add('outputTokens', error.usage.outputTokens);
            for (const t of batch) {
              const print = fingerprint(t, rule);
              const same = asked.get(`${t._id} ${rule.name}`)?.failedFingerprint === print;
              await Relevance.updateOne(
                { tenderId: t._id, keyword: rule.name },
                { $set: { siteKey: site.key, failedFingerprint: print, ...(same ? {} : { failures: 1 }) }, ...(same ? { $inc: { failures: 1 } } : {}) },
                { upsert: true },
              );
            }
          }
          if (++failuresInRow >= GIVE_UP_AFTER) throw new Error('stopped after 3 AI failures in a row');
        }
      }
      log.add('waiting', waiting.length - done);
    }
  });
}
