import { useTheme } from '../store/theme'
import type { ThemeChoice } from '../lib/theme'
import { Icon } from './Icon'

const CHOICES: { value: ThemeChoice; label: string; icon: 'system' | 'sun' | 'moon' }[] = [
  { value: 'system', label: 'System', icon: 'system' },
  { value: 'light', label: 'Light', icon: 'sun' },
  { value: 'dark', label: 'Dark', icon: 'moon' },
]

/** System, light or dark: three radios drawn as icon buttons; the chosen one wears the selection colour. */
export function ThemeSwitch() {
  const { choice, setChoice } = useTheme()
  return (
    <div className="theme-switch" role="radiogroup" aria-label="Theme">
      {CHOICES.map((c) => (
        <label key={c.value} title={`${c.label} theme`}>
          <input type="radio" name="hs-theme" className="sr-only" value={c.value} checked={choice === c.value} onChange={() => setChoice(c.value)} aria-label={c.label} />
          <Icon name={c.icon} className="size-3.5" />
        </label>
      ))}
    </div>
  )
}
