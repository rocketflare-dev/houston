import { useEffect, useId, useRef, type ReactNode } from 'react'

/**
 * A panel under its trigger. Closes on Escape (focus back to the trigger) and on a pointer down outside.
 * `trigger` gets the props to spread on its button.
 */
export function Popover({
  open,
  onClose,
  trigger,
  children,
  align = 'start',
  label,
  className = '',
}: {
  open: boolean
  onClose(): void
  trigger: (props: { 'aria-expanded': boolean; 'aria-controls': string; 'aria-haspopup': 'dialog' }) => ReactNode
  children: ReactNode
  align?: 'start' | 'end'
  label: string
  className?: string
}) {
  const id = useId()
  const wrap = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const down = (e: PointerEvent) => {
      if (!wrap.current?.contains(e.target as Node)) onClose()
    }
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.stopPropagation()
      onClose()
      wrap.current?.querySelector<HTMLElement>('[aria-haspopup]')?.focus()
    }
    document.addEventListener('pointerdown', down)
    wrap.current?.addEventListener('keydown', key)
    const w = wrap.current
    // focus the first field in the panel
    requestAnimationFrame(() => w?.querySelector<HTMLElement>(`#${CSS.escape(id)} :is(input, select, button, textarea)`)?.focus())
    return () => {
      document.removeEventListener('pointerdown', down)
      w?.removeEventListener('keydown', key)
    }
  }, [open, onClose, id])
  return (
    <div ref={wrap} className="relative">
      {trigger({ 'aria-expanded': open, 'aria-controls': id, 'aria-haspopup': 'dialog' })}
      {open && (
        <div id={id} role="dialog" aria-label={label} data-align={align} className={`popover-panel ${className}`}>
          {children}
        </div>
      )}
    </div>
  )
}
