import {
  createContext,
  forwardRef,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type InputHTMLAttributes,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type Ref,
  type SelectHTMLAttributes,
  type TextareaHTMLAttributes,
} from 'react'
import { createPortal } from 'react-dom'
import { cls } from '../../lib/format'
import { Icon, type IconName } from './Icon'

/* ------------------------------------------------------------------ 类型 */

export type Tone = 'neutral' | 'accent' | 'success' | 'warn' | 'danger' | 'info' | 'violet' | 'stale' | 'outline'

/* ---------------------------------------------------------------- Button */

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: 'primary' | 'secondary' | 'ghost' | 'danger' | 'soft'
  size?: 'sm' | 'md' | 'lg'
  icon?: IconName
  iconRight?: IconName
  loading?: boolean
  block?: boolean
}

export function Button({
  variant = 'secondary',
  size = 'md',
  icon,
  iconRight,
  loading = false,
  block = false,
  className,
  children,
  disabled,
  type = 'button',
  ...rest
}: ButtonProps): JSX.Element {
  return (
    <button
      type={type}
      className={cls('btn', `btn--${variant}`, size !== 'md' && `btn--${size}`, block && 'btn--block', className)}
      disabled={disabled || loading}
      {...rest}
    >
      {loading ? <Spinner size={14} /> : icon ? <Icon name={icon} size={size === 'sm' ? 14 : 16} /> : null}
      {children != null && children !== false ? <span className="btn__label">{children}</span> : null}
      {iconRight && !loading ? <Icon name={iconRight} size={size === 'sm' ? 14 : 16} /> : null}
    </button>
  )
}

export interface IconButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  icon: IconName
  label: string
  variant?: 'ghost' | 'secondary' | 'danger'
  size?: 'sm' | 'md'
  active?: boolean
}

export function IconButton({ icon, label, variant = 'ghost', size = 'md', active, className, ...rest }: IconButtonProps): JSX.Element {
  return (
    <button
      type="button"
      className={cls('icon-btn', `icon-btn--${variant}`, size === 'sm' && 'icon-btn--sm', active && 'is-active', className)}
      title={label}
      aria-label={label}
      {...rest}
    >
      <Icon name={icon} size={size === 'sm' ? 15 : 17} />
    </button>
  )
}

/* ----------------------------------------------------------------- Badge */

export interface BadgeProps {
  tone?: Tone
  children: ReactNode
  dot?: boolean
  mono?: boolean
  size?: 'sm' | 'md'
  title?: string
  className?: string
}

export function Badge({ tone = 'neutral', children, dot, mono, size = 'md', title, className }: BadgeProps): JSX.Element {
  return (
    <span className={cls('badge', `badge--${tone}`, size === 'sm' && 'badge--sm', mono && 'badge--mono', className)} title={title}>
      {dot ? <span className="badge__dot" aria-hidden="true" /> : null}
      {children}
    </span>
  )
}

/* ----------------------------------------------------------- StatusBadge */

export interface StatusMeta {
  label: string
  tone: Tone
  icon: IconName
  spin?: boolean
}

