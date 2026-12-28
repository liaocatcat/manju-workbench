import type { ReactNode } from 'react'
import { Button, Checkbox, type ButtonProps } from './ui/ui'
import { Icon, type IconName } from './ui/Icon'
import { cls } from '../lib/format'

export interface BatchAction {
  key: string
  label: string
  icon?: IconName
  variant?: ButtonProps['variant']
  onClick: () => void | Promise<void>
  loading?: boolean
  disabled?: boolean
  title?: string
}

export interface BatchBarProps {
  /** Number of selected items. */
  count: number
  /** Optional total selectable count (for 全选). */
  total?: number
  /** Noun shown after the count, e.g. "段" / "张关键帧卡片". */
  label?: string
  /** Optional list of selected names/codes shown as a compact preview. */
  names?: string
  actions: BatchAction[]
  onClear: () => void
  onSelectAll?: () => void
  allSelected?: boolean
  someSelected?: boolean
  hint?: ReactNode
  className?: string
  /** By default the bar is sticky; pass false for inline placement. */
  sticky?: boolean
  ariaLabel?: string
}

/**
 * Shared multi-select action bar.  Every list page uses the same visual
 * language: selected count + preview → one-click actions → clear/select-all.
 */
export function BatchBar({
  count,
  total,
  label = '项',
  names,
  actions,
  onClear,
  onSelectAll,
  allSelected = false,
  someSelected = false,
  hint,
  className,
  sticky = true,
  ariaLabel = '批量操作',
}: BatchBarProps): JSX.Element | null {
  if (count <= 0) return null
  const showSelectAll = Boolean(onSelectAll) && (total == null || total > count)
  return (
    <div
      className={cls('batch-bar', !sticky && 'batch-bar--static', className)}
      role="region"
      aria-label={ariaLabel}
    >
      <div className="batch-bar__info">
        <span className="batch-bar__count">
          <Icon name="checkCircle" size={14} /> 已选 {count} {label}
        </span>
        {names ? <span className="batch-bar__segs" title={names}>{names}</span> : null}
        {showSelectAll && onSelectAll ? (
          <Checkbox
            checked={allSelected}
            indeterminate={someSelected && !allSelected}
            onChange={(checked) => {
              if (checked) onSelectAll()
              else onClear()
            }}
            label={total != null ? `全选（${total}）` : '全选'}
            ariaLabel="全选当前列表"
          />
        ) : null}
      </div>
      <div className="batch-bar__actions">
        {actions.map((a) => (
          <Button
            key={a.key}
            size="sm"
            variant={a.variant ?? 'secondary'}
            icon={a.icon}
            onClick={() => void a.onClick()}
            loading={Boolean(a.loading)}
            disabled={Boolean(a.disabled)}
            title={a.title}
          >
            {a.label}
          </Button>
        ))}
        <Button size="sm" variant="ghost" icon="x" onClick={onClear} title="清除当前选择">
          清除选择
        </Button>
      </div>
      {hint ? <div className="batch-bar__hint">{hint}</div> : null}
    </div>
  )
}
