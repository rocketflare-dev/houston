// The dashboard itself (lazy, in the cube chunk): drizzle-cube's AnalyticsDashboard under CubeRoot, editable, saved
// through `onSave`. Re-mounted per item, scope and theme (drizzle-cube keeps its own state and palette per mount).
import { AnalyticsDashboard, type DashboardConfig } from 'drizzle-cube/client'
import type { CubeItem } from '../../shared/cube-items'
import { CubeRoot, useCubeTheme } from './CubeRoot'

export default function DashboardCanvas({ item, onSave }: { item: CubeItem<DashboardConfig>; onSave(config: DashboardConfig): Promise<void> }) {
  const theme = useCubeTheme()
  return (
    <CubeRoot project={item.project?.id ?? null}>
      <AnalyticsDashboard
        key={`${item.id}|${item.project?.id ?? ''}|${theme}`}
        config={item.config}
        editable
        onSave={onSave}
        dashboardMeta={{ name: item.name, description: item.description ?? undefined }}
      />
    </CubeRoot>
  )
}