const STATUS_META: Record<string, StatusMeta> = {
  pending: { label: '待做', tone: 'neutral', icon: 'circle' },
  todo: { label: '待做', tone: 'neutral', icon: 'circle' },
  draft: { label: '草稿', tone: 'neutral', icon: 'circle' },
  submitting: { label: '提交中', tone: 'info', icon: 'loader', spin: true },
  running: { label: '进行中', tone: 'info', icon: 'loader', spin: true },
  active: { label: '进行中', tone: 'info', icon: 'play' },
  queued: { label: '排队中', tone: 'info', icon: 'clock' },
  done: { label: '完成', tone: 'success', icon: 'checkCircle' },
  succeeded: { label: '已完成', tone: 'success', icon: 'checkCircle' },
  ready: { label: '就绪', tone: 'success', icon: 'check' },
  video_ready: { label: '视频就绪', tone: 'success', icon: 'checkCircle' },
  keyframe_ready: { label: '关键帧就绪', tone: 'success', icon: 'checkCircle' },
  prompt_ready: { label: '提示词就绪', tone: 'success', icon: 'checkCircle' },
  asset_ready: { label: '资产就绪', tone: 'success', icon: 'checkCircle' },
  delivered: { label: '已交付', tone: 'success', icon: 'checkCircle' },
  stale: { label: '待重跑 (stale)', tone: 'stale', icon: 'rotate' },
  failed: { label: '失败', tone: 'danger', icon: 'xCircle' },
  cancelled: { label: '已取消', tone: 'neutral', icon: 'x' },
  interrupted: { label: '已中断', tone: 'warn', icon: 'alertTriangle' },
  missing: { label: '缺件', tone: 'danger', icon: 'alertTriangle' },
  locked: { label: '锁定', tone: 'violet', icon: 'lock' },
  confirm: { label: '待确认', tone: 'warn', icon: 'alert' },
  needs_keyframe: { label: '待选关键帧', tone: 'warn', icon: 'image' },
  archived: { label: '已归档', tone: 'neutral', icon: 'folder' },
  skipped: { label: '已跳过', tone: 'neutral', icon: 'circle' },
  partial: { label: '部分完成', tone: 'warn', icon: 'alert' },
  paused: { label: '已暂停', tone: 'warn', icon: 'pause' },
  selected: { label: '已选', tone: 'success', icon: 'check' },
  candidate: { label: '候选', tone: 'neutral', icon: 'circle' },
  legacy: { label: '旧版', tone: 'neutral', icon: 'history' },
  legacy_missing: { label: '旧文件缺失', tone: 'warn', icon: 'alertTriangle' },
}

export function statusMeta(status?: string | null): StatusMeta {
  if (!status) return STATUS_META.pending
  return STATUS_META[status] ?? { label: status, tone: 'neutral', icon: 'circle' }
}

export interface StatusBadgeProps {
  status?: string | null
  label?: string
  tone?: Tone
  size?: 'sm' | 'md'
  icon?: IconName
  title?: string
  className?: string
}

export function StatusBadge({ status, label, tone, size = 'md', icon, title, className }: StatusBadgeProps): JSX.Element {
  const meta = statusMeta(status)
  const finalTone = tone ?? meta.tone
  const finalIcon = icon ?? meta.icon
  const finalLabel = label ?? meta.label
  return (
    <span className={cls('status-badge', `status-badge--${finalTone}`, size === 'sm' && 'status-badge--sm', className)} title={title ?? finalLabel}>
      <Icon name={finalIcon} size={size === 'sm' ? 12 : 13} className={meta.spin && !icon ? 'spin' : undefined} />
      <span>{finalLabel}</span>
    </span>
  )
}

/* ------------------------------------------------------------------ Tabs */

export interface TabItem {
  key: string
  label: ReactNode
  icon?: IconName
  count?: number | string
  badge?: ReactNode
}

export interface TabsProps {
  items: TabItem[]
  value: string
  onChange: (key: string) => void
  variant?: 'underline' | 'pill'
  ariaLabel?: string
  className?: string
}

export function Tabs({ items, value, onChange, variant = 'underline', ariaLabel, className }: TabsProps): JSX.Element {
  return (
    <div className={cls('tabs', `tabs--${variant}`, className)} role="tablist" aria-label={ariaLabel}>
      {items.map((it) => (
        <button
          key={it.key}
          type="button"
          role="tab"
          aria-selected={value === it.key}
          className={cls('tab', value === it.key && 'is-active')}
          onClick={() => onChange(it.key)}
        >
          {it.icon ? <Icon name={it.icon} size={14} /> : null}
          <span>{it.label}</span>
          {it.count != null ? <span className="tab__count">{it.count}</span> : null}
          {it.badge}
        </button>
      ))}
    </div>
  )
}

