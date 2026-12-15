import { useIsFetching, useIsMutating, useQuery, useQueryClient } from '@tanstack/react-query';
import { lazy, Suspense, useEffect, useRef, useState, type ComponentType, type FormEvent } from 'react';
import { Link, NavLink, Route, Routes, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { when } from './format';
import { Icon } from './icons';
import { api, ApiError } from './api';
import { Notifications, useDesktopAlerts, useNotifications } from './pages/Notifications';
import { TenderList } from './pages/TenderList';

// Pages other than the tender list are loaded when first opened, so the first screen appears sooner.
const page = <K extends string>(load: () => Promise<Record<K, ComponentType>>, name: K) => lazy(async () => ({ default: (await load())[name] }));
const Activity = page(() => import('./pages/Activity'), 'Activity');
const Dashboard = page(() => import('./pages/Dashboard'), 'Dashboard');
const Keywords = page(() => import('./pages/Keywords'), 'Keywords');
const Sites = page(() => import('./pages/Sites'), 'Sites');
const Settings = page(() => import('./pages/Settings'), 'Settings');
const TenderPage = page(() => import('./pages/TenderPage'), 'TenderPage');
const Users = page(() => import('./pages/Users'), 'Users');
import { Loading, Problem, Spinner, Splash, Toasts } from './ui';

const kindFor = (path: string) => path === '/' ? 'tenders' : path === '/dashboard' ? 'dashboard' : path.startsWith('/tenders/') ? 'detail'
  : path === '/notifications' ? 'notices' : path === '/settings' ? 'form' : path === '/keywords' || path === '/sites' ? 'cards' : 'page';

export interface User { id: string; email: string; name: string; role: 'admin' | 'member' }

/** Thin bar at the very top while anything is loading or saving, so no action ever feels dead. Appears only if the wait lasts a moment. */
function TopProgress() {
  const active = useIsFetching() + useIsMutating() > 0;
  const [show, setShow] = useState(false);
  useEffect(() => {
    if (!active) { setShow(false); return; }
    const timer = setTimeout(() => setShow(true), 150);
    return () => clearTimeout(timer);
  }, [active]);
  return show ? <div className="top-progress" aria-hidden="true"><i /></div> : null;
}

export function App() {
  const client = useQueryClient();
  const { pathname } = useLocation();
  const [narrow, setNarrow] = useState(false);
  // "Not signed in" is an answer (null), not a failure. A failed query is retried when the window
  // regains focus, which would rebuild the sign-in form and wipe what the person had typed.
  const me = useQuery({
    queryKey: ['me'],
    queryFn: () => api<{ user: User }>('/auth/me').then((r) => r.user, (error) => {
      if (error instanceof ApiError && error.status === 401) return null;
      throw error;
    }),
    staleTime: Infinity,
    refetchOnWindowFocus: false,
  });

  useEffect(() => {
    const onSignedOut = () => client.setQueryData(['me'], null);
    window.addEventListener('signed-out', onSignedOut);
    return () => window.removeEventListener('signed-out', onSignedOut);
  }, [client]);

  if (me.isPending) return <Splash />;
  // A full reload after signing in (as on sign-out): the first page then loads exactly as a refresh does.
  if (!me.data) return <SignIn onDone={() => window.location.reload()} />;
  const admin = me.data.role === 'admin';

  async function signOut() {
    await api('/auth/logout', { method: 'POST' });
    client.clear();
    window.location.assign('/');
  }

  return (
    <div className={`shell ${narrow ? 'narrow-side' : ''}`}>
      <TopProgress />
      <Toasts />
      <header className="side">
        <div className="brand-row">
          <Link viewTransition to="/" className="brand">Fetch Tenders</Link>
          <button className="icon-button" onClick={() => setNarrow(!narrow)} aria-label={narrow ? 'Widen the menu' : 'Narrow the menu'}><Icon name={narrow ? 'expand' : 'collapse'} /></button>
        </div>
        <nav aria-label="Main">
          <NavLink viewTransition to="/dashboard" title="Dashboard"><Icon name="chart" /><span>Dashboard</span></NavLink>
          <NavLink viewTransition to="/" end title="Tenders"><Icon name="tenders" /><span>Tenders</span></NavLink>
          {admin && <>
            <p>Admin</p>
            <NavLink viewTransition to="/keywords" title="Keywords"><Icon name="keywords" /><span>Keywords</span></NavLink>
            <NavLink viewTransition to="/sites" title="Websites"><Icon name="sites" /><span>Websites</span></NavLink>
            <NavLink viewTransition to="/activity" title="Activity"><Icon name="activity" /><span>Activity</span></NavLink>
            <NavLink viewTransition to="/settings" title="Settings"><Icon name="chart" /><span>Settings</span></NavLink>
            <NavLink viewTransition to="/users" title="People"><Icon name="people" /><span>People</span></NavLink>
          </>}
        </nav>
        <div className="who">
          <span><strong>{me.data.name || me.data.email}</strong><small>{admin ? 'Administrator' : 'Member'}</small></span>
          <button onClick={signOut} title="Sign out"><Icon name="signOut" /><span>Sign out</span></button>
        </div>
      </header>
      <div className="body">
      <TopBar />
      <main>
        <div key={pathname} className="page-enter">
        <Suspense fallback={<Loading kind={kindFor(pathname)} />}>
        <Routes>
          <Route path="/" element={<TenderList />} />
          <Route path="/dashboard" element={<Dashboard />} />
          <Route path="/tenders/:id" element={<TenderPage />} />
          <Route path="/notifications" element={<Notifications />} />
          {admin && <>
            <Route path="/keywords" element={<Keywords />} />
            <Route path="/sites" element={<Sites />} />
            <Route path="/activity" element={<Activity />} />
            <Route path="/settings" element={<Settings />} />
            <Route path="/users" element={<Users />} />
          </>}
          <Route path="*" element={<p>That page does not exist. <Link to="/">Go to tenders</Link></p>} />
        </Routes>
        </Suspense>
        </div>
      </main>
      </div>
    </div>
  );
}

function TopBar() {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const [params] = useSearchParams();
  const [text, setText] = useState(params.get('q') ?? '');
  const [theme, setTheme] = useState(document.documentElement.dataset.theme ?? 'light');
  const meta = useQuery({ queryKey: ['meta'], queryFn: () => api('/meta') });
  useEffect(() => { if (pathname === '/') setText(params.get('q') ?? ''); }, [pathname, params]);
  useDesktopAlerts();
  // A stopped worker cannot send its own warning, so every page asks whether it is alive.
  const health = useQuery({ queryKey: ['health'], queryFn: () => fetch('/api/health').then((r) => r.json()), refetchInterval: 60_000 });
  const unread: number = useNotifications().data?.unread ?? 0;
  const searchBox = useRef<HTMLInputElement>(null);
  // Press / anywhere to jump to search.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement;
      if (e.key !== '/' || e.metaKey || e.ctrlKey || el.closest('input, textarea, select, [contenteditable], dialog')) return;
      e.preventDefault();
      searchBox.current?.focus();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  function search(event: FormEvent) {
    event.preventDefault();
    const next = new URLSearchParams(pathname === '/' ? params : undefined);
    text.trim() ? next.set('q', text.trim()) : next.delete('q');
    next.delete('page');
    navigate(`/?${next}`);
  }
  function flip() {
    const next = theme === 'dark' ? 'light' : 'dark';
    const root = document.documentElement;
    root.classList.add('theming');
    setTimeout(() => root.classList.remove('theming'), 400);
    root.dataset.theme = next;
    localStorage.setItem('theme', next);
    setTheme(next);
  }
  return (
    <div className="topbar">
      <form onSubmit={search} role="search">
        <Icon name="search" />
        <input ref={searchBox} type="search" aria-label="Search tenders" placeholder="Search tenders, then press Enter" value={text} onChange={(e) => setText(e.target.value)} />
        <kbd aria-hidden="true">/</kbd>
      </form>
      {health.data?.scheduler === 'down' && <p className="problem" role="alert">Scheduler not running: nothing is being fetched.</p>}
      {meta.data?.lastFetchedAt && <p>Last fetched {when(meta.data.lastFetchedAt)}</p>}
      <Link to="/notifications" className="bell" aria-label={unread ? `Notifications, ${unread} unread` : 'Notifications'} title="Notifications">
        <Icon name="bell" />{unread > 0 && <b>{unread > 99 ? '99+' : unread}</b>}
      </Link>
      <button className="icon-button" onClick={flip} aria-label={theme === 'dark' ? 'Use light colours' : 'Use dark colours'}><Icon name={theme === 'dark' ? 'moon' : 'sun'} /></button>
    </div>
  );
}

function SignIn({ onDone }: { onDone: () => void }) {
  const [error, setError] = useState<unknown>();
  const [busy, setBusy] = useState(false);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError(undefined);
    try {
      await api('/auth/login', { method: 'POST', body: Object.fromEntries(new FormData(event.currentTarget)) });
      onDone();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }
  return (
    <main className="signin">
      <h1>Fetch Tenders</h1>
      <p className="quiet">Sign in to see the tenders that match your keywords.</p>
      <form onSubmit={submit} className="stack">
        <label>Email or username<input name="email" type="text" autoComplete="username" autoCapitalize="none" spellCheck={false} required autoFocus /></label>
        <label>Password<input name="password" type="password" autoComplete="current-password" required /></label>
        <Problem error={error} />
        <button disabled={busy}>{busy && <Spinner />}{busy ? 'Signing in…' : 'Sign in'}</button>
      </form>
    </main>
  );
}
