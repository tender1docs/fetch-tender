// Turns what happened to relevant tenders into dashboard notifications: one per tender per round.
// Each notification has a fixed key, so a crash and re-run can never send the same one twice.
import { Extraction, Notification, Tender, TenderChange, trackedTenderIds } from '@tender/core';

const NAMES: Record<string, string> = {
  title: 'work name', department: 'department', category: 'category', noticeNumber: 'notice number',
  estimatedValueRaw: 'estimated value', publishedAt: 'publish date', bidStartAt: 'bidding start', closingAt: 'closing date',
};

function describe(fields: string[]) {
  const names = [...new Set(fields.map((f) => f.startsWith('document: ') ? `file ${f.slice(10)}` : NAMES[f] ?? f.replace(/^details: (.* \/ )?/, '')))];
  return `Changed: ${names.slice(0, 4).join(', ')}${names.length > 4 ? ` and ${names.length - 4} more` : ''}`;
}

/** Writes the notification once. Returns false when it already existed. */
export async function notifyOnce(dedupeKey: string, fields: { tenderId?: unknown; kind: string; title?: string | null; detail: string }) {
  const result = await Notification.updateOne({ dedupeKey }, { $setOnInsert: { ...fields, dedupeKey } }, { upsert: true });
  return result.upsertedCount === 1;
}

export async function announce(siteKey: string) {
  let sent = 0;
  const fresh = await Tender.find({ siteKey, announceNew: true }).select('title isMatch matches').lean();
  const isNew = new Set<string>();
  for (const tender of fresh) {
    if (tender.isMatch) {
      const words = [...new Set(tender.matches.map((m) => m.keyword))].join(', ');
      if (await notifyOnce(`new:${tender._id}`, { tenderId: tender._id, kind: 'new', title: tender.title, detail: `New tender for: ${words}` })) sent++;
      isNew.add(String(tender._id));
    }
  }
  // In one go. If this is cut short, alerts are not sent twice: each one is only ever saved once.
  if (fresh.length) await Tender.updateMany({ _id: { $in: fresh.map((t) => t._id) } }, { $unset: { announceNew: 1 } }, { timestamps: false });

  const changes = await TenderChange.find({ siteKey, announced: false }).sort({ detectedAt: 1, _id: 1 }).lean();
  const byTender = new Map<string, typeof changes>();
  for (const change of changes) byTender.set(String(change.tenderId), [...(byTender.get(String(change.tenderId)) ?? []), change]);
  // Changes are announced for shortlisted tenders, the ones the team is tracking. For other relevant
  // (matched) tenders, only document changes (a corrigendum) and leaving/returning to the list are
  // announced, so everyday edits to matched tenders do not bury the important ones.
  const tracked = new Set((await trackedTenderIds()).map(String));
  const relevant = (await Tender.find({ _id: { $in: [...byTender.keys()] } }).select('title missingSince isMatch').lean())
    .filter((t) => tracked.has(String(t._id)) || t.isMatch);
  for (const tender of relevant) {
    // A tender just announced as new needs no second notice about the same round.
    if (isNew.has(String(tender._id))) continue;
    const group = byTender.get(String(tender._id))!;
    if (!tracked.has(String(tender._id)) && !group.some((c) => c.fields.some((f) => f.field?.startsWith('document: ') || f.field === 'website list'))) continue;
    const fields = group.flatMap((c) => c.fields);
    const removed = !!tender.missingSince && fields.some((f) => f.field === 'website list' && f.to === 'not listed');
    const other = fields.map((f) => f.field!).filter((f) => f !== 'website list');
    const back = fields.some((f) => f.field === 'website list' && f.to === 'listed again');
    if (!removed && !other.length && !back) continue;
    // The round is named by its last change, so the same round is never announced twice.
    const round = String(group[group.length - 1]!._id);
    if (await notifyOnce(`round:${tender._id}:${round}`, {
      tenderId: tender._id, kind: removed ? 'removed' : 'changed', title: tender.title,
      detail: removed
        ? 'No longer on the website list before its closing date. It may be cancelled, so check the tender page.'
        : other.length ? describe(other) : 'Back on the website list',
    })) sent++;
  }
  await TenderChange.updateMany({ _id: { $in: changes.map((c) => c._id) } }, { $set: { announced: true } });

  // Closing soon: matched or tracked tenders closing within 48 hours get one warning per deadline,
  // saying plainly whether their documents are in and whether the AI has read them.
  const now = new Date();
  const soon = await Tender.find({
    siteKey,
    closingAt: { $gt: now, $lte: new Date(now.getTime() + 48 * 3600_000) },
    $or: [{ isMatch: true }, { _id: { $in: [...tracked] } }],
  }).select('title closingAt documentsFetchedAt').lean();
  const day = new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short' });
  for (const tender of soon) {
    const hours = Math.max(1, Math.round((tender.closingAt!.getTime() - now.getTime()) / 3600_000));
    const parts = [
      `Closing ${day.format(tender.closingAt!)} (about ${hours} hours left).`,
      tender.documentsFetchedAt ? 'Documents are downloaded.' : 'Documents are not downloaded yet.',
    ];
    if (!(await Extraction.exists({ tenderId: tender._id }))) parts.push('AI reading is pending.');
    if (await notifyOnce(`closing:${tender._id}:${tender.closingAt!.toISOString()}`, {
      tenderId: tender._id, kind: 'closing', title: tender.title, detail: parts.join(' '),
    })) sent++;
  }
  return sent;
}