/* ------------------------------------------------------------- Segmented */

export interface SegmentedOption<T extends string = string> {
  value: T
  label: ReactNode
  icon?: IconName
  title?: string
  disabled?: boolean
}

export interface SegmentedProps<T extends string = string> {
  options: SegmentedOption<T>[]
  value: T
  onChange: (value: T) => void
  size?: 'sm' | 'md'
  ariaLabel?: string
  className?: string
}

export function Segmented<T extends string = string>({ options, value, onChange, size = 'md', ariaLabel, className }: SegmentedProps<T>): JSX.Element {
  return (
    <div className={cls('segmented', size === 'sm' && 'segmented--sm', className)} role="radiogroup" aria-label={ariaLabel}>
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          role="radio"
          aria-checked={value === o.value}
          className={cls('segmented__item', value === o.value && 'is-active')}
          onClick={() => onChange(o.value)}
          disabled={o.disabled}
          title={o.title}
        >
          {o.icon ? <Icon name={o.icon} size={14} /> : null}
          <span>{o.label}</span>
        </button>
      ))}
    </div>
  )
}

/* ---------------------------------------------------------------- Select */

export interface SelectOption {
  value: string
  label: string
  hint?: string
  disabled?: boolean
  group?: string
}

export interface SelectProps extends Omit<SelectHTMLAttributes<HTMLSelectElement>, 'onChange' | 'value' | 'size'> {
  options: SelectOption[]
  value: string
  onChange: (value: string) => void
  placeholder?: string
  size?: 'sm' | 'md'
  wrapperClassName?: string
  invalid?: boolean
}

export function Select({ options, value, onChange, placeholder, size = 'md', wrapperClassName, invalid, className, disabled, ...rest }: SelectProps): JSX.Element {
  const groups: { name: string; items: SelectOption[] }[] = []
  for (const o of options) {
    const name = o.group ?? ''
    let g = groups.find((x) => x.name === name)
    if (!g) {
      g = { name, items: [] }
      groups.push(g)
    }
    g.items.push(o)
  }
  const hasGroup = groups.length > 1 || (groups[0]?.name ?? '') !== ''
  const known = options.some((o) => o.value === value)
  return (
    <span className={cls('select', size === 'sm' && 'select--sm', invalid && 'is-invalid', wrapperClassName)}>
      <select
        className={cls('select__control', className)}
        value={known ? value : value || ''}
        onChange={(e) => onChange(e.target.value)}
        disabled={disabled}
        {...rest}
      >
        {placeholder && !known ? <option value="">{placeholder}</option> : null}
        {!known && value && !placeholder ? <option value={value}>{value}</option> : null}
        {hasGroup
          ? groups.map((g) => (
              <optgroup key={g.name || 'default'} label={g.name || '其他'}>
                {g.items.map((o) => (
                  <option key={o.value} value={o.value} disabled={o.disabled}>
                    {o.label}
                  </option>
                ))}
              </optgroup>
            ))
          : options.map((o) => (
              <option key={o.value} value={o.value} disabled={o.disabled}>
                {o.label}
              </option>
            ))}
      </select>
      <Icon name="chevronDown" size={14} className="select__chevron" />
    </span>
  )
}

/* -------------------------------------------------------------- Checkbox */

export interface CheckboxProps {
  checked: boolean
  onChange: (checked: boolean) => void
  label?: ReactNode
  hint?: ReactNode
  disabled?: boolean
  indeterminate?: boolean
  className?: string
  ariaLabel?: string
}

