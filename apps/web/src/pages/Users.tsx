import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import type { User } from '../App';
import { api } from '../api';
import { Dialog, Loading, PageHeader, Problem } from '../ui';

export function Users() {
  const client = useQueryClient();
  const myId = client.getQueryData<User>(['me'])?.id;
  const users = useQuery({ queryKey: ['users'], queryFn: () => api<any[]>('/admin/users') });
  const refresh = () => client.invalidateQueries({ queryKey: ['users'] });
  const change = useMutation({ mutationFn: ({ id, body }: { id: string; body: object }) => api(`/admin/users/${id}`, { method: 'PATCH', body }), onSuccess: refresh });
  const [adding, setAdding] = useState(false);

  return (
    <>
      <PageHeader title="People" about="Who can sign in, and what they can do. Members view tenders and record decisions. Admins also change settings.">
        <button onClick={() => setAdding(true)}>Add person</button>
      </PageHeader>
      {users.isPending && <Loading kind="table" />}
      <Problem error={users.error ?? change.error} />
      {users.data && (
        <div className="card flush scroll">
          <table className="people">
            <thead><tr><th>Person</th><th>Role</th><th>Access</th><th><span className="sr-only">Actions</span></th></tr></thead>
            <tbody>{users.data.map((u) => {
              const me = u._id === myId;
              return (
                <tr key={u._id}>
                  <td>
                    <div className="person">
                      <span className="avatar" aria-hidden="true">{(u.name || u.email)[0].toUpperCase()}</span>
                      <div><strong>{u.name || u.email}{me && <em>You</em>}</strong>{u.name && <small>{u.email}</small>}</div>
                    </div>
                  </td>
                  <td>
                    <select aria-label={`Role of ${u.email}`} value={u.role} disabled={me} onChange={(e) => change.mutate({ id: u._id, body: { role: e.target.value } })}>
                      <option value="member">Member</option><option value="admin">Admin</option>
                    </select>
                  </td>
                  <td><span className={`health ${u.enabled ? 'ok' : 'off'}`}>{u.enabled ? 'Active' : 'Turned off'}</span></td>
                  <td className="end">{!me && (
                    <button className={u.enabled ? 'danger' : 'secondary'} onClick={() => change.mutate({ id: u._id, body: { enabled: !u.enabled } })}>{u.enabled ? 'Turn off access' : 'Turn on access'}</button>
                  )}</td>
                </tr>
              );
            })}</tbody>
          </table>
        </div>
      )}
      {adding && <AddPerson onClose={() => setAdding(false)} onSaved={() => { refresh(); setAdding(false); }} />}
    </>
  );
}

function AddPerson({ onClose, onSaved }: { onClose: () => void; onSaved: () => void }) {
  const add = useMutation({ mutationFn: (body: object) => api('/admin/users', { method: 'POST', body }), onSuccess: onSaved });
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    add.mutate(Object.fromEntries(new FormData(event.currentTarget)));
  }
  return (
    <Dialog title="Add a person" onClose={onClose}>
      <form onSubmit={submit} className="stack">
        <label>Email<input name="email" type="email" required autoComplete="off" autoFocus /></label>
        <label>Name<input name="name" autoComplete="off" /></label>
        <label>Role<select name="role"><option value="member">Member: view and decide</option><option value="admin">Admin: also change settings</option></select></label>
        <label>Starting password, 10 characters or more<input name="password" type="password" minLength={10} required autoComplete="new-password" /></label>
        <Problem error={add.error} />
        <div className="actions end"><button type="button" className="secondary" onClick={onClose}>Cancel</button><button disabled={add.isPending}>Add person</button></div>
      </form>
    </Dialog>
  );
}
