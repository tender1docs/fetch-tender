import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';

export function Problem({ error }: { error: unknown }) {
  return error ? <p className="problem" role="alert">{(error as Error).message}</p> : null;
}
/** Small spinning ring for buttons and inline "working…" lines. */
export const Spinner = () => <span className="spinner" aria-hidden="true" />;

/** Numbers count up to their value instead of just appearing. */
export function CountUp({ value }: { value: number | undefined }) {
  const [shown, setShown] = useState(0);
  useEffect(() => {
    if (value === undefined) return;
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) { setShown(value); return; }
    const start = performance.now();
    let frame = 0;
    const tick = (now: number) => {
      const t = Math.min(1, (now - start) / 800);
      setShown(Math.round(value * (1 - (1 - t) ** 3)));
      if (t < 1) frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [value]);
  return <>{value === undefined ? '…' : shown.toLocaleString('en-IN')}</>;
}

/** Full-screen branded loader for the very first load. */
export const Splash = () => (
  <div className="splash" role="status" aria-busy="true">
    <div className="splash-mark"><span /><span /><span /><b /></div>
    <p>Loading Fetch Tenders</p>
    <div className="splash-bar"><i /></div>
  </div>
);

export type SkeletonKind = 'tenders' | 'dashboard' | 'detail' | 'cards' | 'table' | 'form' | 'notices' | 'lines' | 'page' | 'charts';

const sk = (cls = '', style?: CSSProperties) => <span className={`sk ${cls}`} style={style} />;
const many = (n: number, make: (i: number) => ReactNode) => Array.from({ length: n }, (_, i) => make(i));
const widths = ['62%', '78%', '54%', '70%', '46%', '66%'];

function tableRows(n: number, cols = 6) {
  return many(n, (i) => (
    <div className="sk-row" key={i} style={{ ['--i' as string]: i }}>
      {sk('sk-dot')}
      <div className="sk-grow">{sk('sk-line', { width: widths[i % 6] })}{sk('sk-line sm', { width: '34%' })}</div>
      {many(cols - 2, (c) => sk('sk-pill', { width: `${3 + ((i + c) % 3)}rem` }))}
    </div>
  ));
}
const statTiles = () => <div className="sk-stats">{many(4, (i) => <div className="sk-card" key={i} style={{ ['--i' as string]: i }}>{sk('sk-line sm', { width: '55%' })}{sk('sk-big')}{sk('sk-line sm', { width: '40%' })}</div>)}</div>;
const charts = () => (
  <div className="sk-charts"><div className="sk-card">{sk('sk-line', { width: '30%' })}<div className="sk-bars">{many(14, (i) => sk('sk-bar', { height: `${25 + ((i * 37) % 70)}%`, ['--i' as string]: i }))}</div></div>
          <div className="sk-card">{sk('sk-line', { width: '40%' })}<div className="sk-donut">{sk('sk-ring')}<div>{many(4, (i) => sk('sk-line sm', { width: `${90 - i * 12}%` }))}</div></div></div></div>
);
const headBlock = () => <div className="sk-head">{sk('sk-title')}{sk('sk-line sm', { width: '24rem', maxWidth: '70%' })}</div>;

/** Placeholder shaped like the page that is loading, so the screen does not jump when the data arrives. */
export const Loading = ({ label = 'Loading…', kind = 'lines' }: { label?: string; kind?: SkeletonKind }) => {
  let body: ReactNode;
  switch (kind) {
    case 'tenders':
      body = <>{headBlock()}{statTiles()}
        <div className="sk-card sk-filters">{many(4, (i) => <div key={i}>{sk('sk-line sm', { width: '4rem' })}{sk('sk-input')}</div>)}</div>
        <div className="sk-card sk-table">{many(1, () => <div className="sk-tabs" key="t">{sk('sk-pill', { width: '5rem' })}{sk('sk-pill', { width: '6rem' })}{sk('sk-pill', { width: '4rem' })}</div>)}{tableRows(8, 7)}</div></>;
      break;
    case 'dashboard':
      body = <>{headBlock()}{statTiles()}
        {charts()}</>;
      break;
    case 'charts':
      body = charts();
      break;
    case 'detail':
      body = <><div className="sk-card sk-detail-head">{sk('sk-pill', { width: '6rem' })}{sk('sk-title', { width: '80%' })}{sk('sk-line', { width: '55%' })}
          <div className="sk-meta">{many(5, (i) => <div key={i}>{sk('sk-line sm', { width: '3.5rem' })}{sk('sk-line', { width: '6rem' })}</div>)}</div></div>
        <div className="sk-cols"><div className="sk-stack">{many(3, (i) => <div className="sk-card" key={i} style={{ ['--i' as string]: i }}>{sk('sk-line', { width: '28%' })}{many(3, (j) => sk('sk-line sm', { width: `${95 - j * 14}%` }))}</div>)}</div>
          <div className="sk-stack">{many(2, (i) => <div className="sk-card" key={i}>{sk('sk-big', { width: '60%' })}{sk('sk-line sm', { width: '70%' })}</div>)}</div></div></>;
      break;
    case 'cards':
      body = <>{headBlock()}<div className="sk-grid">{many(4, (i) => <div className="sk-card" key={i} style={{ ['--i' as string]: i }}>{sk('sk-line', { width: '45%' })}{sk('sk-line sm', { width: '90%' })}{sk('sk-line sm', { width: '70%' })}<div className="sk-tabs">{sk('sk-pill', { width: '4rem' })}{sk('sk-pill', { width: '5rem' })}{sk('sk-pill', { width: '3rem' })}</div></div>)}</div></>;
      break;
    case 'table':
      body = <div className="sk-card sk-table">{tableRows(6, 5)}</div>;
      break;
    case 'form':
      body = <>{headBlock()}<div className="sk-card sk-form">{many(5, (i) => <div key={i}>{sk('sk-line sm', { width: '7rem' })}{sk('sk-input')}</div>)}{sk('sk-btn')}</div></>;
      break;
    case 'notices':
      body = <div className="sk-card sk-table">{many(6, (i) => <div className="sk-row" key={i} style={{ ['--i' as string]: i }}>{sk('sk-pill', { width: '5.5rem' })}<div className="sk-grow">{sk('sk-line', { width: widths[i % 6] })}{sk('sk-line sm', { width: '40%' })}</div>{sk('sk-line sm', { width: '4rem' })}</div>)}</div>;
      break;
    case 'page':
      body = <>{headBlock()}<div className="sk-card sk-table">{tableRows(5, 5)}</div></>;
      break;
    default:
      body = <div className="sk-stack">{many(3, (i) => sk('sk-line', { width: widths[i], height: '1rem' }))}</div>;
  }
  return (
    <div className="skeleton sk-wrap" role="status" aria-busy="true">
      <p className="sr-only">{label}</p>
      {body}
    </div>
  );
};

/** Says "done" out loud after actions like shortlisting, instead of the change just happening silently. */
export function toast(message: string) {
  window.dispatchEvent(new CustomEvent('tender-toast', { detail: message }));
}

export function Toasts() {
  const [items, setItems] = useState<{ id: number; text: string }[]>([]);
  useEffect(() => {
    const on = (event: Event) => {
      const id = Date.now() + Math.random();
      setItems((xs) => [...xs.slice(-3), { id, text: (event as CustomEvent<string>).detail }]);
      setTimeout(() => setItems((xs) => xs.filter((x) => x.id !== id)), 3500);
    };
    window.addEventListener('tender-toast', on);
    return () => window.removeEventListener('tender-toast', on);
  }, []);
  return <div className="toasts" aria-live="polite">{items.map((i) => <p key={i.id} className="toast">{i.text}</p>)}</div>;
}

/** Works on secure pages and on plain http addresses alike. */
export async function copyText(text: string): Promise<boolean> {
  try { await navigator.clipboard.writeText(text); return true; } catch { /* fall through */ }
  const area = document.createElement('textarea');
  area.value = text;
  area.style.cssText = 'position:fixed;opacity:0';
  document.body.appendChild(area);
  area.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } catch { ok = false; }
  area.remove();
  return ok;
}

/** Every settings page opens the same way: what it is, and its one main action. */
export function PageHeader({ title, about, children }: { title: string; about: string; children?: ReactNode }) {
  return (
    <header className="page-header">
      <div><h1>{title}</h1><p>{about}</p></div>
      {children}
    </header>
  );
}

/** Forms open on top of the page only when asked for. Escape and the close button both shut them. */
export function Dialog({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (!ref.current?.open) ref.current?.showModal();
    // Start in the first box, not on the close button.
    ref.current?.querySelector<HTMLElement>('.dialog-body :is(input, textarea, select)')?.focus();
  }, []);
  return (
    <dialog ref={ref} onClose={onClose} aria-label={title}>
      <div className="dialog-head">
        <h2>{title}</h2>
        <button type="button" className="icon-button" aria-label="Close" onClick={onClose}>✕</button>
      </div>
      <div className="dialog-body">{children}</div>
    </dialog>
  );
}