export function Checkbox({ checked, onChange, label, hint, disabled, indeterminate, className, ariaLabel }: CheckboxProps): JSX.Element {
  const ref = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = Boolean(indeterminate)
  }, [indeterminate])
  return (
    <label className={cls('checkbox', disabled && 'is-disabled', className)}>
      <input
        ref={ref}
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
        aria-label={ariaLabel}
      />
      <span className="checkbox__box" aria-hidden="true">
        {indeterminate ? <span className="checkbox__dash" /> : <Icon name="check" size={12} strokeWidth={2.6} />}
      </span>
      {label != null || hint != null ? (
        <span className="checkbox__text">
          {label != null ? <span className="checkbox__label">{label}</span> : null}
          {hint != null ? <span className="checkbox__hint">{hint}</span> : null}
        </span>
      ) : null}
    </label>
  )
}

/* ----------------------------------------------------------------- Field */

export interface FieldProps {
  label?: ReactNode
  hint?: ReactNode
  error?: ReactNode
  required?: boolean
  htmlFor?: string
  className?: string
  children: ReactNode
  extra?: ReactNode
}

export function Field({ label, hint, error, required, htmlFor, className, children, extra }: FieldProps): JSX.Element {
  return (
    <div className={cls('field', error ? 'has-error' : null, className)}>
      {label != null ? (
        <div className="field__head">
          <label className="field__label" htmlFor={htmlFor}>
            {label}
            {required ? <span className="field__req">*</span> : null}
          </label>
          {extra ? <span className="field__extra">{extra}</span> : null}
        </div>
      ) : null}
      {children}
      {error ? <div className="field__error">{error}</div> : null}
      {hint && !error ? <div className="field__hint">{hint}</div> : null}
    </div>
  )
}

export const TextInput = forwardRef<HTMLInputElement, InputHTMLAttributes<HTMLInputElement>>(function TextInput(
  { className, ...rest },
  ref,
) {
  return <input ref={ref} className={cls('input', className)} {...rest} />
})

export function NumberInput({
  value,
  onChange,
  min,
  max,
  step = 1,
  suffix,
  className,
  ...rest
}: {
  value: number
  onChange: (n: number) => void
  min?: number
  max?: number
  step?: number
  suffix?: string
  className?: string
  'aria-label'?: string
  disabled?: boolean
}): JSX.Element {
  return (
    <span className={cls('num-input', className)}>
      <input
        type="number"
        className="input num-input__control"
        value={Number.isFinite(value) ? value : 0}
        min={min}
        max={max}
        step={step}
        onChange={(e) => {
          const n = Number(e.target.value)
          if (Number.isFinite(n)) onChange(n)
        }}
        {...rest}
      />
      {suffix ? <span className="num-input__suffix">{suffix}</span> : null}
    </span>
  )
}

export function Textarea({ className, inputRef, ...rest }: TextareaHTMLAttributes<HTMLTextAreaElement> & { inputRef?: Ref<HTMLTextAreaElement> }): JSX.Element {
  return <textarea ref={inputRef} className={cls('input textarea', className)} {...rest} />
}

/* -------------------------------------------------------------- Progress */

export function ProgressBar({ value, tone = 'accent', height = 6, label }: { value: number; tone?: Tone; height?: number; label?: string }): JSX.Element {
  const pct = Math.max(0, Math.min(100, Number.isFinite(value) ? value : 0))
  return (
    <div className={cls('progress', `progress--${tone}`)} style={{ height }} role="progressbar" aria-valuenow={Math.round(pct)} aria-valuemin={0} aria-valuemax={100} aria-label={label}>
      <span className="progress__fill" style={{ width: `${pct}%` }} />
    </div>
  )
}

export function Spinner({ size = 16, label }: { size?: number; label?: string }): JSX.Element {
  return <span className="spinner" style={{ width: size, height: size }} role={label ? 'status' : undefined} aria-label={label} aria-hidden={label ? undefined : true} />
}

/* ---------------------------------------------------------------- Modal */

