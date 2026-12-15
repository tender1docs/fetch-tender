import { useMutation } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { api } from './api';
import { rupees, when } from './format';
import { Problem, toast } from './ui';

export const RESULT_LABELS: Record<string, string> = { won: 'We won', lost: 'We lost', awarded: 'Awarded to someone', cancelled: 'Cancelled' };

/** The websites put results behind a captcha, so the team records them here. */
export function ResultPanel({ id, result, site, onSaved }: { id: string; result?: any; site?: { baseUrl: string }; onSaved: () => void }) {
  const [open, setOpen] = useState(false);
  const save = useMutation({
    mutationFn: (body: object) => api(`/tenders/${id}/result`, { method: 'PUT', body }),
    onSuccess: (_data, body) => { setOpen(false); onSaved(); toast((body as any)?.outcome ? 'Result saved' : 'Result removed — tracking again'); },
  });
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = Object.fromEntries(new FormData(event.currentTarget)) as Record<string, string>;
    save.mutate({ outcome: form.outcome, winner: form.winner, note: form.note, amount: form.amount ? Number(form.amount) : null });
  }

  return (
    <section>
      <h2>Result</h2>
      {result && !open && (
        <>
          <p><strong>{RESULT_LABELS[result.outcome]}</strong></p>
          {result.winner && <p>Winner: {result.winner}</p>}
          {result.amount && <p>Amount: {rupees(result.amount)}</p>}
          {result.note && <p>{result.note}</p>}
          <p className="quiet">{result.by}, {when(result.at)}. This tender is no longer checked.</p>
          <div className="actions">
            <button className="secondary" onClick={() => setOpen(true)}>Edit</button>
            <button className="link" onClick={() => save.mutate({ outcome: null })} disabled={save.isPending}>Remove and track again</button>
          </div>
        </>
      )}
      {!result && !open && (
        <>
          <p className="quiet">No result yet. The website asks for a captcha to show results, so look it up there and record it here.</p>
          <div className="actions">
            <button onClick={() => setOpen(true)}>Record result</button>
            {site && <a href={site.baseUrl} target="_blank" rel="noreferrer noopener">Open website</a>}
          </div>
        </>
      )}
      {open && (
        <form onSubmit={submit} className="stack">
          <label>Outcome<select name="outcome" required defaultValue={result?.outcome ?? ''}>
            <option value="" disabled>Choose one</option>
            {Object.entries(RESULT_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select></label>
          <label>Winner (optional)<input name="winner" maxLength={300} defaultValue={result?.winner ?? ''} /></label>
          <label>Amount in rupees (optional)<input name="amount" type="number" min="1" step="any" defaultValue={result?.amount ?? ''} /></label>
          <label>Note (optional)<textarea name="note" rows={2} maxLength={2000} defaultValue={result?.note ?? ''} /></label>
          <div className="actions">
            <button disabled={save.isPending}>Save result</button>
            <button type="button" className="secondary" onClick={() => setOpen(false)}>Cancel</button>
          </div>
        </form>
      )}
      <Problem error={save.error} />
    </section>
  );
}
