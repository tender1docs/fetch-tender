import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Fragment, useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { api } from '../api';
import { Icon } from '../icons';
import { rupees, STATUS_LABELS, timeLeft, when } from '../format';
import { RESULT_LABELS } from '../result';
import { Claim, KINDS } from '../source';
import { Loading, Problem, Spinner, toast } from '../ui';

/** Quick views. Each one only sets the deadline filters, or shows the shortlist. */
const VIEWS = [
  { key: 'open', label: 'All open', closing: '', withinDays: '' },
  { key: 'soon', label: 'Within 48 hours', closing: '', withinDays: '2' },
  { key: 'week', label: 'Within 7 days', closing: '', withinDays: '7' },
  { key: 'shortlisted', label: 'Shortlisted', closing: 'all', withinDays: '', shortlisted: 'yes' },
  { key: 'awaiting', label: 'Awaiting result', closing: 'closed', withinDays: '', awaiting: 'result' },
  { key: 'closed', label: 'All closed', closing: 'closed', withinDays: '' },
] as const;
type View = (typeof VIEWS)[number];
const EXTRA = ['matched', 'category', 'changed', 'minValue', 'maxValue', 'minEmd', 'maxEmd'];
const COLUMNS = 10;

const STATE_LABELS: Record<string, string> = { open: 'Open', postponed: 'Postponed', corrigendum: 'Corrigendum', closed: 'Closed', removed: 'Removed' };
const day = new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
const date = new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: '2-digit' });
const amount = (value?: number | null) => (value ? rupees(value) : <span className="quiet" title="Not disclosed">—</span>);

/** A number box that only changes the list when you leave it or press Enter. */
function Amount({ label, value, onChange }: { label: string; value: string; onChange: (value: string) => void }) {
  const [text, setText] = useState(value);
  useEffect(() => setText(value), [value]);
  const commit = () => { if (text !== value) onChange(text.trim()); };
  return (
    <label className="amount">{label}
      <input type="number" min={0} inputMode="numeric" placeholder="₹" value={text} onChange={(e) => setText(e.target.value)}
        onBlur={commit} onKeyDown={(e) => { if (e.key === 'Enter') commit(); }} />
    </label>
  );
}

/** A dropdown with a search box inside so long lists like keywords or states are quick to filter. */
function SearchSelect({ label, value, options, onChange, fallback = '' }: {
  label: string; value: string; options: [string, string][]; onChange: (value: string) => void; fallback?: string;
}) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const box = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    input.current?.focus();
    const close = (e: MouseEvent) => { if (!box.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, [open]);

  const q = query.trim().toLowerCase();
  const shown = q ? options.filter(([val, lbl]) => lbl.toLowerCase().includes(q) || val.toLowerCase().includes(q)) : options;
  const currentLabel = options.find(([val]) => val === value)?.[1] ?? options[0]?.[1] ?? '';

  function pick(next: string) {
    onChange(next === fallback ? '' : next);
    setOpen(false);
    setQuery('');
    trigger.current?.focus();
  }

  function onKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActive((i) => Math.min(shown.length - 1, i + 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActive((i) => Math.max(0, i - 1));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const hit = shown[active] ?? shown[0];
      if (hit) pick(hit[0]);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      setOpen(false);
      trigger.current?.focus();
    }
  }

  return (
    <div className="filter-field" ref={box}>
      <label htmlFor={id}>{label}</label>
      <button ref={trigger} id={id} type="button" className="select-trigger" aria-haspopup="listbox" aria-expanded={open}
        onClick={() => { setOpen((was) => !was); setQuery(''); setActive(0); }}>
        <span>{currentLabel}</span>
      </button>
      {open && (
        <div className="search-menu">
          <input ref={input} type="search" placeholder={`Search ${label.toLowerCase()}…`} value={query}
            onChange={(e) => { setQuery(e.target.value); setActive(0); }} onKeyDown={onKeyDown} />
          <ul role="listbox" aria-label={label}>
            {shown.length === 0
              ? <li className="empty-opt">No matches</li>
              : shown.map(([optVal, optLabel], i) => (
                <li key={optVal || '__all'}>
                  <button type="button" role="option" aria-selected={optVal === value}
                    className={i === active ? 'active' : undefined} onClick={() => pick(optVal)}>
                    {optLabel}
                  </button>
                </li>
              ))}
          </ul>
        </div>
      )}
    </div>
  );
}

