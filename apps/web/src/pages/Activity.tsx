import { useQuery } from '@tanstack/react-query';
import { api } from '../api';
import { useState } from 'react';
import { STAGES, when } from '../format';
import { SystemHealth } from '../system';
import { Loading, PageHeader, Problem } from '../ui';

const RESULTS: Record<string, [string, string]> = { ok: ['Done', 'ok'], partial: ['Done with problems', 'warning'], failed: ['Failed', 'problem'], stopped: ['Stopped, continues next time', 'warning'], running: ['Running', 'warning'] };
/** What each number a step reports means. Errors are shown separately. */
const COUNTS: Record<string, string> = {
  current: 'on the current list', upcoming: 'upcoming', new: 'new', changed: 'changed', unchanged: 'unchanged',
  removed: 'removed from the list', returned: 'listed again', checked: 'checked', matched: 'matching', newlyMatched: 'newly matching',
  sorted: 'sorted by AI', related: 'relevant', alreadySorted: 'already sorted', waiting: 'waiting for next time',
  details: 'pages fetched', downloads: 'downloads', files: 'files saved', needOcr: 'scanned files', unreadable: 'unreadable files',
  changes: 'changes found', changedTenders: 'tenders changed', extracted: 'read by AI', upToDate: 'already up to date',
  cleared: 'file copies cleared', records: 'records saved', kilobytes: 'KB', gaveUp: 'skipped after repeated failures', inputTokens: 'input tokens', outputTokens: 'output tokens',
  captchaPictures: 'codes read from pictures', captchaRetries: 'codes that needed another picture',
  skippedOverBudget: 'AI step skipped: no budget left', missed: 'closed before the AI checked',
  departments: 'departments in all', departmentsDone: 'departments read', keywords: 'keywords in all', keywordsDone: 'keywords searched',
  requests: 'website requests', retries: 'requests tried again', keptOnThisComputer: 'kept on this computer (Drive failed)',
  cachedInputTokens: 'input tokens served from the AI cache',
  departmentsResumed: 'departments already saved earlier', departmentsReread: 'big departments read more than once', departmentsIncomplete: 'departments not fully read', resumedFromSavePoint: 'continued from where the last fetch stopped',
  onlyChanged: 'only new or changed tenders checked',
};
const summary = (counts: Record<string, number>) => Object.entries(counts)
  .filter(([key, n]) => n && key !== 'errors').map(([key, n]) => `${n.toLocaleString('en-IN')} ${COUNTS[key] ?? key}`);
/** Shares of the input by part of the reading. Readings saved before this was recorded have no split. */
function inputSplit(u: any) {
  const parts: [string, number][] = [['facts', u.factsInput], ['labelling', u.labelsInput], ['second opinions', u.reviewInput], ['scans', u.scansInput]];
  const known = parts.reduce((sum, [, n]) => sum + (n ?? 0), 0);
  const shown = parts.filter(([, n]) => n).map(([name, n]) => `${name} ${Math.round((n / known) * 100)}%`);
  const cached = u.cachedInputTokens ? `; ${Math.round((u.cachedInputTokens / u.inputTokens) * 100)}% from cache` : '';
  return known ? shown.join(', ') + cached : <span className="quiet">not recorded</span>;
}
const month = (value: string) => new Date(`${value}-01T00:00:00Z`).toLocaleDateString('en-IN', { month: 'long', year: 'numeric', timeZone: 'UTC' });

export function Activity() {
  const runs = useQuery({ queryKey: ['runs'], queryFn: () => api('/admin/runs'), refetchInterval: 10_000 });
  const usage = useQuery({ queryKey: ['usage'], queryFn: () => api<any[]>('/admin/usage') });
  const meta = useQuery({ queryKey: ['meta'], queryFn: () => api('/meta') });
  const siteName = (key: string) => meta.data?.sites.find((x: any) => x.key === key)?.name ?? (key === 'all' ? 'Whole system' : key);
  const waiting = runs.data?.jobs.filter((j: any) => j.status === 'queued') ?? [];
  const [problemsOnly, setProblemsOnly] = useState(false);
  const all: any[] = runs.data?.runs ?? [];
  const troubled = all.filter((r) => r.status === 'failed' || r.status === 'partial');
  const shown = problemsOnly ? troubled : all;
  return (
    <>
      <PageHeader title="Activity" about="What the system has been doing, and anything that went wrong. This page refreshes by itself." />
      <Problem error={runs.error ?? usage.error} />
      <SystemHealth siteName={siteName} />
      <section className="card flush">
        <div className="card-head"><h2>AI usage</h2></div>
        {usage.data?.length === 0 && <p className="card-body quiet">The AI has not read any tenders yet.</p>}
        {!!usage.data?.length && (
          <div className="scroll"><table className="log">
            <thead><tr><th>Month</th><th>Model</th><th className="num">Tenders read</th><th className="num">Input tokens</th><th className="num">Output tokens</th><th>Where the input went</th></tr></thead>
            <tbody>{usage.data.map((u) => (
              <tr key={JSON.stringify(u._id)}><td>{month(u._id.month)}</td><td>{u._id.model} ({u._id.provider})</td><td className="num" data-label="Tenders read">{u.tenders}</td><td className="num" data-label="Input tokens">{u.inputTokens.toLocaleString('en-IN')}</td><td className="num" data-label="Output tokens">{u.outputTokens.toLocaleString('en-IN')}</td><td data-label="Where the input went">{inputSplit(u)}</td></tr>
            ))}</tbody>
          </table></div>
        )}
      </section>
      <section className="card flush">
        <div className="card-head">
          <h2>Recent work</h2>
          <div className="tabs segmented" role="group" aria-label="Show">
            <button aria-pressed={!problemsOnly} onClick={() => setProblemsOnly(false)}>Everything</button>
            <button aria-pressed={problemsOnly} onClick={() => setProblemsOnly(true)}>Problems ({troubled.length})</button>
          </div>
        </div>
        {waiting.length > 0 && <p className="card-body">{waiting.length} waiting to start. If this does not change, make sure the worker is running.</p>}
        {runs.isPending && <Loading kind="table" />}
        {runs.data?.runs.length === 0 && <p className="card-body quiet">Nothing has run yet.</p>}
        {problemsOnly && !troubled.length && <p className="card-body quiet">No problems in the latest {all.length} steps.</p>}
        {!!shown.length && (
          <div className="scroll"><table className="log">
            <thead><tr><th>Started</th><th>Website</th><th>Step</th><th>Result</th><th>Details</th></tr></thead>
            <tbody>{shown.map((r: any) => (
              <tr key={r._id}>
                <td className="nowrap">{when(r.startedAt)}</td><td>{siteName(r.siteKey)}</td><td>{STAGES[r.stage] ?? r.stage}</td>
                <td><span className={`health ${RESULTS[r.status]?.[1]}`}>{RESULTS[r.status]?.[0] ?? r.status}</span></td>
                <td className="wide">
                  <ul className="chips">{summary(r.counts ?? {}).map((text) => <li key={text}>{text}</li>)}</ul>
                  {r.errorMessages?.length > 0 && (
                    <details className="errors"><summary>Show {r.errorMessages.length === 1 ? 'the problem' : `${r.errorMessages.length} problems`}</summary>{r.errorMessages.slice(0, 3).map((e: string, i: number) => <p key={i}>{e}</p>)}</details>
                  )}
                </td>
              </tr>
            ))}</tbody>
          </table></div>
        )}
      </section>
    </>
  );
}
