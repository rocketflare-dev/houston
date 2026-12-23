// Home's side column: the latest deploys of every project, then dashboards and notebooks (`run` changes when the page
// refreshes).
import { eventsHref } from '../../../shared/events'
import { formatAgo, formatTime } from '../../../shared/format'
import { groupDeploys, shortVersion, type Deploy } from '../../../shared/home'
import { DEPLOY_EVENT } from '../../../shared/issues/view'
import { OVERVIEW_LAST } from '../../../shared/overview'
import { api, errorText } from '../../lib/api'
import { itemHref, type Lists } from '../../lib/dashboards'
import { useAsync, useSettled } from '../../lib/useAsync'
import { useSession } from '../../store/session'
import { ScopeBadge } from '../CubeItemList'
import { Icon } from '../Icon'
import { Card, HeaderLink, Note, Row } from './Card'

const RECENT = 5

const Ago = ({ at }: { at: number }) => <span className="text-muted font-mono text-[11px]">{formatAgo(at)}</span>

/** `first`: of its service; the ones under it are joined to it and don't repeat the name. */
function DeployRow({ d, project, first }: { d: Deploy; project: string; first: boolean }) {
  const status = d.failed ? 'failed' : 'succeeded'
  const version = d.version ? shortVersion(d.version) : first ? '' : 'no version'
  return (
    <Row
      href={eventsHref({ project: d.project, name: DEPLOY_EVENT, range: { last: OVERVIEW_LAST } })}
      title={`${[d.service, d.version].filter(Boolean).join(' ')}${d.env ? ` to ${d.env}` : ''}, ${project}: ${status} ${formatTime(d.at, { date: true, millis: false })}`}
      mark={<Icon name={d.failed ? 'xCircle' : 'check'} className={`size-4 flex-none ${d.failed ? 'tone-error' : 'tone-success'}`} strokeWidth={2} />}
      label={
        <>
          <span className={first ? '' : 'sr-only'}>{d.service} </span>
          <span className="font-mono text-[12px] font-normal">{version}</span>
        </>
      }
      note={[first && project, d.env].filter(Boolean).join(', ') || undefined}
      extra={
        <>
          <span className={d.failed ? 'tone-error text-[12px] font-medium' : 'sr-only'}>{status}</span>
          {d.count > 1 && <span className="text-[12px]">×{d.count}</span>}
          <Ago at={d.at} />
        </>
      }
    />
  )
}

/** `deploys`: null while they load, undefined when they couldn't be read (the page's note says why). */
export function Deploys({ deploys }: { deploys: Deploy[] | null | undefined }) {
  const projects = useSession((s) => s.projects)
  return (
    <Card title="Recent deploys" note="last 24 hours">
      {deploys === null ? (
        <Note>Loading…</Note>
      ) : deploys === undefined ? (
        <Note>Couldn’t look them up.</Note>
      ) : !deploys.length ? (
        <Note>
          None recorded. <code>houston deploy</code> records one.
        </Note>
      ) : (
        groupDeploys(deploys).map((g) => (
          <li key={JSON.stringify([g.project, g.service])}>
            <ul className="deploy-group">
              {g.deploys.map((d, i) => (
                <DeployRow key={[d.at, d.env, d.version, d.failed].join('|')} d={d} project={projects.find((p) => p.slug === d.project)?.name ?? d.project} first={i === 0} />
              ))}
            </ul>
          </li>
        ))
      )}
    </Card>
  )
}

export function Dashboards({ run }: { run: number }) {
  const r = useSettled(useAsync(`home|dashboards|${run}`, (signal) => api<Lists>('/dashboards', { signal })))
  const all = r?.data ? [...r.data.mine, ...r.data.others] : []
  const builtin = all.filter((d) => d.builtin)
  const recent = all.filter((d) => !d.builtin).sort((a, b) => b.updatedAt - a.updatedAt).slice(0, RECENT)
  return (
    <Card title="Dashboards" actions={<HeaderLink href="/dashboards">All dashboards</HeaderLink>}>
      {!r ? (
        <Note>Loading…</Note>
      ) : !r.data ? (
        <Note>{errorText(r.error)}</Note>
      ) : (
        <>
          {builtin.map((d) => (
            <Row key={d.id} href={itemHref('dashboards', d.id)} label={d.name} title={d.name} note={d.description} extra={<span className="badge badge-xs badge-primary badge-soft">Default</span>} />
          ))}
          {recent.map((d) => (
            <Row
              key={d.id}
              href={itemHref('dashboards', d.id)}
              label={d.name}
              title={d.name}
              extra={
                <>
                  <ScopeBadge item={d} />
                  <Ago at={d.updatedAt} />
                </>
              }
            />
          ))}
          {!recent.length && <Note>No dashboards of the team’s yet: start one from All dashboards.</Note>}
        </>
      )}
    </Card>
  )
}

export function Notebooks({ run }: { run: number }) {
  const r = useSettled(useAsync(`home|notebooks|${run}`, (signal) => api<Lists>('/notebooks', { signal })))
  const recent = r?.data ? [...r.data.mine, ...r.data.others].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, RECENT) : []
  return (
    <Card title="Notebooks" actions={<HeaderLink href="/notebooks">All notebooks</HeaderLink>}>
      {!r ? <Note>Loading…</Note> : r.error ? <Note>{errorText(r.error)}</Note> : null}
      {recent.map((n) => (
        <Row key={n.id} href={itemHref('notebooks', n.id)} label={n.name} title={n.name} extra={<Ago at={n.updatedAt} />} />
      ))}
      <Row href="/notebooks" label="New notebook" />
    </Card>
  )
}
