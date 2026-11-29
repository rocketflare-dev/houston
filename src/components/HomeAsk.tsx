// Home's ask box: a question becomes a cross-project notebook named after it, opened with `?ask=` (the notebook page
// sends it once, then drops it from the URL). Hidden until notebooks ship (ASK_ENABLED in pages/Home.tsx).
import { useState } from 'react'
import { errorText } from '../lib/api'
import { createItem } from '../lib/dashboards'
import { navigate } from '../lib/router'

export const ASK_PROMPT = 'Houston, do we have a problem?'

export function HomeAsk() {
  const [q, setQ] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    const question = q.trim()
    if (!question) return
    setBusy(true)
    setError(null)
    try {
      const nb = await createItem('notebooks', { name: question.slice(0, 200), projectId: null })
      navigate(`/notebooks/${nb.id}?ask=${encodeURIComponent(question)}`)
    } catch (err) {
      setError(errorText(err))
      setBusy(false)
    }
  }
  return (
    <form className="mx-auto flex w-full max-w-3xl flex-col gap-1.5" onSubmit={submit} role="search">
      <label htmlFor="home-ask" className="text-[15px] font-semibold">
        {ASK_PROMPT}
      </label>
      <div className="flex gap-2">
        <input id="home-ask" className="input w-full" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Ask about errors, latency or traffic across every project" disabled={busy} />
        <button type="submit" className="btn btn-primary" disabled={busy || !q.trim()}>
          Ask
        </button>
      </div>
      {error && <p className="text-error text-[12px]">{error}</p>}
    </form>
  )
}
