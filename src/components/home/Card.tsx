// Home's panels: a titled box, holding a list of link rows (Card) or anything else (Panel), and the state icon.
import type { ReactNode } from 'react'
import type { HomeState } from '../../../shared/home'
import { onLinkClick } from '../../lib/router'
import type { IconName } from '../Icon'

/** One icon per cause, in the band and on the cards: the bell for monitors, the triangle for issues. */
export const stateIcon = ({ tone, cause }: HomeState): IconName => (cause === 'monitors' ? 'bellAlert' : cause === 'issues' ? 'warning' : tone === 'ok' ? 'check' : 'clock')

export function Panel({ title, note, actions, children }: { title: string; note?: string; actions?: ReactNode; children: ReactNode }) {
  return (
    <section className="panel flex min-w-0 flex-col" aria-label={title}>
      <header className="flex min-h-9 flex-wrap items-center gap-x-3 border-b border-base-300 px-3">
        <h2 className="text-[14px] font-semibold">{title}</h2>
        {note && <span className="text-muted text-[12px]">{note}</span>}
        <div className="ms-auto flex gap-3">{actions}</div>
      </header>
      {children}
    </section>
  )
}

export function Card({ children, ...panel }: { title: string; note?: string; actions?: ReactNode; children: ReactNode }) {
  return (
    <Panel {...panel}>
      <ul className="flex flex-col py-1">{children}</ul>
    </Panel>
  )
}

export function Row({ href, mark, label, title, note, extra }: { href: string; mark?: ReactNode; label: ReactNode; title?: string; note?: ReactNode; extra?: ReactNode }) {
  return (
    <li>
      <a href={href} onClick={onLinkClick} title={title} className="home-row flex min-w-0 items-center gap-2 px-3 py-1.5">
        {mark}
        <span className="min-w-0 truncate font-medium">{label}</span>
        {note && <span className="text-muted min-w-16 flex-1 basis-0 truncate text-[12px]">{note}</span>}
        {extra && <span className="ms-auto flex flex-none items-center gap-2">{extra}</span>}
      </a>
    </li>
  )
}

export const Note = ({ children }: { children: ReactNode }) => <li className="text-muted px-3 py-1.5 text-[12px]">{children}</li>

export const HeaderLink = ({ href, children }: { href: string; children: ReactNode }) => (
  <a href={href} onClick={onLinkClick} className="link link-hover text-[12px]">
    {children}
  </a>
)
