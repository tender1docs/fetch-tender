import { useQuery } from '@tanstack/react-query';
import { api } from './api';
import { STAGES, when } from './format';
import { Problem } from './ui';

const duration = (ms: number | null) => {
  if (ms === null || ms === undefined) return '—';
  if (ms < 1000) return 'under 1 s';
  return ms < 60_000 ? `${Math.round(ms / 1000)} s` : `${Math.round(ms / 60_000)} min`;
};

/** "website:ap" -> "Website: Andhra Pradesh eProcurement" */
function serviceName(service: string, siteName: (key: string) => string) {
  if (service === 'ai') return 'AI';
  if (service === 'google-drive') return 'Google Drive';
  return service.startsWith('website:') ? `Website: ${siteName(service.slice(8))}` : service;
}

export function SystemHealth({ siteName }: { siteName: (key: string) => string }) {
  const query = useQuery({ queryKey: ['system'], queryFn: () => api<any>('/admin/system'), refetchInterval: 10_000 });
  const s = query.data;
  if (!s) return <Problem error={query.error} />;
  const troubled = s.circuits.filter((c: any) => c.failures > 0);
  return (
    <section className="card flush">
      <div className="card-head">
        <h2>System health</h2>
        <span className={`health ${s.scheduler.alive ? 'ok' : 'problem'}`}>{s.scheduler.alive ? 'Scheduler running' : 'Scheduler not running'}</span>
      </div>
      <div className="card-body">
        <dl className="tiles">
          <div><dt>Jobs waiting</dt><dd>{s.jobs.waiting}</dd><small>{s.jobs.running} running</small></div>
          <div><dt>Waiting to retry</dt><dd>{s.jobs.retrying}</dd><small>{s.jobs.failedLastDay} failed in 24 hours</small></div>
          <div><dt>AI spend this month</dt><dd>₹{s.ai.spentThisMonth.toLocaleString('en-IN')}</dd><small>{s.ai.budget ? `of ₹${s.ai.budget.toLocaleString('en-IN')}` : 'no budget set'}</small></div>
          <div><dt>Last backup</dt><dd className="small">{s.lastBackupAt ? when(s.lastBackupAt) : 'None yet'}</dd></div>
        </dl>
        {troubled.length === 0 ? <p className="quiet">No website, AI or Drive failures are being counted.</p> : (
          <ul className="circuits">
            {troubled.map((c: any) => (
              <li key={c.service}>
                <span className={`health ${c.paused ? 'problem' : 'warning'}`}>{c.paused ? 'Paused' : 'Failing'}</span>
                <div>
                  <strong>{serviceName(c.service, siteName)}</strong>
                  <p>{c.failures} {c.failures === 1 ? 'failure' : 'failures'} in a row. {c.paused ? `Next try after ${when(c.retryAt)}. ` : ''}{c.lastError}</p>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
      {s.stepsLastDay.length > 0 && (
        <div className="scroll"><table className="log">
          <thead><tr><th>Step, last 24 hours</th><th className="num">Runs</th><th className="num">Failed</th><th className="num">With problems</th><th className="num">Average time</th><th className="num">Longest</th></tr></thead>
          <tbody>{s.stepsLastDay.map((r: any) => (
            <tr key={r.stage}>
              <td className="wide">{STAGES[r.stage] ?? r.stage}</td><td className="num" data-label="Runs">{r.runs}</td><td className="num" data-label="Failed">{r.failed}</td>
              <td className="num" data-label="With problems">{r.withProblems}</td><td className="num" data-label="Average">{duration(r.averageMs)}</td><td className="num" data-label="Longest">{duration(r.longestMs)}</td>
            </tr>
          ))}</tbody>
        </table></div>
      )}
    </section>
  );
}
