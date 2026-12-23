// Asks for a project: "All projects" is selected and the page works in one (components/ProjectScope.tsx).
import { ALL_PROJECTS } from '../../shared/project-scope'
import { onLinkClick } from '../lib/router'
import { useSession } from '../store/session'
import { PageTitle, useTimeControl } from './PageChrome'

/** `list`: the page is one issue or monitor, its link doesn't say whose, and this is the page that lists them. */
export function PickProject({ title, list, onPick }: { title: string; list?: string; onPick(slug: string): void }) {
  const projects = useSession((s) => s.projects)
  useTimeControl(null, () => {}, 'Pick a project first')
  return (
    <>
      <PageTitle>{title}</PageTitle>
      <section className="flex max-w-xl flex-col gap-3 p-4" aria-labelledby="pick-project">
        <div>
          <h2 id="pick-project" className="font-semibold">
            Pick a project
          </h2>
          <p className="text-muted mt-1">{list ? 'The link doesn’t say which project this page belongs to.' : 'All projects is selected, and this page shows one at a time.'}</p>
        </div>
        <ul className="panel flex flex-col p-1" aria-label="Projects">
          {projects.map((p) => (
            <li key={p.id}>
              <button type="button" className="btn btn-ghost btn-sm w-full justify-start gap-2 font-normal" onClick={() => onPick(p.slug)}>
                <span className="truncate font-medium">{p.name}</span>
                <span className="text-muted truncate font-mono text-[12px]">{p.slug}</span>
              </button>
            </li>
          ))}
        </ul>
        {list && (
          <a className="link self-start" href={`${list}?project=${ALL_PROJECTS}`} onClick={onLinkClick}>
            {title} of all projects
          </a>
        )}
      </section>
    </>
  )
}
