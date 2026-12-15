import { useQuery } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { api } from '../api';
import { DeadlineChart, DecisionChart } from '../charts';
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
        <div className="charts">
          <DeadlineChart stats={stats.data} sites={meta.data?.sites ?? []} />
          <DecisionChart stats={stats.data} onPick={(status) => open(`status=${status}`)} />
        </div>
      )}
    </>
  );
}
