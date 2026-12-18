import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Fragment, useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { api } from '../api';
import { Icon } from '../icons';
import { deadlineTone, rupees, timeLeft, when } from '../format';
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
const COLUMNS = 9;
const RECENT_MS = 3 * 86_400_000;

const day = new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
const amount = (value?: number | null) => (value ? rupees(value) : <span className="quiet" title="Not disclosed">—</span>);

/** A "new", "updated" or "removed" marker for a row's first cell — shown only for recent changes. */
function rowFlag(t: any, now: number): { kind: string; title: string } | null {
  if (t.missingSince) return { kind: 'removed', title: `Removed from the website list ${when(t.missingSince)}` };
  if (t.contentChangedAt && now - Date.parse(t.contentChangedAt) < RECENT_MS) return { kind: 'updated', title: `Updated ${when(t.contentChangedAt)}` };
  if (t.firstSeenAt && now - Date.parse(t.firstSeenAt) < RECENT_MS) return { kind: 'new', title: `New — first seen ${when(t.firstSeenAt)}` };
  return null;
}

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
                    className={'opt' + (i === active ? ' active' : '')} onClick={() => pick(optVal)}>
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

export function TenderList({ shortlistedOnly = false }: { shortlistedOnly?: boolean } = {}) {
  const [params, setParams] = useSearchParams();
  const client = useQueryClient();
  const [openRow, setOpenRow] = useState<string | null>(null);
  const [more, setMore] = useState(false);
  const get = (name: string, fallback = '') => params.get(name) ?? fallback;

  function set(name: string, value: string) {
    setParams((current) => {
      const next = new URLSearchParams(current);
      value ? next.set(name, value) : next.delete(name);
      if (name !== 'page') next.delete('page');
      return next;
    }, { replace: true });
  }

  // One flat list — no state grouping; the government-style table shows every row directly.
  const query = new URLSearchParams(params);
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

  const items: any[] = list.data?.items ?? [];
  const total = list.data?.total ?? 0;
  const pageSize = list.data?.pageSize ?? 25;
  const page = Math.max(1, Number(get('page', '1')) || 1);
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const now = Date.now();

  const filtered = [...params.keys()].some((k) => !['sort', 'page'].includes(k));
  const extraOn = EXTRA.filter((k) => params.has(k)).length + (get('closing') === 'all' && !params.has('shortlisted') ? 1 : 0);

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

  const toggleRow = (id: string) => setOpenRow((now) => (now === id ? null : id));
  const onRowKey = (e: KeyboardEvent, id: string) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleRow(id); } };

  const title = shortlistedOnly ? 'Shortlisted tenders' : get('matched') === 'all' ? 'All tenders' : 'Matching tenders';

  return (
    <section className="tenders table-card">
      <header className="tenders-bar">
        <h1><Icon name="tenders" />{title}{list.data && <small>{total.toLocaleString('en-IN')}</small>}{meta.data?.sites?.length ? <StateInfo sites={meta.data.sites} /> : null}</h1>
        <div className="tools">
          {searchSelect('keyword', 'Keyword', [['', 'All'], ...keywords.map((k) => [k, k] as [string, string])])}
          {searchSelect('site', 'State', [['', 'All'], ...(meta.data?.sites.map((s: any) => [s.key, s.state]) ?? [])])}
          {!shortlistedOnly && (
            <label>View
              <select value={view ?? 'open'} onChange={(e) => show(VIEWS.find((v) => v.key === e.target.value)!)}>
                {VIEWS.map((v) => <option key={v.key} value={v.key}>{v.label}</option>)}
              </select>
            </label>
          )}
          {select('sort', 'Order by', [['closing', 'Deadline'], ['newest', 'Newly found'], ['value', 'Highest value']], 'closing')}
          <button type="button" className="tool-btn" title="Reset filters" aria-label="Reset filters" onClick={() => setParams({})} disabled={!filtered}><Icon name="reset" /></button>
          <button type="button" className="tool-btn" title="More filters" aria-label="More filters" aria-expanded={more} onClick={() => setMore(!more)}>
            <Icon name="filter" />{extraOn > 0 && <b className="badge">{extraOn}</b>}
          </button>
          <a className="tool-btn" title="Download CSV" aria-label="Download CSV" href={`/api/tenders/export.csv?${query}`} download><Icon name="download" /></a>
        </div>
      </header>

      {get('q') && <p className="search-note">Search: “{get('q')}” <button className="link" onClick={() => set('q', '')}>Remove</button></p>}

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

      <Problem error={list.error} />
      <Problem error={shortlist.error} />
      {list.isPending && <Loading kind="tenders" />}
      {list.data && !items.length && (
        <div className="empty">
          <h2>{filtered ? 'Nothing fits these filters' : 'No matching tenders yet'}</h2>
          <p>{filtered
            ? 'Remove a filter or search for something shorter.'
            : 'Add keywords on the Keywords page. Matches appear once the websites have been fetched.'}</p>
          {filtered && <button onClick={() => setParams({})}>Clear filters</button>}
        </div>
      )}
      {items.length > 0 && (
        <div className="scroll">
          <table className="tender-table gov">
            <thead><tr>
              <th>Department</th><th>Tender ID</th><th>Notice no.</th><th>Category</th><th>Name of work</th>
              <th className="num">ECV</th><th>Start</th><th>Closes</th><th className="action-col" title="View &amp; shortlist">Action</th>
            </tr></thead>
            <tbody>
              {items.map((t) => {
                const flag = rowFlag(t, now);
                const left = timeLeft(t.closingAt);
                const tone = deadlineTone(t.closingAt);
                const opened = openRow === t._id;
                return (
                  <Fragment key={t._id}>
                    <tr className={`tender-row ${opened ? 'opened' : ''}`} tabIndex={0} aria-expanded={opened}
                      onClick={(e) => { if (!(e.target as HTMLElement).closest('a, button')) toggleRow(t._id); }} onKeyDown={(e) => onRowKey(e, t._id)}>
                      <td className="dept">
                        <span className="dept-cell">
                          <i className={`row-dot ${flag ? flag.kind : 'none'}`} {...(flag ? { title: flag.title } : { 'aria-hidden': true })} />
                          <span className="dept-name" title={t.department}>{t.department || '—'}</span>
                        </span>
                      </td>
                      <td className="tid"><span title={t.externalId}>{t.externalId || '—'}</span></td>
                      <td className="notice"><span title={t.noticeNumber}>{t.noticeNumber || '—'}</span></td>
                      <td className="cat"><span title={t.category}>{t.category || '—'}</span></td>
                      <td className="what">
                        <Link to={`/tenders/${t._id}`} title={t.title}>{t.title}</Link>
                        <small>
                          {t.tenderFee ? `Fee ${rupees(t.tenderFee)}` : 'Fee not stated'} · <Link to={`/tenders/${t._id}`} state={{ tab: 'files' }}>{t.fileCount} {t.fileCount === 1 ? 'doc' : 'docs'}</Link>
                        </small>
                        {t.missingSince ? <small className="changed">Removed from the website list {when(t.missingSince)}</small>
                          : t.contentChangedAt && <small className="changed">Changed {when(t.contentChangedAt)}</small>}
                      </td>
                      <td className="num">{amount(t.estimatedValue)}</td>
                      <td className="start">{t.bidStartAt ? <small>{day.format(new Date(t.bidStartAt))}</small> : <span className="quiet">—</span>}</td>
                      <td className="when">
                        <span className={`pill dl-${tone}`}>{tone === 'closed' ? 'Closed' : tone === 'none' ? 'No date' : `${left.count} ${left.unit}`}</span>
                        {t.closingAt && <small>{day.format(new Date(t.closingAt))}</small>}
                      </td>
                      <td className="action">
                        {t.officialUrl && (
                          <a href={t.officialUrl} target="_blank" rel="noreferrer" className="ext-link"
                            title="View on portal" aria-label="View on portal" onClick={(e) => e.stopPropagation()}>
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
                    {opened && (
                      <tr className="eligibility-row"><td colSpan={COLUMNS}><h3 className="sr-only">Eligibility</h3><Eligibility id={t._id} /></td></tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {pages > 1 && (
        <nav className="pager list-pager" aria-label="Pages">
          <span>{(page - 1) * pageSize + 1}–{(page - 1) * pageSize + items.length} of {total.toLocaleString('en-IN')}</span>
          <button className="secondary" disabled={page <= 1} onClick={() => set('page', String(page - 1))}>Previous</button>
          <button className="secondary" disabled={page >= pages} onClick={() => set('page', String(page + 1))}>Next</button>
        </nav>
      )}
    </section>
  );
}