export interface ModalProps {
  open: boolean
  onClose: () => void
  title?: ReactNode
  subtitle?: ReactNode
  icon?: IconName
  size?: 'sm' | 'md' | 'lg' | 'xl'
  footer?: ReactNode
  children: ReactNode
  dismissible?: boolean
  tone?: 'default' | 'danger' | 'warn'
  className?: string
  bodyClassName?: string
  /** 所有弹窗默认支持拖拽右下角调整大小；个别场景可显式关闭。 */
  resizable?: boolean
}

export function Modal({ open, onClose, title, subtitle, icon, size = 'md', footer, children, dismissible = true, tone = 'default', className, bodyClassName, resizable = true }: ModalProps): JSX.Element | null {
  const titleId = useId()
  const dialogRef = useRef<HTMLDivElement>(null)
  const onCloseRef = useRef(onClose)
  const dismissibleRef = useRef(dismissible)
  onCloseRef.current = onClose
  dismissibleRef.current = dismissible
  const resizeRef = useRef<{ x: number; y: number; left: number; top: number; w: number; h: number; minW: number; minH: number } | null>(null)
  const [manualBox, setManualBox] = useState<{ left: number; top: number; width: number; height: number } | null>(null)
  useEffect(() => {
    if (!open) {
      resizeRef.current = null
      document.body.classList.remove('is-resizing-modal')
    }
  }, [open])
  useEffect(() => () => {
    document.body.classList.remove('is-resizing-modal')
  }, [])
  const onResizeDown = (e: ReactPointerEvent<HTMLButtonElement>) => {
    const el = dialogRef.current
    if (!el) return
    e.preventDefault()
    e.stopPropagation()
    const rect = el.getBoundingClientRect()
    const cs = window.getComputedStyle(el)
    const minW = Number.parseFloat(cs.minWidth) || 360
    const minH = Number.parseFloat(cs.minHeight) || 240
    resizeRef.current = { x: e.clientX, y: e.clientY, left: rect.left, top: rect.top, w: rect.width, h: rect.height, minW, minH }
    try {
      e.currentTarget.setPointerCapture(e.pointerId)
    } catch {
      /* pointer capture is best-effort */
    }
    document.body.classList.add('is-resizing-modal')
  }
  const onResizeMove = (e: ReactPointerEvent<HTMLButtonElement>) => {
    const st = resizeRef.current
    if (!st) return
    const margin = 12
    const maxW = Math.max(st.minW, window.innerWidth - 40)
    const maxH = Math.max(st.minH, window.innerHeight - 40)
    // Top-left resize: the opposite (bottom-right) edge stays put, so the
    // handle tracks the pointer when dragging left/up.
    const width = Math.min(maxW, Math.max(st.minW, st.w - (e.clientX - st.x)))
    const height = Math.min(maxH, Math.max(st.minH, st.h - (e.clientY - st.y)))
    let left = st.left + (st.w - width)
    let top = st.top + (st.h - height)
    left = Math.min(Math.max(margin, left), Math.max(margin, window.innerWidth - margin - width))
    top = Math.min(Math.max(margin, top), Math.max(margin, window.innerHeight - margin - height))
    setManualBox({ left: Math.round(left), top: Math.round(top), width: Math.round(width), height: Math.round(height) })
  }
  const endResize = (e: ReactPointerEvent<HTMLButtonElement>) => {
    if (!resizeRef.current) return
    resizeRef.current = null
    try {
      e.currentTarget.releasePointerCapture(e.pointerId)
    } catch {
      /* ignore */
    }
    document.body.classList.remove('is-resizing-modal')
  }
  useEffect(() => {
    if (!open) return
    const prev = document.activeElement as HTMLElement | null
    const onKey = (e: KeyboardEvent) => {
      // Never interfere with an active IME composition (Chinese/Japanese
      // input).  Escape should cancel the candidate window, not close the
      // modal; Tab inside composition should be left to the IME.
      if (e.isComposing || e.keyCode === 229) return
      if (e.key === 'Escape' && dismissibleRef.current) {
        e.stopPropagation()
        onCloseRef.current()
      }
      if (e.key === 'Tab') {
        const root = dialogRef.current
        if (!root) return
        const focusable = Array.from(
          root.querySelectorAll<HTMLElement>('button:not([disabled]):not(.modal__resize), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'),
        ).filter((el) => el.offsetParent !== null || el === document.activeElement)
        if (!focusable.length) return
        const first = focusable[0]
        const last = focusable[focusable.length - 1]
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault()
          last.focus()
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault()
          first.focus()
        }
      }
    }
    document.addEventListener('keydown', onKey, true)
    const timer = window.setTimeout(() => {
      const root = dialogRef.current
      if (!root) return
      const auto = root.querySelector<HTMLElement>('[data-autofocus="true"]')
      const first = auto ?? root.querySelector<HTMLElement>('button:not(.modal__resize), input, select, textarea, [href]')
      first?.focus()
    }, 30)
    const overflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      document.removeEventListener('keydown', onKey, true)
      window.clearTimeout(timer)
      document.body.style.overflow = overflow
      prev?.focus?.()
    }
    // Intentionally depend only on `open`: onClose/dismissible are read through
    // refs.  Depending on an inline onClose re-ran this effect on every parent
    // render (i.e. every keystroke), re-focusing the first field and killing
    // IME composition ("闪烁后只能输入英文").
  }, [open])

  if (!open) return null
  return createPortal(
    <div className="modal-layer" role="presentation">
      <div className="modal-backdrop" onClick={dismissible ? onClose : undefined} />
      <div
        ref={dialogRef}
        className={cls('modal', `modal--${size}`, tone !== 'default' && `modal--${tone}`, resizable && 'modal--resizable', className)}
        style={manualBox ? {
          position: 'fixed',
          left: `${manualBox.left}px`,
          top: `${manualBox.top}px`,
          width: `${manualBox.width}px`,
          height: `${manualBox.height}px`,
        } : undefined}
        role="dialog"
        aria-modal="true"
        aria-labelledby={title ? titleId : undefined}
      >
        {title != null ? (
          <header className="modal__head">
            {icon ? (
              <span className={cls('modal__icon', `modal__icon--${tone}`)}>
                <Icon name={icon} size={18} />
              </span>
            ) : null}
            <div className="modal__titles">
              <h2 className="modal__title" id={titleId}>
                {title}
              </h2>
              {subtitle ? <div className="modal__subtitle">{subtitle}</div> : null}
            </div>
            {dismissible ? (
              <button type="button" className="icon-btn icon-btn--ghost modal__close" onClick={onClose} aria-label="关闭">
                <Icon name="x" size={17} />
              </button>
            ) : null}
          </header>
        ) : null}
        <div className={cls('modal__body', bodyClassName)}>{children}</div>
        {footer ? <footer className="modal__foot">{footer}</footer> : null}
        {resizable ? (
          <button
            type="button"
            className="modal__resize"
            tabIndex={-1}
            aria-label="拖动左上角调整弹窗大小；双击恢复默认大小"
            title="拖动左上角调整弹窗大小；双击恢复默认大小"
            onPointerDown={onResizeDown}
            onPointerMove={onResizeMove}
            onPointerUp={endResize}
            onPointerCancel={endResize}
            onLostPointerCapture={endResize}
            onDoubleClick={() => setManualBox(null)}
          >
            <span className="modal__resize-grip" aria-hidden="true" />
          </button>
        ) : null}
      </div>
    </div>,
    document.body,
  )
}

