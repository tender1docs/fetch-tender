import { when } from './format';

const LIST_FIELDS: Record<string, string> = {
  title: 'Work name', department: 'Department', category: 'Category', noticeNumber: 'Notice number',
  'website list': 'Website list', estimatedValueRaw: 'Estimated value', publishedAt: 'Published', bidStartAt: 'Bidding opens', closingAt: 'Bidding closes',
};

function Value({ value, date }: { value: unknown; date: boolean }) {
  if (value === null || value === undefined || value === '') return <em>empty</em>;
  const text = date ? when(String(value)) : String(value);
  if (text.length <= 160) return <span className="value">{text}</span>;
  return <details><summary>{text.slice(0, 100)}…</summary><span className="value">{text}</span></details>;
}

function Change({ field, from, to }: { field: string; from: unknown; to: unknown }) {
  if (field.startsWith('document: ')) {
    // For files the stored values only identify the two versions, so they are not shown.
    const what = from === null ? 'New file' : to === null ? 'File removed from the website' : 'File replaced';
    return <li><strong>{what}</strong><p>{field.slice(10)}</p></li>;
  }
  const date = field.endsWith('At');
  return (
    <li>
      <strong>{LIST_FIELDS[field] ?? field.replace(/^details: /, '')}</strong>
      <p>Was: <Value value={from} date={date} /></p>
      <p>Now: <Value value={to} date={date} /></p>
    </li>
  );
}

export function ChangeHistory({ changes }: { changes: any[] }) {
  return (
    <section className="changes">
      <h2>Changes on the website</h2>
      {changes.map((c) => (
        <div key={c._id}>
          <p className="quiet">Noticed {when(c.detectedAt)}</p>
          <ul>{c.fields.map((f: any, i: number) => <Change key={i} {...f} />)}</ul>
        </div>
      ))}
    </section>
  );
}
