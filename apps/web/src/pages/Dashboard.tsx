import { useQuery } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { api } from '../api';
import { DeadlineChart, DecisionChart, StateChart } from '../charts';
import { CountUp, Loading, Problem } from '../ui';

/** Summary cards and charts for open matching tenders. Each card opens that slice of the tender list. */
export function Dashboard() {
  const navigate = useNavigate();
  const meta = useQuery({ queryKey: ['meta'], queryFn: () => api('/meta') });
  const stats = useQuery({ queryKey: ['tenders', 'stats', ''], queryFn: () => api('/tenders/stats') });
  const open = (query: string) => navigate(`/${query ? `?${query}` : ''}`);

  const total = stats.data?.total ?? 0;
  const share = (n: number) => (total ? `${Math.round((n / total) * 100)}% of open` : 'None open');
  const card = (tone: string, label: string, value: number | undefined, note: string, query: string) => (
    <button className={`stat ${tone}`} onClick={() => open(query)}>
      <span>{label}</span><strong><CountUp value={value} /></strong><small>{note}</small>
    </button>
  );

  // Open tenders rolled up per state (one site ≈ one state; merge when a state has several).
  const openBySite: Record<string, number> = stats.data?.sites ?? {};
  const byState = new Map<string, { state: string; count: number; key: string }>();
  for (const s of meta.data?.sites ?? []) {
    const count = openBySite[s.key] ?? 0;
    const row = byState.get(s.state);
    if (row) { row.count += count; } else { byState.set(s.state, { state: s.state, count, key: s.key }); }
  }
  const states = [...byState.values()].filter((s) => s.count > 0).sort((a, b) => b.count - a.count);

  return (
    <>
      <div className="page-head"><h1>Dashboard</h1></div>
      <div className="stats">
        {card('blue', 'Open tenders', stats.data?.total, 'Still taking bids', '')}
        {card('red', 'Closing within 48 hours', stats.data?.soon, share(stats.data?.soon ?? 0), 'withinDays=2')}
        {card('amber', 'Closing within 7 days', stats.data?.week, share(stats.data?.week ?? 0), 'withinDays=7')}
        {card('green', 'Shortlisted', stats.data?.shortlisted, `${stats.data?.statuses.applied ?? '…'} bids submitted`, 'shortlisted=yes')}
      </div>
      <Problem error={stats.error} />
      {stats.isPending && <Loading kind="charts" />}
      {stats.data && (
        <>
          {states.length > 0 && (
            <section className="state-block">
              <h2 className="state-section-title">Open tenders by state</h2>
              <div className="state-tiles">
                {states.map((s) => (
                  <button key={s.key} className="state-tile" onClick={() => open(`site=${s.key}`)}>
                    <span title={s.state}>{s.state}</span><strong><CountUp value={s.count} /></strong>
                  </button>
                ))}
              </div>
            </section>
          )}
          <div className="charts">
            <DeadlineChart stats={stats.data} sites={meta.data?.sites ?? []} />
            <StateChart data={states} onPick={(key) => open(`site=${key}`)} />
          </div>
          <div className="charts solo">
            <DecisionChart stats={stats.data} onPick={(status) => open(`status=${status}`)} />
          </div>
        </>
      )}
    </>
  );
}