/** The ⓘ next to the State filter: which website each state comes from, and when it was last fetched. */
function StateInfo({ sites }: { sites: any[] }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => { if (!box.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, [open]);
  return (
    <span className="info" ref={box}>
      <button type="button" className="info-button" aria-expanded={open} aria-label="About the states" onClick={() => setOpen(!open)}>i</button>
      {open && (
        <div className="popover" role="dialog" aria-label="States and their websites">
          <p>Each state's tenders come from its eProcurement website.</p>
          <table>
            <thead><tr><th>State</th><th>Website</th><th>Last fetched</th></tr></thead>
            <tbody>{sites.map((s) => (
              <tr key={s.key}>
                <td>{s.state}</td>
                <td>{s.name}</td>
                <td>{s.enabled ? (s.lastFetchedAt ? when(s.lastFetchedAt) : 'Not yet') : <span className="paused">Paused</span>}</td>
              </tr>
            ))}</tbody>
          </table>
        </div>
      )}
    </span>
  );
}

/** Eligibility for one row, loaded when the row is opened. */
function Eligibility({ id }: { id: string }) {
  const query = useQuery({ queryKey: ['tender', id, 'eligibility'], queryFn: () => api(`/tenders/${id}/eligibility`) });
  if (query.isPending) return <Loading />;
  if (query.error) return <Problem error={query.error} />;
  const data = query.data;
  if (!data.read) return <p className="quiet">Not read yet. {data.documentsFetched ? 'The documents are downloaded and waiting to be read.' : 'The documents have not been downloaded yet.'}</p>;
  if (!data.eligibility.length) return <p>No eligibility requirements were found. Read the documents to confirm.</p>;
  return (
    <>
      {data.outdated && <p className="problem">The tender changed after it was read. This may be out of date.</p>}
      {KINDS.map(([type, heading]) => {
        const rows = data.eligibility.map((e: any, i: number) => ({ ...e, i })).filter((e: any) => e.type === type && !e.dismissed);
        return rows.length > 0 && (
          <div key={type} className="kind-group">
            <h3><span className={`kind ${type}`}>{heading}</span><small>{rows.length}</small></h3>
            <ol className="requirements">
              {rows.map((e: any) => (
                <li key={e.i}><Claim unsure={e.unsure} also={e.also} text={e.requirement} file={e.file} quote={e.quote} check={data.checks[`eligibility.${e.i}`]} where={data.locations[`eligibility.${e.i}`]} /></li>
              ))}
            </ol>
          </div>
        );
      })}
      <p><Link to={`/tenders/${id}`}>Open the full tender</Link></p>
    </>
  );
}

/** One state's heading. Closed until clicked; its tenders are loaded, and paged, on their own. */
function StateGroup({ group, query, shortlist }: { group: { siteKey: string; state: string; count: number }; query: string; shortlist: any }) {
  const [shown, setShown] = useState(false);
  const [page, setPage] = useState(1);
  const [openRow, setOpenRow] = useState<string | null>(null);
  useEffect(() => setPage(1), [query]);
  const own = new URLSearchParams(query);
  own.set('site', group.siteKey);
  own.set('page', String(page));
  const list = useQuery({ queryKey: ['tenders', own.toString()], queryFn: () => api(`/tenders?${own}`), placeholderData: keepPreviousData, enabled: shown });
  const items: any[] = list.data?.items ?? [];
  const pages = list.data ? Math.max(1, Math.ceil(list.data.total / list.data.pageSize)) : 1;
  const toggleRow = (id: string) => setOpenRow((now) => (now === id ? null : id));
  const onRowKey = (e: KeyboardEvent, id: string) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleRow(id); } };
  return (
    <>
      <tr className="group-row">
        <th colSpan={COLUMNS} scope="rowgroup">
          <button type="button" aria-expanded={shown} onClick={() => setShown(!shown)}>
            <Icon name={shown ? 'down' : 'expand'} />{group.state}<small>{group.count.toLocaleString('en-IN')} {group.count === 1 ? 'tender' : 'tenders'}</small>
          </button>
        </th>
      </tr>
      {shown && (list.isPending || list.error) && <tr><td colSpan={COLUMNS}>{list.error ? <Problem error={list.error} /> : <Loading kind="table" />}</td></tr>}
      {shown && items.map((t) => {
        const left = timeLeft(t.closingAt);
        const words = [...new Set<string>(t.matches.map((m: any) => m.keyword))];
        const opened = openRow === t._id;
        return (
                  <Fragment key={t._id}>
                    {(
                      <tr className={`tender-row ${opened ? 'opened' : ''}`} tabIndex={0} aria-expanded={opened}
                        onClick={(e) => { if (!(e.target as HTMLElement).closest('a, button')) toggleRow(t._id); }} onKeyDown={(e) => onRowKey(e, t._id)}>
                        <td className="date">{t.publishedAt ? date.format(new Date(t.publishedAt))
                          : <span title="The website does not show a publish date, so this is when we first saw it">{date.format(new Date(t.firstSeenAt))}<small>first seen</small></span>}</td>
                        <td className="state"><span title={t.state}>{t.state}</span></td>
                        <td className="dept"><span title={t.department}>{t.department || '—'}</span></td>
                        <td className="what">
                          <Link to={`/tenders/${t._id}`} title={t.title}>{t.title}</Link>
                          <small>
                            {t.tenderFee ? `Fee ${rupees(t.tenderFee)}` : 'Fee not stated'} · <Link to={`/tenders/${t._id}`} state={{ tab: 'files' }}>{t.fileCount} {t.fileCount === 1 ? 'doc' : 'docs'}</Link>
                          </small>
                          {t.missingSince ? <small className="changed">Removed from the website list {when(t.missingSince)}</small>
                            : t.contentChangedAt && <small className="changed">Changed {when(t.contentChangedAt)}</small>}
                        </td>
                        <td className="words">{words[0] && <mark title={words[0]}>{words[0]}</mark>}{words.length > 1 && <span title={words.slice(1).join(', ')}>+{words.length - 1}</span>}</td>
                        <td className="num">{amount(t.emd)}</td>
                        <td className="num">{amount(t.estimatedValue)}</td>
                        <td className="when">
                          <span className={`pill ${left.urgency}`}>{left.urgency === 'closed' ? 'Closed' : left.urgency === 'unknown' ? 'No date' : `${left.count} ${left.unit}`}</span>
                          {t.closingAt && <small>{day.format(new Date(t.closingAt))}</small>}
                        </td>
                        <td className="status">
                          <span className={`state-badge ${t.tenderState}`}>{STATE_LABELS[t.tenderState]}</span>
                          {t.tenderState !== 'corrigendum' && t.corrigendum && <span className="state-badge corrigendum">Corrigendum</span>}
                          {t.result ? <small>{RESULT_LABELS[t.result]}</small> : t.status !== 'new' && <small>{STATUS_LABELS[t.status]}</small>}
                        </td>
                        <td className="action">
                          {t.officialUrl && (
                            <a href={t.officialUrl} target="_blank" rel="noreferrer" className="ext-link"
                              title="Visit official site" aria-label="Visit official site" onClick={(e) => e.stopPropagation()}>
                              <Icon name="external" />
                            </a>
                          )}
                          <button type="button" className={`shortlist ${t.shortlisted ? 'on' : ''}`} aria-pressed={t.shortlisted} aria-label={t.shortlisted ? 'Remove from shortlist' : 'Shortlist'}
                            disabled={shortlist.isPending && shortlist.variables?.id === t._id}
                            title={t.shortlisted ? 'Shortlisted: tracked for postponements and corrigenda. Click to remove.' : 'Shortlist to track this tender'}
                            onClick={() => shortlist.mutate({ id: t._id, on: !t.shortlisted })}>
                            {shortlist.isPending && shortlist.variables?.id === t._id
                              ? <Spinner />
                              : <span aria-hidden="true">{t.shortlisted ? '★' : '☆'}</span>}
                          </button>
                        </td>
                      </tr>
                    )}
                    {opened && (
                      <tr className="eligibility-row"><td colSpan={COLUMNS}><h3 className="sr-only">Eligibility</h3><Eligibility id={t._id} /></td></tr>
                    )}
                  </Fragment>
        );
      })}
      {shown && pages > 1 && (
        <tr><td colSpan={COLUMNS}>
          <nav className="pager" aria-label={`Pages for ${group.state}`}>
            <span>{(page - 1) * list.data.pageSize + 1}–{(page - 1) * list.data.pageSize + items.length} of {list.data.total.toLocaleString('en-IN')}</span>
            <button className="secondary" disabled={page <= 1} onClick={() => setPage(page - 1)}>Previous</button>
            <button className="secondary" disabled={page >= pages} onClick={() => setPage(page + 1)}>Next</button>
          </nav>
        </td></tr>
      )}
    </>
  );
}