/* ------------------------------------------------------------ EmptyState */

export interface EmptyStateProps {
  icon?: IconName
  title: ReactNode
  description?: ReactNode
  action?: ReactNode
  secondary?: ReactNode
  tone?: 'default' | 'error' | 'warn'
  compact?: boolean
  className?: string
}

export function EmptyState({ icon = 'sparkles', title, description, action, secondary, tone = 'default', compact, className }: EmptyStateProps): JSX.Element {
  return (
    <div className={cls('empty-state', compact && 'empty-state--compact', tone !== 'default' && `empty-state--${tone}`, className)}>
      <div className="empty-state__art" aria-hidden="true">
        <span className="empty-state__glow" />
        <span className="empty-state__icon">
          <Icon name={icon} size={compact ? 22 : 28} />
        </span>
      </div>
      <div className="empty-state__title">{title}</div>
      {description ? <div className="empty-state__desc">{description}</div> : null}
      {action || secondary ? (
        <div className="empty-state__actions">
          {action}
          {secondary}
        </div>
      ) : null}
    </div>
  )
}

/* -------------------------------------------------------------- Skeleton */

export function Skeleton({ width, height = 14, radius, className, style }: { width?: number | string; height?: number | string; radius?: number; className?: string; style?: React.CSSProperties }): JSX.Element {
  return <span className={cls('skeleton', className)} style={{ width, height, borderRadius: radius, ...style }} aria-hidden="true" />
}

