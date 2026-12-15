import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, useLocation, useParams } from 'react-router-dom';
import { api } from '../api';
import { ChangeHistory } from '../changes';
import { rupees, STATUS_LABELS, timeLeft, when } from '../format';
import { Icon } from '../icons';
import { ResultPanel } from '../result';
import { AiValue, Claim, KINDS } from '../source';
import { Loading, Problem, Spinner, copyText, toast } from '../ui';

const AI_FACTS: [string, string][] = [
  ['tenderDocumentFee', 'Tender document fee'], ['bidSecurity', 'Bid security (EMD)'], ['transactionFee', 'Transaction fee'],
  ['performanceSecurity', 'Performance security'], ['estimatedValue', 'Estimated value'], ['periodOfCompletion', 'Time to complete'],
  ['bidValidity', 'Bid validity'], ['bidStartDate', 'Bidding opens'], ['preBidMeetingDate', 'Pre-bid meeting'],
  ['bidClosingDate', 'Bidding closes'], ['bidOpeningDate', 'Bids opened'], ['jointVenture', 'Joint ventures'], ['contact', 'Contact'],
];
const fileType = (name = '') => /\.([a-z0-9]{1,4})$/i.exec(name)?.[1]?.toUpperCase() ?? 'FILE';
const TOPICS: [string, string][] = [
  ['penalty', 'Penalties'], ['forfeiture', 'Forfeiture'], ['deposit', 'Deposits'], ['samples', 'Samples'], ['quality', 'Quality'],
  ['delivery', 'Delivery'], ['payment', 'Payment'], ['extension', 'Extensions'], ['cancellation', 'Cancellation'], ['other', 'Other terms'],
];
/** Postponements, corrigenda and the last change, from the tender's change history. */
function Tracking({ changes, updatedAt }: { changes: any[]; updatedAt?: string }) {
  const fields = changes.flatMap((c) => c.fields.map((f: any) => ({ ...f, at: c.detectedAt })));
  const postponed = fields.filter((f) => f.field === 'closingAt' && f.from && f.to && new Date(f.to) > new Date(f.from));
  const files = fields.filter((f) => f.field.startsWith('document: '));
  return (
    <dl className="track-facts">
      <div><dt>Postponement</dt><dd>{postponed.length
        ? <ul>{postponed.map((f, i) => <li key={i}>{when(f.from)} → <strong>{when(f.to)}</strong><small>seen {when(f.at)}</small></li>)}</ul>
        : <span className="quiet">None seen</span>}</dd></div>
      <div><dt>Corrigendum</dt><dd>{files.length
        ? <ul>{files.map((f, i) => <li key={i}>{f.from === null ? 'New file' : f.to === null ? 'File removed' : 'File replaced'}: {f.field.slice(10)}<small>seen {when(f.at)}</small></li>)}</ul>
        : <span className="quiet">None seen</span>}</dd></div>
      <div><dt>Last updated</dt><dd>{updatedAt ? when(updatedAt) : <span className="quiet">No changes seen</span>}</dd></div>
    </dl>
  );
}