export function TenderList({ shortlistedOnly = false }: { shortlistedOnly?: boolean } = {}) {
  const [params, setParams] = useSearchParams();
  const client = useQueryClient();
  const get = (name: string, fallback = '') => params.get(name) ?? fallback;

  function set(name: string, value: string) {
    setParams((current) => {
      const next = new URLSearchParams(current);
      value ? next.set(name, value) : next.delete(name);
      if (name !== 'page') next.delete('page');
      return next;
    }, { replace: true });
  }

  // Rows always come grouped by state.
  const query = new URLSearchParams(params);
  query.set('group', 'state');
  if (shortlistedOnly) { query.set('shortlisted', 'yes'); query.set('closing', 'all'); }
  const meta = useQuery({ queryKey: ['meta'], queryFn: () => api('/meta') });
  const list = useQuery({ queryKey: ['tenders', query.toString()], queryFn: () => api(`/tenders?${query}`), placeholderData: keepPreviousData });
  const shortlist = useMutation({
    mutationFn: ({ id, on }: { id: string; on: boolean }) => api(`/tenders/${id}/shortlist`, { method: 'PUT', body: { shortlisted: on } }),
    onSuccess: (_data, { on }) => { client.invalidateQueries({ queryKey: ['tenders'] }); toast(on ? 'Shortlisted — tracking changes' : 'Removed from shortlist'); },
  });

  const keywords: string[] = [...new Set<string>(meta.data?.keywordSets.flatMap((s: any) => s.include) ?? [])].sort();
  const select = (name: string, label: string, options: [string, string][], fallback = '') => (
    <label>{label}
      <select value={get(name, fallback)} onChange={(e) => set(name, e.target.value === fallback ? '' : e.target.value)}>
        {options.map(([value, shown]) => <option key={value} value={value}>{shown}</option>)}
      </select>
    </label>
  );
  const searchSelect = (name: string, label: string, options: [string, string][], fallback = '') => (
    <SearchSelect label={label} value={get(name, fallback)} options={options} fallback={fallback} onChange={(v) => set(name, v)} />
  );

  const groups: { siteKey: string; state: string; count: number }[] = [...(list.data?.groups ?? [])].sort((a, b) => a.state.localeCompare(b.state));
  const filtered = [...params.keys()].some((k) => !['sort', 'page'].includes(k));
  const extraOn = EXTRA.filter((k) => params.has(k)).length + (get('closing') === 'all' && !params.has('shortlisted') ? 1 : 0);
  const [more, setMore] = useState(false);

  const view = VIEWS.find((v) => v.withinDays === get('withinDays')
    && ('shortlisted' in v ? v.shortlisted : '') === get('shortlisted')
    && ('awaiting' in v ? v.awaiting : '') === get('awaiting')
    && (v.closing === get('closing') || (!v.closing && get('closing') === 'all' && !params.has('shortlisted'))))?.key;

  function show(next: View) {
    setParams((current) => {
      const updated = new URLSearchParams(current);
      for (const name of ['closing', 'withinDays'] as const) next[name] ? updated.set(name, next[name]) : updated.delete(name);
      for (const name of ['awaiting', 'shortlisted'] as const) name in next ? updated.set(name, (next as any)[name]) : updated.delete(name);
      updated.delete('page');
      return updated;
    }, { replace: true });
  }

  return (
    <>
      <div className="page-head">
        <h1>{shortlistedOnly ? 'Shortlisted tenders' : get('matched') === 'all' ? 'All tenders' : 'Matching tenders'}</h1>
        {get('q') && <p className="quiet">Search: “{get('q')}” <button className="link" onClick={() => set('q', '')}>Remove</button></p>}
      </div>

      <form className="filters" onSubmit={(e) => e.preventDefault()}>
        {searchSelect('keyword', 'Keyword', [['', 'All'], ...keywords.map((k) => [k, k] as [string, string])])}
        <div className="with-info">
          {searchSelect('site', 'State', [['', 'All'], ...(meta.data?.sites.map((s: any) => [s.key, s.state]) ?? [])])}
          <StateInfo sites={meta.data?.sites ?? []} />
        </div>
        {searchSelect('status', 'Team decision', [['', 'All'], ...(Object.entries(STATUS_LABELS) as [string, string][])])}
        <button type="button" className="secondary" onClick={() => setParams({})} disabled={!filtered}><Icon name="reset" />Reset</button>
        <button type="button" className="secondary" aria-expanded={more} onClick={() => setMore(!more)}>
          More filters{extraOn > 0 && <b className="badge">{extraOn}</b>}
        </button>
        {more && (
          <div className="more">
            {select('matched', 'Show', [['yes', 'Keyword matches'], ['all', 'Every tender']], 'yes')}
            {searchSelect('category', 'Category', [['', 'All'], ...(meta.data?.categories.map((c: string) => [c, c]) ?? [])])}
            {select('changed', 'Changes', [['', 'Any'], ['week', 'Changed in last 7 days']])}
            <fieldset className="range"><legend>ECV (estimated value)</legend>
              <Amount label="From" value={get('minValue')} onChange={(v) => set('minValue', v)} />
              <Amount label="To" value={get('maxValue')} onChange={(v) => set('maxValue', v)} />
            </fieldset>
            <fieldset className="range"><legend>EMD (bid security)</legend>
              <Amount label="From" value={get('minEmd')} onChange={(v) => set('minEmd', v)} />
              <Amount label="To" value={get('maxEmd')} onChange={(v) => set('maxEmd', v)} />
            </fieldset>
            <label className="check"><input type="checkbox" checked={get('closing') === 'all'} onChange={(e) => set('closing', e.target.checked ? 'all' : '')} />Include closed</label>
          </div>
        )}
      </form>

      <div className="table-card">
      <div className="table-head">
        <h2><Icon name="tenders" />Tenders{list.data && <small>{list.data.total.toLocaleString('en-IN')}</small>}</h2>
        {!shortlistedOnly && <div className="tabs" role="group" aria-label="Deadline">
          {VIEWS.map((v) => <button key={v.key} aria-pressed={view === v.key} onClick={() => show(v)}>{v.label}</button>)}
        </div>}
        {select('sort', 'Order by', [['closing', 'Deadline'], ['newest', 'Newly found'], ['value', 'Highest value']], 'closing')}
        <a className="button-link" href={`/api/tenders/export.csv?${query}`} download>Download list</a>
      </div>

      <Problem error={list.error} />
      <Problem error={shortlist.error} />
      {list.isPending && <Loading kind="tenders" />}
      {list.data && !groups.length && (
        <div className="empty">
          <h2>{filtered ? 'Nothing fits these filters' : 'No matching tenders yet'}</h2>
          <p>{filtered
            ? 'Remove a filter or search for something shorter.'
            : 'Add keywords on the Keywords page. Matches appear once the websites have been fetched.'}</p>
          {filtered && <button onClick={() => setParams({})}>Clear filters</button>}
        </div>
      )}
      {groups.length > 0 && (
        <div className="scroll">
          <table className="tender-table">
            <thead><tr>
              <th>Date</th><th>State</th><th>Department</th><th>Tender</th><th>Keyword</th>
              <th className="num">EMD</th><th className="num">ECV</th><th>Closes</th><th>Status</th><th title="Shortlist">★</th>
            </tr></thead>
            <tbody>
              {groups.map((g) => <StateGroup key={g.siteKey} group={g} query={query.toString()} shortlist={shortlist} />)}
            </tbody>
          </table>
        </div>
      )}
      </div>
    </>
  );
}
