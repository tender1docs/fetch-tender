import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState, type FormEvent } from 'react';
import { api } from '../api';
import { PageHeader, Problem, Loading } from '../ui';

interface Form {
  aiMonthlyBudgetRupees: string;
  aiDailyBudgetRupees: string;
  aiSortingOn: boolean;
  aiReadingOn: boolean;
  aiSortPerRun: string;
  aiReadPerRun: string;
  usdPerMillionInput: string;
  usdPerMillionOutput: string;
  rupeesPerUsd: string;
  clearFilesDaysAfterClose: string;
  clearFilesEnabled: boolean;
  deleteTendersEnabled: boolean;
  deleteTendersMonthsAfterClose: string;
}

export function Settings() {
  const client = useQueryClient();
  const query = useQuery({ queryKey: ['settings'], queryFn: () => api<any>('/admin/settings') });
  const [form, setForm] = useState<Form | null>(null);
  useEffect(() => {
    if (query.data && !form) {
      const d = query.data;
      setForm({
        aiSortingOn: d.aiSortingOn, aiReadingOn: d.aiReadingOn, aiSortPerRun: String(d.aiSortPerRun), aiReadPerRun: String(d.aiReadPerRun),
        aiMonthlyBudgetRupees: String(d.aiMonthlyBudgetRupees), aiDailyBudgetRupees: String(d.aiDailyBudgetRupees), usdPerMillionInput: String(d.usdPerMillionInput),
        usdPerMillionOutput: String(d.usdPerMillionOutput), rupeesPerUsd: String(d.rupeesPerUsd),
        clearFilesDaysAfterClose: String(d.clearFilesDaysAfterClose), clearFilesEnabled: d.clearFilesEnabled,
        deleteTendersEnabled: d.deleteTendersEnabled, deleteTendersMonthsAfterClose: String(d.deleteTendersMonthsAfterClose),
      });
    }
  }, [query.data, form]);
  const save = useMutation({
    mutationFn: (body: object) => api('/admin/settings', { method: 'PUT', body }),
    onSuccess: () => { setForm(null); client.invalidateQueries({ queryKey: ['settings'] }); },
  });

  if (query.isPending || !form) return <><PageHeader title="Settings" about="" /><Problem error={query.error} />{query.isPending && <Loading kind="form" />}</>;
  const set = (name: keyof Form) => (e: { target: { value: string } }) => setForm({ ...form, [name]: e.target.value });
  const budget = Number(form.aiMonthlyBudgetRupees) || 0;
  const spent = query.data.spentThisMonth as number;
  const used = budget ? Math.min(100, Math.round((spent / budget) * 100)) : 0;
  const dailyBudget = Number(form.aiDailyBudgetRupees) || 0;
  const spentToday = (query.data.spentToday as number) ?? 0;
  const usedToday = dailyBudget ? Math.min(100, Math.round((spentToday / dailyBudget) * 100)) : 0;

  function submit(event: FormEvent) {
    event.preventDefault();
    save.mutate({
      aiSortingOn: form!.aiSortingOn, aiReadingOn: form!.aiReadingOn, aiSortPerRun: Number(form!.aiSortPerRun), aiReadPerRun: Number(form!.aiReadPerRun),
      aiMonthlyBudgetRupees: Number(form!.aiMonthlyBudgetRupees), aiDailyBudgetRupees: Number(form!.aiDailyBudgetRupees), usdPerMillionInput: Number(form!.usdPerMillionInput),
      usdPerMillionOutput: Number(form!.usdPerMillionOutput), rupeesPerUsd: Number(form!.rupeesPerUsd),
      clearFilesDaysAfterClose: Number(form!.clearFilesDaysAfterClose), clearFilesEnabled: form!.clearFilesEnabled,
      deleteTendersEnabled: form!.deleteTendersEnabled, deleteTendersMonthsAfterClose: Number(form!.deleteTendersMonthsAfterClose),
    });
  }

  return (
    <>
      <PageHeader title="Settings" about="How much the AI may spend, and how long files are kept. Changes take effect on the next run." />
      <form onSubmit={submit} className="stack">
        <section className="card">
          <h2>AI</h2>
          <p className="quiet">The AI runs only when its switch is on and the budget is above zero. It stops once this month's spending reaches the budget.</p>
          <div className="budget" aria-label={`Spent ${spent} of ${budget} rupees this month`}>
            <div><strong>₹{spent.toLocaleString('en-IN')}</strong> spent this month</div>
            <div className="bar"><i style={{ width: `${used}%` }} /></div>
            <small>{budget ? `of ₹${budget.toLocaleString('en-IN')} budget (${used}%)` : 'No budget set, so the AI is off'}</small>
          </div>
          <div className="budget" aria-label={`Spent ${spentToday} of ${dailyBudget} rupees today`}>
            <div><strong>₹{spentToday.toLocaleString('en-IN')}</strong> spent today</div>
            <div className="bar"><i style={{ width: `${usedToday}%` }} /></div>
            <small>{dailyBudget ? `of ₹${dailyBudget.toLocaleString('en-IN')} daily cap (${usedToday}%)` : 'No daily cap: the monthly budget can be spent all at once'}</small>
          </div>
          {(form.aiSortingOn || form.aiReadingOn) && !budget && <p className="problem">The AI stays off until the budget is above zero.</p>}
          <div className="pair">
            <label className="check"><input type="checkbox" checked={form.aiSortingOn} onChange={(e) => setForm({ ...form, aiSortingOn: e.target.checked })} />AI decides which tenders are relevant</label>
            <label className="check"><input type="checkbox" checked={form.aiReadingOn} onChange={(e) => setForm({ ...form, aiReadingOn: e.target.checked })} />AI reads the documents of relevant tenders</label>
          </div>
          <div className="pair">
            <label>Most tenders to sort per website in one run<input type="number" min="1" step="1" value={form.aiSortPerRun} onChange={set('aiSortPerRun')} /></label>
            <label>Most tenders to read per website in one run<input type="number" min="1" step="1" value={form.aiReadPerRun} onChange={set('aiReadPerRun')} /></label>
          </div>
          <div className="pair">
            <label>Monthly budget, in rupees<input type="number" min="0" step="1" value={form.aiMonthlyBudgetRupees} onChange={set('aiMonthlyBudgetRupees')} /></label>
            <label>Daily cap, in rupees (0 = none)<input type="number" min="0" step="1" value={form.aiDailyBudgetRupees} onChange={set('aiDailyBudgetRupees')} /></label>
          </div>
          <div className="pair">
            <label>Price per million input tokens (US$)<input type="number" min="0" step="0.01" value={form.usdPerMillionInput} onChange={set('usdPerMillionInput')} /></label>
            <label>Price per million output tokens (US$)<input type="number" min="0" step="0.01" value={form.usdPerMillionOutput} onChange={set('usdPerMillionOutput')} /></label>
            <label>Rupees per US dollar<input type="number" min="0" step="0.01" value={form.rupeesPerUsd} onChange={set('rupeesPerUsd')} /></label>
          </div>
        </section>
        <section className="card">
          <h2>Downloaded files</h2>
          <p className="quiet">Files for tenders you marked Interested or Bid submitted are kept forever. Other files are cleared after the tender closes.</p>
          <label className="check"><input type="checkbox" checked={form.clearFilesEnabled} onChange={(e) => setForm({ ...form, clearFilesEnabled: e.target.checked })} />Clear files after tenders close (copies on this computer are deleted for good; Drive copies go to the Drive bin)</label>
          <label>Clear other files this many days after closing<input type="number" min="0" max="3650" step="1" value={form.clearFilesDaysAfterClose} onChange={set('clearFilesDaysAfterClose')} /></label>
        </section>
        <section className="card">
          <h2>Old tenders</h2>
          <p className="quiet">Deletes closed tenders completely: their details, files, AI readings and change history. Tenders that matched your keywords, shortlisted tenders, and those marked Interested or Bid submitted, are always kept. A backup is made every night before this runs.</p>
          <label className="check"><input type="checkbox" checked={form.deleteTendersEnabled} onChange={(e) => setForm({ ...form, deleteTendersEnabled: e.target.checked })} />Delete old closed tenders (this cannot be undone except from a backup)</label>
          <label>Delete this many months after closing<input type="number" min="1" max="120" step="1" value={form.deleteTendersMonthsAfterClose} onChange={set('deleteTendersMonthsAfterClose')} /></label>
        </section>
        <Problem error={save.error} />
        <div><button disabled={save.isPending}>{save.isPending ? 'Saving…' : 'Save settings'}</button></div>
      </form>
    </>
  );
}
