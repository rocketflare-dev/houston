import { useEffect, useState } from 'react'
import type { AdminUser } from '../../shared/types'
import { PageHeader } from '../components/PageChrome'
import { api, errorText } from '../lib/api'
import { useSession } from '../store/session'

const when = (ms: number | null) => (ms ? new Date(ms).toISOString().slice(0, 16).replace('T', ' ') : '—')

export function AdminUsers() {
  const me = useSession((s) => s.user)
  const [users, setUsers] = useState<AdminUser[]>([])
  const [email, setEmail] = useState('')
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null)

  const load = () => api<{ users: AdminUser[] }>('/admin/users').then((r) => setUsers(r.users))
  useEffect(() => {
    void load()
  }, [])

  async function act(fn: () => Promise<unknown>) {
    setNote(null)
    try {
      await fn()
      await load()
      await useSession.getState().load()
    } catch (e) {
      setNote({ ok: false, text: errorText(e) })
    }
  }

  const invite = (e: React.FormEvent) => {
    e.preventDefault()
    const to = email
    let sent = false
    void act(async () => {
      sent = (await api<{ sent: boolean }>('/admin/users', { body: { email: to } })).sent
      setEmail('')
    }).then(() => setNote((n) => (n && !n.ok ? n : { ok: sent, text: sent ? `Invited ${to}.` : `Added ${to}, but no email was sent (disabled, or email isn’t set up).` })))
  }

  return (
    <>
      <PageHeader title="Users">
        <form onSubmit={invite} className="flex items-center gap-2">
          <input type="email" className="input input-sm w-56" placeholder="email@example.com" value={email} onChange={(e) => setEmail(e.target.value)} required />
          <button type="submit" className="btn btn-primary btn-sm">
            Invite
          </button>
        </form>
      </PageHeader>
      <div className="flex flex-col gap-3 p-4">
        {note && (
          <p className={note.ok ? 'text-success' : 'text-error'} role={note.ok ? 'status' : 'alert'}>
            {note.text}
          </p>
        )}
        <div className="panel overflow-x-auto">
          <table className="table-dense">
            <thead>
              <tr>
                <th scope="col">Email</th>
                <th scope="col">Role</th>
                <th scope="col">Status</th>
                <th scope="col">Created</th>
                <th scope="col">Last seen</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {users.map((u) => (
                <tr key={u.id} className={u.disabledAt ? 'text-muted' : undefined}>
                  <td className="font-mono">
                    {u.email}
                    {u.id === me?.id && <span className="text-muted"> (you)</span>}
                  </td>
                  <td>{u.isAdmin ? 'Admin' : 'Member'}</td>
                  <td>{u.disabledAt ? `Disabled ${when(u.disabledAt)}` : 'Active'}</td>
                  <td className="whitespace-nowrap font-mono">{when(u.createdAt)}</td>
                  <td className="whitespace-nowrap font-mono">{when(u.lastSeenAt)}</td>
                  <td className="whitespace-nowrap text-end">
                    <button type="button" className="btn btn-ghost btn-xs" onClick={() => act(() => api(`/admin/users/${u.id}/admin`, { body: { admin: !u.isAdmin } }))}>
                      {u.isAdmin ? 'Remove admin' : 'Make admin'}
                    </button>
                    {u.disabledAt ? (
                      <button type="button" className="btn btn-ghost btn-xs" onClick={() => act(() => api(`/admin/users/${u.id}/enable`, { body: {} }))}>
                        Enable
                      </button>
                    ) : (
                      <button type="button" className="btn btn-ghost btn-xs" onClick={() => act(() => api(`/admin/users/${u.id}/disable`, { body: {} }))}>
                        Disable
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn btn-ghost btn-xs text-error"
                      onClick={() => confirm(`Delete ${u.email}?`) && act(() => api(`/admin/users/${u.id}`, { method: 'DELETE' }))}
                    >
                      Delete
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </>
  )
}
