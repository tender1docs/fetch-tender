import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { api } from '../api';
import { STAGES, when } from '../format';
import { Dialog, Loading, PageHeader, Problem } from '../ui';

const HEALTH: Record<string, string> = { ok: 'Working', warning: 'Working with warnings', problem: 'Needs attention', off: 'Switched off' };
/** "match: no keyword sets..." -> "Match keywords: No keyword sets..." */
function readable(problem: string) {
  const [stage = '', ...rest] = problem.split(': ');
  const message = rest.join(': ');
  return STAGES[stage] && message ? `${STAGES[stage]}: ${message[0]!.toUpperCase()}${message.slice(1)}` : problem;
}
const DEPTHS: [string, string][] = [
  ['list', 'The tender list only (fastest)'], ['details', 'Also each tender page'], ['documents', 'Also inside every document (very heavy)'],
];
const FIELDS: [string, string][] = [['title', 'Work name'], ['department', 'Department'], ['category', 'Category'], ['noticeNumber', 'Notice number']];

export function Sites() {
  const client = useQueryClient();
  const query = useQuery({ queryKey: ['sites'], queryFn: () => api('/admin/sites'), refetchInterval: 10_000 });
  const refresh = () => client.invalidateQueries({ queryKey: ['sites'] });
  const run = useMutation({ mutationFn: (key: string) => api(`/admin/sites/${key}/run`, { method: 'POST' }), onSuccess: refresh });

  const [settings, setSettings] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const opened = query.data?.sites.find((x: any) => x.key === settings);

  return (
    <>
      <PageHeader title="Websites" about="Each website is fetched on its own daily schedule. One not fetched for 36 hours is marked as needing attention.">
        <button onClick={() => setAdding(true)} disabled={!query.data}>Add website</button>
      </PageHeader>
      {query.isPending && <Loading kind="cards" />}
      <Problem error={query.error ?? run.error} />
      <div className="card-grid">
        {query.data?.sites.map((site: any) => (
          <section key={site.key} className="card flush">
            <div className="card-head">
              <div><h2>{site.name}</h2><a href={site.baseUrl} target="_blank" rel="noreferrer noopener">{site.baseUrl}</a></div>
              <span className={`health ${site.health}`}>{HEALTH[site.health]}</span>
            </div>
            <div className="card-body">
              <dl className="figures">
                <div><dt>Tenders stored</dt><dd>{site.tenders.toLocaleString('en-IN')}</dd></div>
                <div><dt>Matching</dt><dd>{site.matched.toLocaleString('en-IN')}</dd></div>
                <div><dt>Last fetched</dt><dd className="small">{site.lastFetchedAt ? when(site.lastFetchedAt) : 'Never'}</dd></div>
              </dl>
              {site.enabled && site.stale && <p className="problem">{site.lastFetchedAt ? 'Not fetched in the last 36 hours.' : 'Never fetched.'} Check that the scheduler is running.</p>}
              {site.problems.map((p: string) => <p key={p} className="problem">{readable(p)}</p>)}
            </div>
            <div className="card-foot">
              <button onClick={() => run.mutate(site.key)} disabled={!!site.job}>
                {site.job === 'running' ? 'Fetching now…' : site.job === 'queued' ? 'Waiting to start…' : 'Fetch now'}
              </button>
              <button className="secondary" onClick={() => setSettings(site.key)}>Settings</button>
            </div>
          </section>
        ))}
      </div>
      {opened && (
        <Dialog title={`Settings for ${opened.name}`} onClose={() => setSettings(null)}>
          <SiteSettings site={opened} onSaved={() => { refresh(); setSettings(null); }} />
        </Dialog>
      )}
      {adding && query.data && (
        <Dialog title="Add a website" onClose={() => setAdding(false)}>
          <AddSite connectors={query.data.connectors} sites={query.data.sites} onSaved={() => { refresh(); setAdding(false); }} />
        </Dialog>
      )}
    </>
  );
}

function SiteSettings({ site, onSaved }: { site: any; onSaved: () => void }) {
  const [draft, setDraft] = useState<any>(null);
  const value = draft ?? site;
  const edit = (changes: object) => setDraft({ ...value, ...changes });
  const save = useMutation({
    mutationFn: () => api(`/admin/sites/${site.key}`, { method: 'PATCH', body: {
      enabled: value.enabled, schedule: value.schedule, matchDepth: value.matchDepth, matchFields: value.matchFields, requestDelayMs: value.requestDelayMs,
    } }),
    onSuccess: () => { setDraft(null); onSaved(); },
  });
  return (
      <form className="stack" onSubmit={(e) => { e.preventDefault(); save.mutate(); }}>
        <label className="check"><input type="checkbox" checked={value.enabled} onChange={(e) => edit({ enabled: e.target.checked })} />Fetch this website</label>
        <label>Search for keywords in<select value={value.matchDepth} onChange={(e) => edit({ matchDepth: e.target.value })}>{DEPTHS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></label>
        <fieldset><legend>List fields to search</legend>
          {FIELDS.map(([field, label]) => (
            <label key={field} className="check"><input type="checkbox" checked={value.matchFields.includes(field)}
              onChange={(e) => edit({ matchFields: e.target.checked ? [...value.matchFields, field] : value.matchFields.filter((f: string) => f !== field) })} />{label}</label>
          ))}
        </fieldset>
        <label>Schedule (cron, Indian time)<input value={value.schedule} onChange={(e) => edit({ schedule: e.target.value })} /></label>
        <label>Pause between requests, milliseconds<input type="number" min={500} max={60000} value={value.requestDelayMs} onChange={(e) => edit({ requestDelayMs: Number(e.target.value) })} /></label>
        <button disabled={!draft || save.isPending}>Save settings</button>
        <Problem error={save.error} />
      </form>
  );
}

/** For another portal built on software that already has a connector. */
function AddSite({ connectors, sites, onSaved }: { connectors: string[]; sites: any[]; onSaved: () => void }) {
  const add = useMutation({ mutationFn: (body: object) => api('/admin/sites', { method: 'POST', body }), onSuccess: onSaved });
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = Object.fromEntries(new FormData(form)) as Record<string, string>;
    const source = sites.find((s) => s.key === data.copyFrom);
    add.mutate({ key: data.key, name: data.name, baseUrl: data.baseUrl, connectorId: source?.connectorId ?? connectors[0], connectorOptions: source?.connectorOptions ?? {}, enabled: false },
      { onSuccess: () => form.reset() });
  }
  return (
    <>
      <p className="quiet">This only works for sites built like one already listed. Other kinds of website need a developer to add a connector. New sites start switched off.</p>
      <form className="stack" onSubmit={submit}>
        <label>Short code<input name="key" required pattern="[a-z0-9\-]{1,30}" /></label>
        <label>Name<input name="name" required /></label>
        <label>Address, starting with https<input name="baseUrl" type="url" required /></label>
        <label>Works like<select name="copyFrom">{sites.map((s) => <option key={s.key} value={s.key}>{s.name}</option>)}</select></label>
        <button disabled={add.isPending}>Add website</button>
        <Problem error={add.error} />
      </form>
    </>
  );
}
