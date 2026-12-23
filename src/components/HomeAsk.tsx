// Home's ask box, in the status band: a question becomes a cross-project notebook named after it, opened with `?ask=`
// (the notebook page sends it once, then drops it from the URL). A suggested question only fills the field: asking makes a
// notebook and runs the model.
import { useLayoutEffect, useRef, useState } from 'react'
import { nameFromQuestion } from '../../shared/cube-items'
import { errorText } from '../lib/api'
import { createItem } from '../lib/dashboards'
import { useSlashFocus } from '../lib/explorer'
import { navigate } from '../lib/router'
import { Icon } from './Icon'

/** Only the first line of a wrapping list is shown (`.ask-chips`): keeps the rest out of reach of the keyboard too. */
function useOneLine(content: string) {
  const ref = useRef<HTMLUListElement>(null)
  useLayoutEffect(() => {
    const ul = ref.current
    if (!ul) return
    const cut = () => {
      const items = [...ul.children] as HTMLElement[]
      for (const li of items) li.inert = li.offsetTop > items[0].offsetTop
    }
    cut()
    const ro = new ResizeObserver(cut)
    ro.observe(ul)
    return () => ro.disconnect()
  }, [content])
  return ref
}

export function HomeAsk({ questions }: { questions: string[] }) {
  const [q, setQ] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const input = useRef<HTMLInputElement>(null)
  useSlashFocus(input)
  const chips = useOneLine(questions.join('\n'))
  const ready = !!q.trim()
  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    const question = q.trim()
    if (!question || busy) return
    setBusy(true)
    setError(null)
    try {
      const nb = await createItem('notebooks', { name: nameFromQuestion(question), projectId: null })
      navigate(`/notebooks/${nb.id}?ask=${encodeURIComponent(question)}`)
    } catch (err) {
      setError(errorText(err))
      setBusy(false)
    }
  }
  return (
    <form className="flex w-full max-w-4xl min-w-0 flex-col gap-2 justify-self-end" onSubmit={submit} role="search" aria-label="Ask">
      <label className="ask-field">
        <span className="ask-prompt" aria-hidden>
          &gt;
        </span>
        <input
          ref={input}
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="Ask about every project"
          aria-label="Ask about every project"
          aria-describedby={error ? 'home-ask-error' : undefined}
          aria-invalid={!!error}
          readOnly={busy}
          autoComplete="off"
          enterKeyHint="send"
        />
        {!q && (
          <kbd title="Press / to type here" aria-hidden>
            /
          </kbd>
        )}
        <button type="submit" className="ask-send" data-ready={ready} disabled={!ready} aria-disabled={busy} aria-label={busy ? 'Opening a notebook' : 'Ask'} title={busy ? 'Opening a notebook' : 'Ask, in a new notebook'}>
          {busy ? <span className="loading loading-spinner loading-sm" /> : <Icon name="arrowRight" strokeWidth={2} />}
        </button>
      </label>
      {error && (
        <p id="home-ask-error" role="alert" className="ask-error text-[12px]">
          {error}
        </p>
      )}
      <ul ref={chips} className="ask-chips" aria-label="Questions to start from">
        {questions.map((s) => (
          <li key={s} className="flex max-w-full min-w-0">
            <button
              type="button"
              className="ask-chip"
              title={s}
              disabled={busy}
              onClick={() => {
                setQ(s)
                setError(null)
                input.current?.focus()
              }}
            >
              {s}
            </button>
          </li>
        ))}
      </ul>
    </form>
  )
}
