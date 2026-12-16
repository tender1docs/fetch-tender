import { Icon } from './icons';
import { STATUS_LABELS } from './format';

const dayLabel = new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short', timeZone: 'UTC' });
const short = (date: string) => dayLabel.format(new Date(`${date}T00:00:00Z`));
/** Two website colours, then everything else together, so colours never repeat. */
const SERIES = ['var(--series-1)', 'var(--series-2)', 'var(--series-other)'];

export function DeadlineChart({ stats, sites }: { stats: any; sites: { key: string; name: string }[] }) {
  const named = sites.slice(0, 2);
  const series = [...named.map((s) => ({ key: s.key, name: s.name })), ...(sites.length > 2 ? [{ key: 'other', name: 'Other websites' }] : [])];
  const rows = stats.days.map((d: any) => {
    const parts = series.map((s) => s.key === 'other'
      ? Object.entries(d.bySite as Record<string, number>).reduce((n, [key, v]) => (named.some((x) => x.key === key) ? n : n + v), 0)
      : (d.bySite[s.key] ?? 0));
    return { date: d.date as string, parts, total: parts.reduce((a: number, b: number) => a + b, 0) };
  });
  // The axis ends on a round number so the grid lines read cleanly.
  const peak = Math.max(4, ...rows.map((r: any) => r.total));
  const step = Math.max(1, Math.ceil(peak / 4));
  const top = step * 4;

  return (
    <section className="chart-card">
      <h2><Icon name="chart" />Deadlines in the next 14 days</h2>
      <ul className="legend">{series.map((s, i) => <li key={s.key}><i style={{ background: SERIES[i] }} />{s.name}</li>)}</ul>
      <div className="plot" aria-hidden="true">
        <div className="axis">{[4, 3, 2, 1, 0].map((n) => <span key={n}>{n * step}</span>)}</div>
        <div className="bars">
          {rows.map((r: any) => (
            <div className="col" key={r.date} tabIndex={0}>
              <div className="stackbar">
                {r.total > 0 && <b style={{ bottom: `${(r.total / top) * 100}%` }}>{r.total}</b>}
                <div style={{ height: `${(r.total / top) * 100}%` }}>
                  {r.parts.map((n: number, i: number) => n > 0 && <span key={i} style={{ flexGrow: n, background: SERIES[i] }} />)}
                </div>
              </div>
              <small>{short(r.date)}</small>
              <div className="tip" role="tooltip">
                <strong>{short(r.date)}: {r.total} closing</strong>
                {series.map((s, i) => <span key={s.key}><i style={{ background: SERIES[i] }} />{s.name} <b>{r.parts[i]}</b></span>)}
              </div>
            </div>
          ))}
        </div>
      </div>
      <div className="sr-only"><table>
        <caption>Tenders closing each day</caption>
        <thead><tr><th>Day</th>{series.map((s) => <th key={s.key}>{s.name}</th>)}</tr></thead>
        <tbody>{rows.map((r: any) => <tr key={r.date}><td>{short(r.date)}</td>{r.parts.map((n: number, i: number) => <td key={i}>{n}</td>)}</tr>)}</tbody>
      </table></div>
      {(stats.later > 0 || stats.undated > 0) && <p className="quiet foot">Not shown: {stats.later} closing later{stats.undated > 0 ? `, ${stats.undated} without a date` : ''}.</p>}
    </section>
  );
}

/** Open tenders by state — a horizontal bar list; each row opens that state's slice of the list. */
export function StateChart({ data, onPick }: { data: { state: string; count: number; key: string }[]; onPick: (key: string) => void }) {
  const peak = Math.max(1, ...data.map((d) => d.count));
  return (
    <section className="chart-card">
      <h2><Icon name="chart" />Open tenders by state</h2>
      {data.length === 0
        ? <p className="quiet foot">No open tenders yet.</p>
        : (
          <ul className="bar-list">
            {data.map((d) => (
              <li key={d.key}>
                <button onClick={() => onPick(d.key)} title={`${d.state}: ${d.count} open`}>
                  <span className="bl-name">{d.state}</span>
                  <span className="bl-track"><span className="bl-fill" style={{ width: `${(d.count / peak) * 100}%` }} /></span>
                  <span className="bl-count">{d.count.toLocaleString('en-IN')}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
    </section>
  );
}

const DECISIONS: [string, string][] = [['new', 'var(--series-other)'], ['interested', 'var(--blue)'], ['applied', 'var(--green)'], ['rejected', 'var(--red)']];

export function DecisionChart({ stats, onPick }: { stats: any; onPick: (status: string) => void }) {
  let used = 0;
  return (
    <section className="chart-card">
      <h2><Icon name="decision" />Team decisions on open tenders</h2>
      <div className="donut-row">
        <div className="donut">
          <svg viewBox="0 0 42 42" aria-hidden="true">
            <circle cx="21" cy="21" r="15.915" fill="none" stroke="var(--rule)" strokeWidth="5" />
            {stats.total > 0 && DECISIONS.map(([key, colour]) => {
              const share = (stats.statuses[key] / stats.total) * 100;
              if (!share) return null;
              const gap = share < 100 ? Math.min(0.6, share / 2) : 0;
              const arc = <circle key={key} cx="21" cy="21" r="15.915" fill="none" stroke={colour} strokeWidth="5" strokeDasharray={`${share - gap} ${100 - share + gap}`} strokeDashoffset={25 - used} />;
              used += share;
              return arc;
            })}
          </svg>
          <div><span>Open</span><strong>{stats.total.toLocaleString('en-IN')}</strong></div>
        </div>
        <ul className="split">
          {DECISIONS.map(([key, colour]) => {
            const n = stats.statuses[key];
            const share = stats.total ? (n / stats.total) * 100 : 0;
            return (
              <li key={key}>
                <button onClick={() => onPick(key)}>
                  <span><i style={{ background: colour }} />{STATUS_LABELS[key]}</span>
                  <b>{n.toLocaleString('en-IN')}</b>
                  <small>{share > 0 && share < 1 ? '<1' : Math.round(share)}%</small>
                  <em><span style={{ width: `${share}%`, background: colour }} /></em>
                </button>
              </li>
            );
          })}
        </ul>
      </div>
    </section>
  );
}
