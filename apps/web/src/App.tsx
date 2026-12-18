import { useIsFetching, useIsMutating, useQuery, useQueryClient } from '@tanstack/react-query';
import { lazy, Suspense, useEffect, useRef, useState, type ComponentType, type FormEvent } from 'react';
import { Link, NavLink, Route, Routes, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { when, ago } from './format';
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
import { Loading, Problem, Spinner, Splash, Toasts, toast } from './ui';

// The MyHE launcher this app signs in through; the top bar and the sign-in screen link back to its dashboard.
const MYHE_URL = 'https://myhe.in/dashboard';
// Admin-only pages live under the Admin dropdown in the top bar.
const ADMIN_LINKS = [['/keywords', 'Keywords'], ['/sites', 'Websites'], ['/activity', 'Activity'], ['/settings', 'Settings'], ['/users', 'People']] as const;

const kindFor = (path: string) => path === '/' || path === '/shortlisted' ? 'tenders' : path === '/dashboard' ? 'dashboard' : path.startsWith('/tenders/') ? 'detail'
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
  const [expired, setExpired] = useState(false);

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
    const onSignedOut = () => { client.setQueryData(['me'], null); setExpired(true); };
    window.addEventListener('signed-out', onSignedOut);
    return () => window.removeEventListener('signed-out', onSignedOut);
  }, [client]);

  if (me.isPending) return <Splash />;
  // A full reload after signing in (as on sign-out): the first page then loads exactly as a refresh does.
  if (!me.data) return <SignIn expired={expired} onDone={() => window.location.reload()} />;
  const admin = me.data.role === 'admin';

  async function signOut() {
    await api('/auth/logout', { method: 'POST' });
    client.clear();
    window.location.assign('/');
  }

  return (
    <div className="shell">
      <TopProgress />
      <Toasts />
      <header className="appbar">
        <TopBar user={me.data} admin={admin} onSignOut={signOut} />
        <div className="railbar">
          <nav className="nav-tabs" aria-label="Main">
            <NavLink viewTransition to="/dashboard" className="nav-tab"><Icon name="chart" /><span>Dashboard</span></NavLink>
            <NavLink viewTransition to="/" end className="nav-tab"><Icon name="tenders" /><span>Tenders</span></NavLink>
            <NavLink viewTransition to="/shortlisted" className="nav-tab"><Icon name="star" /><span>Shortlisted</span></NavLink>
            {admin && <AdminMenu />}
          </nav>
        </div>
      </header>
      <main>
        <div key={pathname} className="page-enter">
        <Suspense fallback={<Loading kind={kindFor(pathname)} />}>
        <Routes>
          <Route path="/" element={<TenderList />} />
          <Route path="/shortlisted" element={<TenderList shortlistedOnly />} />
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
  );
}

/** The Admin dropdown in the top bar: one button that opens the admin-only pages. */
function AdminMenu() {
  const { pathname } = useLocation();
  const [open, setOpen] = useState(false);
  const active = ADMIN_LINKS.some(([to]) => pathname === to);
  useEffect(() => { setOpen(false); }, [pathname]);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);
  return (
    <div className="admin-tab">
      <button type="button" className={`nav-tab ${active ? 'active' : ''}`} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        <span>Admin</span><Icon name="down" />
      </button>
      {open && (
        <>
          <div className="menu-scrim" aria-hidden="true" onClick={() => setOpen(false)} />
          <div className="admin-menu" role="menu">
            {ADMIN_LINKS.map(([to, label]) => (
              <NavLink key={to} role="menuitem" className="admin-item" to={to} onClick={() => setOpen(false)}>{label}</NavLink>
            ))}
          </div>
        </>
      )}
    </div>
  );
}