export function TenderPage() {
  const { id } = useParams();
  const client = useQueryClient();
  const query = useQuery({ queryKey: ['tender', id], queryFn: () => api(`/tenders/${id}`) });
  const refresh = () => { for (const key of [['tender', id], ['tenders'], ['notifications']]) client.invalidateQueries({ queryKey: key }); };
  const setStatus = useMutation({ mutationFn: (status: string) => api(`/tenders/${id}/status`, { method: 'PUT', body: { status } }), onSuccess: () => { refresh(); toast('Decision saved'); } });
  const shortlist = useMutation({ mutationFn: (on: boolean) => api(`/tenders/${id}/shortlist`, { method: 'PUT', body: { shortlisted: on } }), onSuccess: (_d, on) => { refresh(); toast(on ? 'Shortlisted — tracking changes' : 'Removed from shortlist'); } });
  const addNote = useMutation({ mutationFn: (text: string) => api(`/tenders/${id}/notes`, { method: 'POST', body: { text } }), onSuccess: refresh });
  const [note, setNote] = useState('');
  const [tab, setTab] = useState<string>((useLocation().state as { tab?: string } | null)?.tab ?? 'overview');
  const [captchaError, setCaptchaError] = useState('');
  const [downloading, setDownloading] = useState(false);
  const autoFetchTried = useRef('');

  // Files behind a security code are fetched by the computer itself: opening this tab starts the fetch,
  // and the code is read by the solver on the server. Nobody is ever asked to type it.
  useEffect(() => {
    if (query.isPending || query.error || tab !== 'files') return;
    if (query.data.site?.connectorId !== 'gepnic' || query.data.documents?.length) return;
    if (autoFetchTried.current === String(id)) return;
    autoFetchTried.current = String(id);
    void fetchFilesAutomatically();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, query.data, id]);

  if (query.isPending) return <Loading kind="detail" />;
  if (query.error) return <Problem error={query.error} />;
  const { tender, site, officialUrl, documents, extraction, status, changes } = query.data;
  const facts = tender.details?.facts;
  const ai = extraction?.result;
  const left = timeLeft(tender.closingAt);

  // A website amount of zero means it was left blank, so the documents' figure is shown instead.
  const money = (f: any) => (f && f.amount !== 0 ? (f.amount ? rupees(f.amount) : f.raw) : null);
  const websiteFacts: [string, string | null | undefined][] = [
    ['Estimated value', rupees(tender.estimatedValue ?? facts?.estimatedValue?.amount)],
    ['Bid security (EMD)', money(facts?.bidSecurity)],
    ['Bid security by schedule', facts?.bidSecuritySchedules?.map((s: any) => `${s.schedule}: ${s.amount ? rupees(s.amount) : s.raw}`).join('; ')],
    ['Tender fee', money(facts?.tenderFee)],
    ['Transaction fee', money(facts?.transactionFee)],
    ['Time to complete', facts?.periodOfCompletionMonths ? `${facts.periodOfCompletionMonths} ${Number(facts.periodOfCompletionMonths) === 1 ? 'month' : 'months'}` : null],
    ['Bid validity', facts?.bidValidityDays ? `${facts.bidValidityDays} days` : null],
    ['Bidding opens', facts?.bidStartAt || tender.bidStartAt ? when(facts?.bidStartAt ?? tender.bidStartAt) : null],
    ['Pre-bid meeting', facts?.preBidAt ? when(facts.preBidAt) : null],
    ['Bidding closes', when(tender.closingAt)],
    ['Tender type', facts?.tenderType], ['Type of work', facts?.typeOfWork], ['Form of contract', facts?.formOfContract],
    ['Officer inviting bids', facts?.officer], ['Phone', facts?.contact], ['Email', facts?.email],
  ];

  function submitNote(event: FormEvent) {
    event.preventDefault();
    if (note.trim()) addNote.mutate(note, { onSuccess: () => { setNote(''); toast('Note saved'); } });
  }

  // Some websites hand over a file only after a security code is read from a picture. The server reads
  // the picture itself and sends back its guess with a signed code holding the website session; the guess
  // goes straight back, with a fresh picture when one is refused. No typing is ever asked for.
  async function fetchFilesAutomatically() {
    setCaptchaError('');
    setDownloading(true);
    try {
      let next = await api(`/tenders/${id}/documents/captcha`, { method: 'POST', body: {} });
      for (let tries = 0; next.solved && tries < 5; tries++) {
        const result = await api(`/tenders/${id}/documents/download`, { method: 'POST', body: { captcha: next.solved, code: next.code } })
          .catch((error) => ({ ok: false, error: (error as Error).message }));
        if (result.ok) {
          refresh();
          return;
        }
        if (tries < 4) next = await api(`/tenders/${id}/documents/captcha`, { method: 'POST', body: {} });
      }
      setCaptchaError('Files could not be fetched yet; they will be fetched automatically.');
    } catch {
      setCaptchaError('Files could not be fetched yet; they will be fetched automatically.');
    } finally {
      setDownloading(false);
    }
  }

  // The few facts a team needs first. The website wins; the AI's reading only fills gaps, and says so.
  const keyFact = (label: string, fromSite: string | null | undefined, aiKey?: string) => {
    const fromAi = aiKey ? ai?.[aiKey] : null;
    return (
      <div key={label}>
        <dt>{label}</dt>
        <dd>{fromSite && fromSite !== 'Not disclosed' && fromSite !== 'Not stated' ? fromSite : fromAi
          ? <><AiValue fact={fromAi} check={ai.checks[aiKey!]} where={extraction.locations?.[aiKey!]} /><small>From documents</small></>
          : <span className="quiet">{fromSite ?? 'Not found'}</span>}</dd>
      </div>
    );
  };
  const kept = (items: any[] | undefined) => (items ?? []).filter((x) => !x.dismissed).length;
  const tabs: [string, string][] = [
    ['overview', 'Overview'],
    ['eligibility', ai ? `Eligibility (${kept(ai.eligibility)})` : 'Eligibility'],
    ...(ai?.contractTerms?.length ? [['terms', `Contract terms (${kept(ai.contractTerms)})`] as [string, string]] : []),
    ['files', `Documents (${documents.length})`],
    ['details', 'All details'],
    ...(changes.length ? [['changes', `Changes (${changes.length})`] as [string, string]] : []),
  ];

  return (
    <>
      <Link to="/" className="back"><Icon name="back" />Back to tenders</Link>
      <header className="tender-head">
        <div className="head-text">
          <h1>{tender.title}</h1>
          <p>{tender.department}</p>
          <dl className="meta">
            <div><dt>Website</dt><dd>{site?.name}</dd></div>
            <div><dt>Tender ID</dt><dd>{tender.externalId}<button type="button" className="link copy-btn" aria-label="Copy tender ID"
              onClick={async () => { if (await copyText(tender.externalId)) toast('Tender ID copied'); }}>Copy</button></dd></div>
            <div><dt>Notice number</dt><dd>{tender.noticeNumber || 'Not stated'}</dd></div>
            {tender.category && <div><dt>Category</dt><dd>{tender.category}</dd></div>}
          </dl>
          {officialUrl && (
            <p><a className="button-link" href={officialUrl} target="_blank" rel="noreferrer">
              <Icon name="external" /> Visit official site
            </a></p>
          )}
        </div>
        <div className={`countdown ${left.urgency}`}>
          <p><strong>{left.count}</strong> {left.unit}</p>
          <p>Closes {when(tender.closingAt)}</p>
          {status.shortlisted
            ? <small>{status.result ? 'Result recorded, so checks have stopped.' : 'Shortlisted: checked daily until a result is recorded.'} {tender.checkedAt
              ? `Last checked ${when(tender.checkedAt)}.${changes.length ? '' : ' No changes seen.'}`
              : 'Not fully checked yet.'}</small>
            : <small>Not tracked. Shortlist it to check for postponements and corrigenda.</small>}
        </div>
      </header>

      {tender.missingSince && <p className="alert">This tender left the website's list on {when(tender.missingSince)}, before its closing date. It may be cancelled, so check the website.</p>}

      <div className="tabs underline tender-tabs" role="group" aria-label="Sections">
        {tabs.map(([key, label]) => <button key={key} aria-pressed={tab === key} onClick={() => setTab(key)}>{label}</button>)}
      </div>

      <div className="columns">
        <div className="main-column">
          {tab === 'overview' && (
            <>
              <dl className="facts">
                {keyFact('Bid security (EMD)', money(facts?.bidSecurity), 'bidSecurity')}
                {keyFact('Estimated value', rupees(tender.estimatedValue ?? facts?.estimatedValue?.amount), 'estimatedValue')}
                {keyFact('Tender fee', money(facts?.tenderFee), 'tenderDocumentFee')}
                {keyFact('Time to complete', facts?.periodOfCompletionMonths ? `${facts.periodOfCompletionMonths} ${Number(facts.periodOfCompletionMonths) === 1 ? 'month' : 'months'}` : null, 'periodOfCompletion')}
                {keyFact('Bidding opens', facts?.bidStartAt || tender.bidStartAt ? when(facts?.bidStartAt ?? tender.bidStartAt) : null, 'bidStartDate')}
                {keyFact('Bidding closes', when(tender.closingAt))}
              </dl>
              {changes.length > 0 && <p className="alert">This tender changed on the website. <button className="link" onClick={() => setTab('changes')}>See what changed</button></p>}
              {ai?.swing && <p className="alert">This reading found {ai.swing.after} conditions and terms, but the last one found {ai.swing.before}. Please check that nothing was missed.</p>}
              {ai?.conflicts?.length > 0 && (
                <details className="alert">
                  <summary>Please check: {ai.conflicts.length} possible {ai.conflicts.length === 1 ? 'difference' : 'differences'} between the sources</summary>
                  <p>Open the documents to confirm. The website dates are shown as current, because deadlines are often extended there.</p>
                  <ul>{ai.conflicts.map((c: string) => <li key={c}>{c}</li>)}</ul>
                </details>
              )}
              <section>
                <h2>At a glance</h2>
                {ai ? (
                  <>
                    {ai.summary && <p>{ai.summary}</p>}
                    <p className="quiet">Open “Source” to see the exact line it came from.</p>
                    <dl className="facts">
                      {([['Transaction fee', 'transactionFee'], ['Performance security', 'performanceSecurity'], ['Pre-bid meeting', 'preBidMeetingDate'], ['Bids open', 'bidOpeningDate'], ['Bid valid for', 'bidValidity'], ['Joint venture', 'jointVenture'], ['Contact', 'contact']] as [string, string][])
                        .filter(([, k]) => ai[k]).map(([label, k]) => <div key={k}><dt>{label}</dt><dd><AiValue fact={ai[k]} check={ai.checks[k]} where={extraction.locations?.[k]} /></dd></div>)}
                    </dl>
                    <p>{kept(ai.eligibility)} eligibility conditions, {kept(ai.contractTerms)} contract terms and {ai.requiredDocuments?.length ?? 0} documents to submit were found. See the tabs for the exact text.</p>
                  </>
                ) : <p className="quiet">Not read yet.</p>}
                {extraction?.outdated && <p className="problem">The tender changed after it was read. This may be out of date.</p>}
              </section>
              {tender.matches?.length > 0 && (
                <section>
                  <h2>Why it matched</h2>
                  <ul className="why">{tender.matches.map((m: any) => <li key={m.keywordSet + m.keyword}><mark>{m.keyword}</mark> {m.field === 'ai' ? 'judged related from the headline and department' : `found in ${m.field}`}</li>)}</ul>
                </section>
              )}
            </>
          )}

          {tab === 'eligibility' && (
            <>
          <section>
            <h2>Eligibility</h2>
            {!ai && <p className="quiet">{tender.documentsFetchedAt
              ? 'The documents are downloaded but have not been read yet.'
              : 'The documents have not been downloaded yet. This happens automatically for matching tenders.'}</p>}
            {ai && (
              <>
                {extraction.outdated && <p className="problem">The tender changed after it was read. This list may be out of date.</p>}
                {ai.coverage?.omitted?.length > 0 && <p className="problem">Not read: {ai.coverage.omitted.join(', ')}.</p>}
                {ai.coverage?.shortened?.length > 0 && <p className="quiet">Only the most relevant parts of these files were read: {ai.coverage.shortened.join(', ')}.</p>}
                {ai.eligibility.length === 0 && <p>No eligibility requirements were found. Read the documents to confirm.</p>}
                {KINDS.map(([type, heading]) => {
                  // The position in the full list is what the quote check is filed under.
                  const rows = ai.eligibility.map((e: any, i: number) => ({ ...e, i })).filter((e: any) => e.type === type);
                  return rows.length > 0 && (
                    <div key={type} className="kind-group">
                      <h3><span className={`kind ${type}`}>{heading}</span><small>{kept(rows)}</small></h3>
                      <ol className="requirements">
                        {rows.map((e: any) => <li key={e.i}><Claim unsure={e.unsure} also={e.also} text={e.requirement} file={e.file} quote={e.quote} check={ai.checks[`eligibility.${e.i}`]} where={extraction.locations?.[`eligibility.${e.i}`]} /></li>)}
                      </ol>
                    </div>
                  );
                })}
              </>
            )}
          </section>

            </>
          )}

          {tab === 'terms' && ai && (
            <section>
              <h2>Contract terms</h2>
              {extraction.outdated && <p className="problem">The tender changed after it was read. These terms may be out of date.</p>}
              {TOPICS.map(([topic, heading]) => {
                const rows = ai.contractTerms.map((c: any, i: number) => ({ ...c, i })).filter((c: any) => c.topic === topic);
                return rows.length > 0 && (
                  <div key={topic} className="kind-group">
                    <h3><span className="kind">{heading}</span><small>{kept(rows)}</small></h3>
                    <ol className="requirements">
                      {rows.map((c: any) => <li key={c.i}><Claim unsure={c.unsure} also={c.also} text={c.term} file={c.file} quote={c.quote} check={ai.checks[`contractTerms.${c.i}`]} where={extraction.locations?.[`contractTerms.${c.i}`]} /></li>)}
                    </ol>
                  </div>
                );
              })}
            </section>
          )}

          {tab === 'files' && (
            <>
              {ai?.requiredDocuments.length > 0 && <section><h2>Documents to submit</h2><ul className="to-submit">{ai.requiredDocuments.map((d: any, i: number) => typeof d === 'string'
                ? <li key={i}>{d}</li>
                : <li key={i}><Claim text={d.item} file={d.file} quote={d.quote} check={ai.checks[`requiredDocuments.${i}`]} where={extraction.locations?.[`requiredDocuments.${i}`]} /></li>)}</ul></section>}
              <section>
                <h2>Tender files</h2>
                {captchaError && <p className="problem" role="alert">{captchaError}</p>}
                {!documents.length && downloading && <p className="loader-line" role="status"><Spinner />Fetching files from the website…</p>}
                {!documents.length && !downloading && !captchaError && <p className="quiet">No files yet.</p>}
                <ul className="files">
                  {documents.map((d: any) => (
                    <li key={d._id}>
                      <b aria-hidden="true">{fileType(d.fileName)}</b>
                      <div>
                        {d.clearedAt ? <strong>{d.fileName}</strong> : <a href={`/api/documents/${d._id}/download`}>{d.fileName}</a>}
                        <span>{Math.max(1, Math.round(d.sizeBytes / 1024)).toLocaleString('en-IN')} KB{d.needsOcr ? ', scanned' : ''}{d.error ? ', text could not be read' : ''}{d.removedAt ? `, removed from the website ${when(d.removedAt)}${d.clearedAt ? '' : ' (our saved copy)'}` : ''}{d.clearedAt ? `, our copy was cleared ${when(d.clearedAt)}` : ''}</span>
                      </div>
                    </li>
                  ))}
                </ul>
                {site && <p><a href={officialUrl ?? site.baseUrl} target="_blank" rel="noreferrer noopener">Open the tender website</a></p>}
              </section>
            </>
          )}

          {tab === 'details' && (
            <>
          {ai && (
            <section>
              <h2>What the documents say</h2>
              <dl>
                {AI_FACTS.map(([key, label]) => (
                  <div key={key}><dt>{label}</dt><dd>{ai[key]
                    ? <AiValue fact={ai[key]} check={ai.checks[key]} where={extraction.locations?.[key]} />
                    : <span className="quiet">Not found</span>}</dd></div>
                ))}
              </dl>
            </section>
          )}

          <section>
            <h2>What the website says</h2>
            {!facts && <p className="quiet">The tender page has not been fetched yet.</p>}
            <dl>{websiteFacts.filter(([, v]) => v).map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
            {facts?.requiredDocuments?.length > 0 && <><h3>Documents the website asks for</h3><ul>{facts.requiredDocuments.map((d: any, i: number) => <li key={i}>{d.name} ({d.type})</li>)}</ul></>}
          </section>
            </>
          )}

          {tab === 'changes' && <ChangeHistory changes={changes} />}
        </div>

        <aside>
          <section className="tracking">
            <h2>Tracking</h2>
            <button className={`shortlist wide ${status.shortlisted ? 'on' : ''}`} aria-pressed={!!status.shortlisted}
              onClick={() => shortlist.mutate(!status.shortlisted)} disabled={shortlist.isPending}>
              {shortlist.isPending && <Spinner />}{status.shortlisted ? '★ Shortlisted (click to remove)' : '☆ Shortlist this tender'}
            </button>
            <Problem error={shortlist.error} />
            <Tracking changes={changes} updatedAt={tender.contentChangedAt} />
          </section>
          <section>
            <h2>Team decision</h2>
            <div className="choices" role="group" aria-label="Team decision">
              {Object.entries(STATUS_LABELS).map(([value, label]) => (
                <button key={value} aria-pressed={status.status === value} onClick={() => setStatus.mutate(value)} disabled={setStatus.isPending}>{label}</button>
              ))}
            </div>
            <Problem error={setStatus.error} />
            <ul className="notes">{status.notes?.map((n: any) => <li key={n._id}><p>{n.text}</p><span>{n.by}, {when(n.at)}</span></li>)}</ul>
            <form onSubmit={submitNote} className="stack">
              <label>Add a note<textarea rows={3} maxLength={4000} value={note} onChange={(e) => setNote(e.target.value)} /></label>
              <button disabled={!note.trim() || addNote.isPending}>{addNote.isPending && <Spinner />}Save note</button>
              <Problem error={addNote.error} />
            </form>
          </section>
          {(tender.isMatch || status.shortlisted || status.result) && <ResultPanel id={id!} result={status.result} site={site} onSaved={refresh} />}
        </aside>
      </div>
    </>
  );
}
