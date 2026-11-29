// The notebook itself (lazy, in the cube chunk): drizzle-cube's AgenticNotebook under CubeRoot, so its charts and the
// agent's requests carry the notebook's scope (X-Houston-Project) and the top bar's range (X-Houston-Range: the window
// the agent reads). Re-mounted per item, scope and window (not theme: a question in flight would be lost); it starts
// from the last saved config.
import { AgenticNotebook, type NotebookConfig } from 'drizzle-cube/client'
import type { CubeItem } from '../../shared/cube-items'
import type { TimeRange } from '../../shared/query/ast'
import { CubeRoot, useCubeTheme } from './CubeRoot'

export type DashboardDraft = { title: string; description?: string; dashboardConfig: unknown }
type Props = {
  item: CubeItem<NotebookConfig>
  range: TimeRange
  /** The question to send on mount (Home's ask box), once. */
  prompt?: string
  onSave(config: NotebookConfig): Promise<void>
  onDashboard(d: DashboardDraft): void
}

export default function NotebookCanvas({ item, range, prompt, onSave, onDashboard }: Props) {
  const { palette } = useCubeTheme()
  return (
    <CubeRoot project={item.project?.id ?? null} range={range}>
      <AgenticNotebook
        key={item.id}
        config={item.config?.blocks ? item.config : { blocks: [], messages: [] }}
        onSave={onSave}
        onDashboardSaved={onDashboard}
        colorPalette={palette}
        initialPrompt={prompt}
        className="notebook"
      />
    </CubeRoot>
  )
}