function TopBar({ user, admin, onSignOut }: { user: User; admin: boolean; onSignOut: () => void }) {
  const client = useQueryClient();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const [params] = useSearchParams();
  const [text, setText] = useState(params.get('q') ?? '');
  const [refreshing, setRefreshing] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const meta = useQuery({ queryKey: ['meta'], queryFn: () => api('/meta'), refetchInterval: 60_000 });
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

  useEffect(() => {
    if (!menuOpen) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setMenuOpen(false); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [menuOpen]);

  function search(event: FormEvent) {
    event.preventDefault();
    const next = new URLSearchParams(pathname === '/' ? params : undefined);
    text.trim() ? next.set('q', text.trim()) : next.delete('q');
    next.delete('page');
    navigate(`/?${next}`);
  }
  // Admin "hard refresh": drop every cached answer and refetch, so the whole app shows the latest data now.
  async function refresh() {
    setRefreshing(true);
    try { await client.invalidateQueries(); toast('Refreshed the latest data'); }
    finally { setRefreshing(false); }
  }
  const label = (user.name || user.email).trim();
  const initials = (label.split(/\s+/).map((w) => w[0]).slice(0, 2).join('') || label.slice(0, 2)).toUpperCase();

  return (
    <div className="topbar">
      <Link viewTransition to="/" className="brand">Fetch Tenders</Link>
      <form onSubmit={search} role="search">
        <Icon name="search" />
        <input ref={searchBox} type="search" aria-label="Search tenders" placeholder="Search tenders, then press Enter" value={text} onChange={(e) => setText(e.target.value)} />
        <kbd aria-hidden="true">/</kbd>
      </form>
      {health.data?.scheduler === 'down' && <p className="problem" role="alert">Scheduler not running: nothing is being fetched.</p>}
      <div className="right">
        {meta.data?.lastFetchedAt && <p>Last fetched {when(meta.data.lastFetchedAt)} <b className="ago" title={when(meta.data.lastFetchedAt)}>{ago(meta.data.lastFetchedAt)}</b></p>}
        <a className="to-myhe" href={MYHE_URL} title="Back to myHE"><Icon name="back" /><span>Back to myHE</span></a>
        <Link to="/notifications" className="bell" aria-label={unread ? `Notifications, ${unread} unread` : 'Notifications'} title="Notifications">
          <Icon name="bell" />{unread > 0 && <b>{unread > 99 ? '99+' : unread}</b>}
        </Link>
        {admin && (
          <button className="icon-button" onClick={refresh} disabled={refreshing} aria-label="Refresh the data" title="Refresh the data">
            {refreshing ? <Spinner /> : <Icon name="refresh" />}
          </button>
        )}
        <span className="divider" aria-hidden="true" />
        <div className="profile">
          <button className="profile-btn" onClick={() => setMenuOpen((v) => !v)} aria-haspopup="menu" aria-expanded={menuOpen} aria-label="Account menu">
            <span className="avatar" aria-hidden="true">{initials}</span>
            <span className="who-name">{label}</span>
            <Icon name="down" />
          </button>
          {menuOpen && (
            <>
              <div className="menu-scrim" aria-hidden="true" onClick={() => setMenuOpen(false)} />
              <div className="profile-menu" role="menu">
                <div className="head">
                  <strong>{label}</strong>
                  <small>{user.email}</small>
                  <span className="role-tag">{admin ? 'Administrator' : 'Member'}</span>
                </div>
                <button type="button" role="menuitem" className="danger" onClick={() => { setMenuOpen(false); onSignOut(); }}>
                  <Icon name="signOut" />Sign out
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

/** Shown when there is no session: a signed-in myHE user re-enters through myHE (SSO). When a live session
 *  expires mid-use the heading says so. Staff with a local password can still sign in under the fold. */
function SignIn({ onDone, expired }: { onDone: () => void; expired?: boolean }) {
  const [error, setError] = useState<unknown>();
  const [busy, setBusy] = useState(false);
  const [staff, setStaff] = useState(false);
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
      <div className="signin-card">
        <span className="signin-mark" aria-hidden="true">FT</span>
        <h1>{expired ? 'Session expired' : 'Fetch Tenders'}</h1>
        <p>{expired
          ? 'Your myHE session has ended. Sign in again through myHE to pick up where you left off.'
          : 'Fetch Tenders is part of myHE. Sign in through myHE to see the tenders that match your keywords.'}</p>
        <a className="signin-myhe" href={MYHE_URL}><Icon name="back" />Sign in with myHE</a>
        <button type="button" className="signin-more" aria-expanded={staff} onClick={() => setStaff((v) => !v)}>
          {staff ? 'Hide staff sign-in' : 'Staff sign-in'}
        </button>
        {staff && (
          <form onSubmit={submit} className="stack">
            <label>Email or username<input name="email" type="text" autoComplete="username" autoCapitalize="none" spellCheck={false} required autoFocus /></label>
            <label>Password<input name="password" type="password" autoComplete="current-password" required /></label>
            <Problem error={error} />
            <button className="secondary" disabled={busy}>{busy && <Spinner />}{busy ? 'Signing in…' : 'Sign in'}</button>
          </form>
        )}
      </div>
    </main>
  );
}
