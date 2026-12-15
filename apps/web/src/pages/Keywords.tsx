import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api';
import { Dialog, Loading, PageHeader, Problem } from '../ui';

const split = (text: string) => text.split(/[\n,]/).map((w) => w.trim()).filter(Boolean);
const blank = { _id: '', name: '', include: '', exclude: '', siteKeys: [] as string[], enabled: true };

export function Keywords() {
  const client = useQueryClient();
  const sets = useQuery({ queryKey: ['keywords'], queryFn: () => api<any[]>('/admin/keywords') });
  const meta = useQuery({ queryKey: ['meta'], queryFn: () => api('/meta') });
  const [form, setForm] = useState(blank);
  const [saved, setSaved] = useState('');
  const [open, setOpen] = useState(false);
  const [deleting, setDeleting] = useState<{ _id: string; name: string } | null>(null);
  const body = () => ({ name: form.name, include: split(form.include), exclude: split(form.exclude), siteKeys: form.siteKeys, enabled: form.enabled });
  const done = (message: string) => { setForm(blank); setOpen(false); setSaved(message); client.invalidateQueries({ queryKey: ['keywords'] }); client.invalidateQueries({ queryKey: ['meta'] }); };

  const preview = useMutation({ mutationFn: () => { const { name, ...rule } = body(); return api('/admin/keywords/preview', { method: 'POST', body: rule }); } });
  const save = useMutation({
    mutationFn: () => api(form._id ? `/admin/keywords/${form._id}` : '/admin/keywords', { method: form._id ? 'PUT' : 'POST', body: body() }),
    onSuccess: () => done('Saved. Tenders are being matched again; this can take a few minutes.'),
  });
  const remove = useMutation({ mutationFn: (id: string) => api(`/admin/keywords/${id}`, { method: 'DELETE' }), onSuccess: () => done('Deleted. Tenders are being matched again.') });

  const edit = (changes: Partial<typeof blank>) => { setForm({ ...form, ...changes }); setSaved(''); preview.reset(); save.reset(); };
  const start = (changes: Partial<typeof blank> = {}) => { setForm({ ...blank, ...changes }); setSaved(''); preview.reset(); save.reset(); setOpen(true); };
  const submit = (e: FormEvent) => { e.preventDefault(); save.mutate(); };

  const siteName = (key: string) => meta.data?.sites.find((x: any) => x.key === key)?.name ?? key;

  return (
    <>
      <PageHeader title="Keywords" about="What your team bids for. When AI sorting is on, it decides which tenders relate to each keyword. Otherwise a keyword must appear as a whole word. An excluded word always removes the tender from that set.">
        <button onClick={() => start()}>New keyword set</button>
      </PageHeader>
      {saved && <p className="saved" role="status">{saved}</p>}
      {sets.isPending && <Loading kind="cards" />}
      <Problem error={sets.error ?? remove.error} />
      {sets.data?.length === 0 && <div className="empty"><h2>No keywords yet</h2><p>Tenders only show up once there is a keyword set. You can try it before saving.</p><button onClick={() => start()}>New keyword set</button></div>}
      <div className="card-grid">
        {sets.data?.map((s) => (
          <section key={s._id} className="card flush">
            <div className="card-head"><h2>{s.name}</h2><span className={`health ${s.enabled ? 'ok' : 'off'}`}>{s.enabled ? 'On' : 'Off'}</span></div>
            <div className="card-body">
              <h3>{s.include.length} {s.include.length === 1 ? 'keyword' : 'keywords'}</h3>
              <p className="tags">{s.include.map((w: string) => <mark key={w}>{w}</mark>)}</p>
              {s.exclude.length > 0 && <><h3>Excluding</h3><p className="tags">{s.exclude.map((w: string) => <mark className="not" key={w}>{w}</mark>)}</p></>}
              <p className="quiet">{s.siteKeys.length ? `Only on ${s.siteKeys.map(siteName).join(', ')}` : 'All websites'}</p>
            </div>
            <div className="card-foot">
              <button className="secondary" onClick={() => start({ _id: s._id, name: s.name, include: s.include.join('\n'), exclude: s.exclude.join('\n'), siteKeys: s.siteKeys, enabled: s.enabled })}>Edit</button>
              <button className="danger" onClick={() => setDeleting(s)}>Delete</button>
            </div>
          </section>
        ))}
      </div>
      {deleting && (
        <Dialog title="Delete keyword set" onClose={() => setDeleting(null)}>
          <p>Delete “{deleting.name}”? Tenders matched only by this set will no longer be tracked.</p>
          <div className="actions end">
            <button className="secondary" onClick={() => setDeleting(null)}>Keep it</button>
            <button className="danger" disabled={remove.isPending} onClick={() => remove.mutate(deleting._id, { onSuccess: () => setDeleting(null) })}>Delete</button>
          </div>
        </Dialog>
      )}
      {open && (
        <Dialog title={form._id ? 'Edit keyword set' : 'New keyword set'} onClose={() => setOpen(false)}>
          <form onSubmit={submit} className="stack">
            <label>Name<input required maxLength={100} value={form.name} onChange={(e) => edit({ name: e.target.value })} autoFocus /></label>
            <label>Keywords, one per line<textarea required rows={6} value={form.include} onChange={(e) => edit({ include: e.target.value })} /></label>
            <label>Words to exclude<textarea rows={3} value={form.exclude} onChange={(e) => edit({ exclude: e.target.value })} /></label>
            <fieldset><legend>Websites (none ticked means all)</legend>
              {meta.data?.sites.map((s: any) => (
                <label key={s.key} className="check"><input type="checkbox" checked={form.siteKeys.includes(s.key)}
                  onChange={(e) => edit({ siteKeys: e.target.checked ? [...form.siteKeys, s.key] : form.siteKeys.filter((k) => k !== s.key) })} />{s.name}</label>
              ))}
            </fieldset>
            <label className="check"><input type="checkbox" checked={form.enabled} onChange={(e) => edit({ enabled: e.target.checked })} />Switched on</label>
            <Problem error={preview.error ?? save.error} />
            <div className="actions end">
              <button type="button" className="secondary" disabled={!split(form.include).length || preview.isPending} onClick={() => preview.mutate()}>{preview.isPending ? 'Checking…' : 'Try it'}</button>
              <button type="submit" disabled={save.isPending}>Save keywords</button>
            </div>
          </form>
          {preview.data && (
            <section className="preview">
              <h3>{preview.data.matched} tenders would match</h3>
              <p className="quiet">Checks work name, department, category and notice number of every stored tender, including closed ones.</p>
              <p className="tags">{Object.entries(preview.data.totals).map(([word, n]) => <span key={word}><mark>{word}</mark> {String(n)}</span>)}</p>
              <ul className="notes">{preview.data.samples.map((s: any) => <li key={s._id}><Link to={`/tenders/${s._id}`}>{s.title}</Link><span>{s.keyword} in {s.field}</span></li>)}</ul>
            </section>
          )}
        </Dialog>
      )}
    </>
  );
}
