import { useEffect } from 'react'
import { DEFAULT_COLUMNS, isDefaultColumns, sameColumns, type TableSignal } from '../../shared/columns'
import { useColumnStore } from '../store/columns'

/**
 * The results table's columns: the link's (`?cols=`) for this view when it has them, else the remembered ones, which
 * are written into the URL (replace) when they aren't the defaults, so a shared link shows the same table. Editing
 * remembers the choice and updates the URL. Dragged widths are remembered per signal, never in the URL.
 */
export function useTableColumns(signal: TableSignal, fromUrl: string[] | undefined, setUrl: (cols: string[] | undefined) => void) {
  const stored = useColumnStore((s) => s.cols[signal])
  const setColumns = useColumnStore((s) => s.setColumns)
  const cols = fromUrl ?? stored
  const fill = !fromUrl && !isDefaultColumns(signal, stored)
  useEffect(() => {
    if (fill) setUrl(stored)
    // setUrl changes with the project; filling once per stored value is enough
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fill, stored])
  const edit = (next: string[]) => {
    setColumns(signal, next)
    if (!fromUrl || !sameColumns(fromUrl, next)) setUrl(isDefaultColumns(signal, next) ? undefined : next)
  }
  const widths = useColumnStore((s) => s.widths[signal])
  const setWidth = useColumnStore((s) => s.setWidth)
  const clearWidths = useColumnStore((s) => s.clearWidths)
  return {
    cols,
    edit,
    sizing: { widths, onResize: (id: string, px: number | null) => setWidth(signal, id, px) },
    /** back to the default columns and widths; undefined when already there */
    reset:
      isDefaultColumns(signal, cols) && !Object.keys(widths).length
        ? undefined
        : () => {
            edit([...DEFAULT_COLUMNS[signal]])
            clearWidths(signal)
          },
  }
}
