// Home's top: the question, its answer worked out from the overview, and the ask box. The band's
// colour comes with the answer's words.
import { homeQuestions, homeStatus } from '../../../shared/home'
import type { OverviewResponse } from '../../../shared/overview'
import { HomeAsk } from '../HomeAsk'
import { Icon } from '../Icon'
import { stateIcon } from './Card'

/** `overview`: null while it loads, undefined when it couldn't be read. */
export function StatusBand({ overview }: { overview: OverviewResponse | null | undefined }) {
  const { tone, cause, text } = homeStatus(overview)
  return (
    <section className="home-band" data-tone={tone} aria-label="Status">
      <div className="flex min-w-0 flex-col gap-1">
        <h2 className="home-question text-[13px]">Houston, do we have a problem?</h2>
        <p className="home-answer" role="status">
          <span className="home-mark flex-none" aria-hidden>
            <Icon name={stateIcon({ tone, cause })} className="size-full" strokeWidth={2} />
          </span>
          {text}
        </p>
      </div>
      <HomeAsk questions={homeQuestions(overview)} />
    </section>
  )
}
