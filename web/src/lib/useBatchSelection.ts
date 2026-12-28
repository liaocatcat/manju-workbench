import { useCallback, useEffect, useMemo, useState } from 'react'

/**
 * Small multi-select state helper shared by list pages.
 *
 * Keeps only ids that still exist after a refresh (so deleting rows never
 * leaves phantom selections behind), and exposes select-all / clear / toggle.
 */
export function useBatchSelection<T extends string>(allIds: T[]) {
  const [selected, setSelected] = useState<Set<T>>(new Set())

  // Prune ids that disappeared after reload.
  useEffect(() => {
    setSelected((prev) => {
      if (!prev.size) return prev
      const live = new Set(allIds)
      let changed = false
      const next = new Set<T>()
      for (const id of prev) {
        if (live.has(id)) next.add(id)
        else changed = true
      }
      return changed ? next : prev
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [allIds.join('|')])

  const toggle = useCallback((id: T, checked?: boolean) => {
    setSelected((prev) => {
      const next = new Set(prev)
      const on = checked ?? !next.has(id)
      if (on) next.add(id)
      else next.delete(id)
      return next
    })
  }, [])

  const setMany = useCallback((ids: T[], checked: boolean) => {
    setSelected((prev) => {
      const next = new Set(prev)
      for (const id of ids) {
        if (checked) next.add(id)
        else next.delete(id)
      }
      return next
    })
  }, [])

  const selectAll = useCallback(() => setSelected(new Set(allIds)), [allIds])
  const clear = useCallback(() => setSelected(new Set<T>()), [])

  const allSelected = allIds.length > 0 && allIds.every((id) => selected.has(id))
  const someSelected = allIds.some((id) => selected.has(id))
  const selectedIds = useMemo(() => [...selected], [selected])

  return { selected, selectedIds, setSelected, toggle, setMany, selectAll, clear, allSelected, someSelected }
}
