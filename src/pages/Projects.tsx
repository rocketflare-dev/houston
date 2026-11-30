import { useEffect, useState } from 'react'
import type { Project } from '../../shared/types'
import { PageHeader } from '../components/PageChrome'
import { api, errorText } from '../lib/api'
import { navigate, onLinkClick } from '../lib/router'
import { useSession } from '../store/session'

const date = (ms: number) => new Date(ms).toISOString().slice(0, 10)

/** Admin only (App.tsx). */
export function Projects() {
  const loadRefs = useSession((s) => s.loadProjects)
  const [projects, setProjects] = useState<Project[]>([])
  const [name, setName] = useState('')
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    api<{ projects: Project[] }>('/admin/projects').then((r) => setProjects(r.projects), (e) => setError(errorText(e)))
  }, [])

  async function create(e: React.FormEvent) {
    e.preventDefault()
    setError(null)
    try {
      const { project } = await api<{ project: Project }>('/admin/projects', { body: { name } })
      await loadRefs()
      navigate(`/settings/projects/${project.slug}`)
    } catch (err) {
      setError(errorText(err))
    }
  }

  return (
    <>
      <PageHeader title="Projects">
        <form onSubmit={create} className="flex items-center gap-2">
          <input className="input input-sm w-48" placeholder="New project name" value={name} onChange={(e) => setName(e.target.value)} required />
          <button type="submit" className="btn btn-primary btn-sm">
            Create
          </button>
        </form>
      </PageHeader>
      <div className="flex flex-col gap-3 p-4">
        {error && (
          <p className="text-error" role="alert">
            {error}
          </p>
        )}
        <div className="panel overflow-x-auto">
          <table className="table-dense">
            <thead>
              <tr>
                <th scope="col">Name</th>
                <th scope="col">Slug</th>
                <th scope="col">Created</th>
              </tr>
            </thead>
            <tbody>
              {projects.map((p) => (
                <tr key={p.id}>
                  <td>
                    <a href={`/settings/projects/${p.slug}`} onClick={onLinkClick} className="link link-hover link-primary">
                      {p.name}
                    </a>
                  </td>
                  <td className="font-mono">{p.slug}</td>
                  <td className="font-mono text-muted">{date(p.createdAt)}</td>
                </tr>
              ))}
              {!projects.length && (
                <tr>
                  <td colSpan={3} className="text-muted">
                    No projects yet.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
    </>
  )
}
