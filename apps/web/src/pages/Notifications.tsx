import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { api } from '../api';
import { when } from '../format';
import { Icon } from '../icons';
import { Loading, PageHeader, Problem } from '../ui';

const KINDS: Record<string, string> = { new: 'New tender', changed: 'Changed', removed: 'Removed from list', result: 'Result', missed: 'Missed', ai: 'AI problem', system: 'System problem', closing: 'Closing soon' };

/** One shared copy, checked every minute, for the bell, this page and the desktop alerts. */
export const useNotifications = () => useQuery({
  queryKey: ['notifications'], queryFn: () => api('/notifications'), refetchInterval: 60_000, refetchIntervalInBackground: true,
});

const dayOf = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' });
const dayName = new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', weekday: 'long', day: 'numeric', month: 'long' });
const clock = new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', hour: 'numeric', minute: '2-digit' });

/** Newest first, under "Today", "Yesterday" or the date. */
function byDay(items: any[], now = new Date()) {
  const today = dayOf.format(now);
  const yesterday = dayOf.format(new Date(now.getTime() - 86_400_000));
  const days = new Map<string, any[]>();
  for (const item of items) {
    const date = new Date(item.createdAt);
    const key = dayOf.format(date);
    const label = key === today ? 'Today' : key === yesterday ? 'Yesterday' : dayName.format(date);
    days.set(label, [...(days.get(label) ?? []), item]);
  }
  return [...days];
}

const supported = typeof window !== 'undefined' && 'Notification' in window;

/** Pops up what arrives while the dashboard is open, if the person has allowed it. */
export function useDesktopAlerts() {
  const { data } = useNotifications();
  const navigate = useNavigate();
  const seen = useRef<Set<string>>(null);
  useEffect(() => {
    if (!data) return;
    // What was already there when the page opened is not popped up.
    if (!seen.current) { seen.current = new Set(data.items.map((n: any) => n._id)); return; }
    const arrived = data.items.filter((n: any) => !n.read && !seen.current!.has(n._id));
    for (const n of data.items) seen.current.add(n._id);
    if (!supported || Notification.permission !== 'granted' || !arrived.length) return;
    const show = (title: string, body: string, to: string, tag: string) => {
      const popup = new Notification(title, { body, tag });
      popup.onclick = () => { window.focus(); navigate(to); popup.close(); };
    };
    if (arrived.length > 3) show(`${arrived.length} tender updates`, 'Open Fetch Tenders to see them.', '/notifications', 'many');
    else for (const n of arrived) show(`${KINDS[n.kind]}: ${n.title}`, n.detail, n.tenderId ? `/tenders/${n.tenderId}` : '/activity', n._id);
  }, [data, navigate]);
}

export function Notifications() {
  const client = useQueryClient();
  const query = useNotifications();
  const read = useMutation({
    mutationFn: (id?: string) => api('/notifications/read', { method: 'POST', body: id ? { id } : {} }),
    onSuccess: () => client.invalidateQueries({ queryKey: ['notifications'] }),
  });
  const [permission, setPermission] = useState(supported ? Notification.permission : 'unsupported');
  const [unreadOnly, setUnreadOnly] = useState(false);
  const all: any[] = query.data?.items ?? [];
  const items = unreadOnly ? all.filter((n) => !n.read) : all;
  // Problems and closing warnings are pinned above the tender updates so a failing fetch or an
  // imminent deadline is never buried under new tenders.
  const needsAttention = (n: any) => n.kind === 'system' || n.kind === 'ai' || n.kind === 'closing';
  const problems = items.filter(needsAttention);
  const tenderItems = items.filter((n) => !needsAttention(n));
  const row = (n: any) => (
    <li key={n._id} className={n.read ? '' : 'unread'}>
      <span className={`notice-kind ${n.kind}`}>{KINDS[n.kind]}</span>
      <Link to={n.tenderId ? `/tenders/${n.tenderId}` : '/activity'} onClick={() => !n.read && read.mutate(n._id)}>
        <strong>{n.title}</strong><span>{n.detail}</span>
      </Link>
      <time dateTime={n.createdAt} title={when(n.createdAt)}>{clock.format(new Date(n.createdAt))}</time>
    </li>
  );

  return (
    <>
      <PageHeader title="Notifications" about="New relevant tenders, changes to tracked tenders and results. The newest 100 are shown.">
        <div className="actions">
          {permission === 'default' && <button className="secondary" onClick={() => Notification.requestPermission().then(setPermission)}>Turn on desktop alerts</button>}
          <button disabled={!query.data?.unread || read.isPending} onClick={() => read.mutate(undefined)}>Mark all as read</button>
        </div>
      </PageHeader>
      {permission === 'granted' && <p className="quiet">Desktop alerts are on. They appear while the dashboard is open in your browser.</p>}
      {permission === 'denied' && <p className="quiet">Your browser is blocking desktop alerts. Allow notifications for this page in the browser settings.</p>}
      <Problem error={query.error ?? read.error} />
      {query.isPending && <Loading kind="notices" />}
      {all.length > 0 && (
        <div className="tabs segmented notice-filter" role="group" aria-label="Show">
          <button aria-pressed={!unreadOnly} onClick={() => setUnreadOnly(false)}>All</button>
          <button aria-pressed={unreadOnly} onClick={() => setUnreadOnly(true)}>Unread ({query.data.unread})</button>
        </div>
      )}
      {query.data && !items.length && (
        <div className="empty">
          <Icon name="bell" />
          <h2>{all.length ? 'You have read everything' : 'No notifications yet'}</h2>
          <p>{all.length ? 'New ones appear here as the daily fetch finds them.' : 'They appear after a fetch finds a relevant tender or a change to one.'}</p>
        </div>
      )}
      {problems.length > 0 && (
        <section className="notice-day">
          <h2>Needs attention</h2>
          <ul className="card flush notices">{problems.map(row)}</ul>
        </section>
      )}
      {byDay(tenderItems).map(([day, rows]) => (
        <section key={day} className="notice-day">
          <h2>{day}</h2>
          <ul className="card flush notices">{rows.map(row)}</ul>
        </section>
      ))}
    </>
  );
}
