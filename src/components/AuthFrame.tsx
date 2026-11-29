import type { ReactNode } from 'react'
import { LogoMark } from './LogoMark'
import { ThemeSwitch } from './ThemeSwitch'

function Brand() {
  return (
    <span className="flex items-center gap-2">
      <LogoMark size={22} />
      <span className="text-[15px] font-semibold tracking-tight">houston</span>
    </span>
  )
}

/** The sign-in panel's drawing: the mark's dish as tonal linework, large, cropped off the top right. */
function PanelArt() {
  return (
    <svg viewBox="0 0 800 1000" preserveAspectRatio="xMaxYMin slice" className="auth-art absolute inset-0 size-full" aria-hidden="true">
      <g transform="translate(130 30) scale(1.3)" strokeLinejoin="round" strokeLinecap="round">
        <path className="auth-art-fill" vectorEffect="non-scaling-stroke" strokeWidth={1.5} d="M78 190C42 286 92 394 188 430C254 454 326 436 374 392L118 136C100 152 86 170 78 190Z" />
        <path className="auth-art-faint" fill="none" vectorEffect="non-scaling-stroke" strokeWidth={1.25} d="M124 210C106 272 136 338 196 362C236 378 280 371 313 349L144 180C135 189 128 199 124 210Z" />
        <path className="auth-art-fill" vectorEffect="non-scaling-stroke" strokeWidth={1.5} d="M226 296L300 222L316 238L242 312ZM210 410H306L344 470H172Z" />
        <circle className="auth-art-signal" vectorEffect="non-scaling-stroke" strokeWidth={1.5} cx="318" cy="216" r="26" />
        <path className="auth-art-arcs" fill="none" strokeWidth={6} d="M360 146C386 160 404 182 410 210M378 76C428 98 464 142 474 196" />
      </g>
    </svg>
  )
}

/** The pages outside the shell. `split` (sign-in): the form on the left, a panel in the rail's tones on the
    right that folds away below lg. Otherwise one panel on the canvas with the brand in its header. */
export function AuthFrame({ children, split = false }: { children: ReactNode; split?: boolean }) {
  if (split)
    return (
      <div className="grid min-h-full bg-base-100 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.05fr)]">
        <div className="flex min-w-0 flex-col px-5 py-3 sm:px-8">
          <header className="flex h-11 items-center justify-between">
            <Brand />
            <ThemeSwitch />
          </header>
          <main className="flex flex-1 items-center justify-center py-8">
            <div className="w-full max-w-xs">{children}</div>
          </main>
        </div>
        <aside className="auth-panel relative m-2 hidden flex-col justify-end overflow-hidden p-10 lg:flex">
          <PanelArt />
          <p className="relative mb-2 text-4xl font-semibold tracking-tight">houston</p>
          <p className="rail-muted relative max-w-sm text-base text-pretty">Logs, traces and metrics from your Workers: searched, tailed and alerted on.</p>
        </aside>
      </div>
    )
  return (
    <div className="flex min-h-full items-center justify-center bg-base-200 p-4">
      <div className="panel w-full max-w-sm">
        <header className="flex h-11 items-center justify-between border-b border-base-300 px-4">
          <Brand />
          <ThemeSwitch />
        </header>
        <main className="p-5">{children}</main>
      </div>
    </div>
  )
}
