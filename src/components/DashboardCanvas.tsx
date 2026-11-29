// The dashboard itself (lazy, in the cube chunk): drizzle-cube's composable pieces under CubeRoot. Its edit toggle,
// add buttons and filter bar go in the Shell's toolbar (PageBar) next to the page's own actions; the grid and its
// modals render here. The time range is the top bar's (the cube window, also the dateRangeHint auto granularity reads);
// Refresh and Auto refetch every card. Re-mounted per item, scope, window and theme (drizzle-cube keeps its own state
// and palette per mount, and reads `features` once).
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import {
  DashboardFilterBar,
  DashboardGridSurface,
  DashboardModals,
  DashboardProvider,
  useCubeMeta,
  useDashboardContext,
  type DashboardConfig,
} from 'drizzle-cube/client'
import type { CubeItem } from '../../shared/cube-items'
import type { TimeRange } from '../../shared/query/ast'
import { REFRESH_SECONDS } from '../../shared/dashboards/overview'
import { rangeHint } from '../../shared/query/range'
import { CubeRoot, rangeHeader, useCubeTheme, type Palette } from './CubeRoot'
import { PageBar, useRefreshControl, useTimeControl } from './PageChrome'

type DashboardFilter = NonNullable<DashboardConfig['filters']>[number]
type Props = { item: CubeItem<DashboardConfig>; range: TimeRange; onRange(r: TimeRange): void; onSave(config: DashboardConfig): Promise<void>; actions: ReactNode }

/** The toolbar: Edit / Done, Add chart and Add text while editing, the page's actions; the filters under it. */
function Toolbar({ item, range, onRange, actions }: Pick<Props, 'item' | 'range' | 'onRange' | 'actions'>) {
  const d = useDashboardContext()
  const editing = d.isEditMode
  useTimeControl(editing ? null : range, onRange, 'Finish editing to change the time range')
  useRefreshControl(() => d.config.portlets.forEach((p) => d.handlePortletRefresh(p.id)), editing ? undefined : (item.config.refresh?.intervalSeconds ?? REFRESH_SECONDS))
  return (
    <PageBar below={<div className="dash-filters">{d.config.portlets.length > 0 && <DashboardFilterBar />}</div>}>
      {d.editable && (
        <button
          type="button"
          className={`btn btn-sm ${editing ? 'btn-primary' : ''}`}
          onClick={d.actions.toggleEditMode}
          disabled={!d.isResponsiveEditable}
          title={d.isResponsiveEditable ? (editing ? 'Stop editing (changes are saved as you go)' : 'Move, resize and change the charts') : 'Editing needs a wider window'}
        >
          {editing ? 'Done' : 'Edit'}
        </button>
      )}
      {editing && (
        <>
          <button type="button" className="btn btn-sm" onClick={d.handleAddPortlet}>
            Add chart
          </button>
          <button type="button" className="btn btn-sm" onClick={d.handleAddText}>
            Add text
          </button>
        </>
      )}
      <div className="ms-auto flex flex-wrap items-center justify-end gap-2">{actions}</div>
    </PageBar>
  )
}

/** The viewer's filter picks over the saved filters (not saved: Edit changes the saved ones). A project dashboard
 *  drops the project filter: its scope already is one project. */
function useViewerFilters(config: DashboardConfig, scoped: boolean) {
  const saved = useMemo(() => (config.filters ?? []).filter((f) => !(scoped && f.id === 'project')), [config.filters, scoped])
  const [picks, setPicks] = useState<Map<string, DashboardFilter['filter']>>(new Map())
  const filters = useMemo(() => saved.map((f) => (picks.has(f.id) ? { ...f, filter: picks.get(f.id)! } : f)), [saved, picks])
  const onChange = (next: DashboardFilter[], id: string) => {
    const changed = next.find((f) => f.id === id)
    if (changed) setPicks((p) => new Map(p).set(id, changed.filter))
  }
  return { filters, onChange }
}

function Board({ item, range, onRange, onSave, actions, palette, hint }: Props & { palette: Palette; hint: { from: string; to: string } }) {
  const { meta } = useCubeMeta()
  // drizzle-cube's edit actions (add, edit, duplicate, delete, row moves) do nothing without onConfigChange: they
  // apply the new config through it, then call onSave. Held here so a change shows before the save returns.
  const [config, setConfig] = useState(item.config)
  useEffect(() => setConfig(item.config), [item.config])
  const { filters, onChange } = useViewerFilters(config, !!item.project)
  return (
    <DashboardProvider
      config={config}
      editable
      onConfigChange={setConfig}
      onSave={onSave}
      schema={meta}
      colorPalette={palette}
      dashboardFilters={filters}
      onDashboardFiltersChange={onChange}
      dashboardModes={['rows']}
      dashboardMeta={{ name: item.name, description: item.description ?? undefined }}
      dateRangeHint={hint}
    >
      <Toolbar item={item} range={range} onRange={onRange} actions={actions} />
      <DashboardGridSurface />
      <DashboardModals />
    </DashboardProvider>
  )
}

export default function DashboardCanvas(props: Props) {
  const { theme, palette } = useCubeTheme()
  const { item, range } = props
  const win = rangeHeader(range)
  // resolved once per range (snapped to the minute, as the server does): a stable reference, so cards don't refetch
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const hint = useMemo(() => rangeHint(range, Date.now()), [win])
  return (
    <CubeRoot project={item.project?.id ?? null} range={range}>
      <Board key={`${item.id}|${item.project?.id ?? ''}|${theme}`} {...props} palette={palette} hint={hint} />
    </CubeRoot>
  )
}