export function SkeletonCard({ lines = 3 }: { lines?: number }): JSX.Element {
  return (
    <div className="card skeleton-card" aria-hidden="true">
      <Skeleton height={150} radius={10} />
      <div className="skeleton-card__body">
        <Skeleton width="55%" height={18} />
        {Array.from({ length: lines }).map((_, i) => (
          <Skeleton key={i} width={i === lines - 1 ? '70%' : '100%'} height={12} />
        ))}
      </div>
    </div>
  )
}

export function SkeletonTable({ rows = 5 }: { rows?: number }): JSX.Element {
  return (
    <div className="skeleton-table" aria-hidden="true">
      {Array.from({ length: rows }).map((_, i) => (
        <div className="skeleton-table__row" key={i}>
          <Skeleton width={18} height={18} radius={5} />
          <Skeleton width={46} height={14} />
          <Skeleton width={70} height={14} />
          <Skeleton width={90} height={14} />
          <Skeleton width={140} height={14} />
          <Skeleton width={110} height={22} radius={99} />
        </div>
      ))}
    </div>
  )
}

/* -------------------------------------------------------------- ErrorCard */

export interface ErrorLike {
  code?: string
  message: string
  fix?: string
  details?: unknown
}

export interface ErrorCardProps {
  error: ErrorLike | string
  title?: string
  onRetry?: () => void
  retryLabel?: string
  actions?: ReactNode
  compact?: boolean
  className?: string
}

export function ErrorCard({ error, title = '加载失败', onRetry, retryLabel = '重试', actions, compact, className }: ErrorCardProps): JSX.Element {
  const err: ErrorLike = typeof error === 'string' ? { message: error } : error
  return (
    <div className={cls('error-card', compact && 'error-card--compact', className)} role="alert">
      <div className="error-card__icon">
        <Icon name="alertTriangle" size={20} />
      </div>
      <div className="error-card__main">
        <div className="error-card__title">
          {title}
          {err.code ? <span className="error-card__code">{err.code}</span> : null}
        </div>
        <div className="error-card__msg">{err.message}</div>
        {err.fix ? (
          <div className="error-card__fix">
            <Icon name="wand" size={13} />
            <span>{err.fix}</span>
          </div>
        ) : null}
        {err.details != null && !compact ? (
          <details className="error-card__details">
            <summary>技术详情</summary>
            <pre>{typeof err.details === 'string' ? err.details : JSON.stringify(err.details, null, 2)}</pre>
          </details>
        ) : null}
        {onRetry || actions ? (
          <div className="error-card__actions">
            {onRetry ? (
              <Button size="sm" variant="secondary" icon="refresh" onClick={onRetry}>
                {retryLabel}
              </Button>
            ) : null}
            {actions}
          </div>
        ) : null}
      </div>
    </div>
  )
}

/* ---------------------------------------------------------------- Toast */

export interface ToastViewportProps {
  toasts: { id: number; tone: Tone; title: string; detail?: string; scope?: string }[]
  onDismiss: (id: number) => void
}

export function ToastViewport({ toasts, onDismiss }: ToastViewportProps): JSX.Element | null {
  if (!toasts.length) return null
  return createPortal(
    <div className="toast-viewport" aria-live="polite" aria-atomic="false">
      {toasts.map((t) => {
        const icon: IconName = t.tone === 'success' ? 'checkCircle' : t.tone === 'danger' ? 'xCircle' : t.tone === 'warn' ? 'alertTriangle' : 'info'
        return (
          <div key={t.id} className={cls('toast', `toast--${t.tone}`)} role="status">
            <span className="toast__icon">
              <Icon name={icon} size={17} />
            </span>
            <div className="toast__body">
              <div className="toast__title">{t.title}</div>
              {t.detail ? <div className="toast__detail">{t.detail}</div> : null}
              {t.scope ? <div className="toast__scope">{t.scope}</div> : null}
            </div>
            <button type="button" className="toast__close" onClick={() => onDismiss(t.id)} aria-label="关闭提示">
              <Icon name="x" size={14} />
            </button>
          </div>
        )
      })}
    </div>,
    document.body,
  )
}

/* ------------------------------------------------------------- misc bits */

export function Kbd({ children }: { children: ReactNode }): JSX.Element {
  return <kbd className="kbd">{children}</kbd>
}

export function Divider({ label, className }: { label?: ReactNode; className?: string }): JSX.Element {
  return (
    <div className={cls('divider', className)} role="separator">
      {label ? <span className="divider__label">{label}</span> : null}
    </div>
  )
}

export function InlineNote({ tone = 'info', icon, children, className }: { tone?: 'info' | 'warn' | 'danger' | 'success' | 'violet'; icon?: IconName; children: ReactNode; className?: string }): JSX.Element {
  const defaultIcon: IconName = tone === 'warn' ? 'alertTriangle' : tone === 'danger' ? 'xCircle' : tone === 'success' ? 'checkCircle' : tone === 'violet' ? 'lock' : 'info'
  return (
    <div className={cls('inline-note', `inline-note--${tone}`, className)}>
      <Icon name={icon ?? defaultIcon} size={15} />
      <div className="inline-note__body">{children}</div>
    </div>
  )
}

/** 简易右键/点击菜单（用于行操作「更多」）。 */
export interface MenuItem {
  key: string
  label: ReactNode
  icon?: IconName
  danger?: boolean
  disabled?: boolean
  onSelect: () => void
}

export interface MenuProps {
  items: MenuItem[]
  trigger: ReactNode
  align?: 'left' | 'right'
  className?: string
}

const MenuCtx = createContext<{ close: () => void }>({ close: () => undefined })

export function Menu({ items, trigger, align = 'right', className }: MenuProps): JSX.Element {
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const onDoc = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', onDoc)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDoc)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])
  return (
    <div className={cls('menu', className)} ref={rootRef}>
      <span onClick={() => setOpen((v) => !v)}>{trigger}</span>
      {open ? (
        <MenuCtx.Provider value={{ close: () => setOpen(false) }}>
          <div className={cls('menu__pop', align === 'right' ? 'menu__pop--right' : 'menu__pop--left')} role="menu">
            {items.map((it) => (
              <button
                key={it.key}
                type="button"
                role="menuitem"
                className={cls('menu__item', it.danger && 'is-danger')}
                disabled={it.disabled}
                onClick={() => {
                  setOpen(false)
                  it.onSelect()
                }}
              >
                {it.icon ? <Icon name={it.icon} size={14} /> : null}
                <span>{it.label}</span>
              </button>
            ))}
          </div>
        </MenuCtx.Provider>
      ) : null}
    </div>
  )
}

export function useMenuClose(): () => void {
  return useContext(MenuCtx).close
}
