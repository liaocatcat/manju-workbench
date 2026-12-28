import { useEffect, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { EffectivePlan, ImpactView, PlanDraft, Scope, SegmentView, Template } from '../api/types'
import type { PlanCtx } from '../lib/planEngine'
import { diffSlots, formatSlotValue, scopeLabel } from '../lib/planEngine'
import {
  completionClock,
  cls,
  fmtEta,
  fmtEtaLong,
  motionLabel,
  PROFILE_LABELS,
  RATING_LABELS,
  recipeLabel,
  recipeShort,
  STAGE_LABELS,
  styleLabel,
  templateDef,
  templateName,
  templateSummary,
  TOOLCHAIN_LABELS,
} from '../lib/format'
import { Badge, Button, IconButton, Segmented, Select, type Tone } from './ui/ui'
import { Icon, type IconName } from './ui/Icon'

/* -------------------------------------------------------------- DemoBanner */

export interface DemoBannerProps {
  title?: string
  description?: ReactNode
  error?: { code?: string; message?: string; fix?: string } | null
  onRetry?: () => void
  onSettings?: () => void
  compact?: boolean
  tone?: 'violet' | 'warn'
}

export function DemoBanner({ title = '演示模式', description, error, onRetry, onSettings, compact, tone = 'violet' }: DemoBannerProps): JSX.Element {
  return (
    <div className={cls('demo-banner', `demo-banner--${tone}`, compact && 'demo-banner--compact')} role="status">
      <span className="demo-banner__icon">
        <Icon name={tone === 'warn' ? 'alertTriangle' : 'sparkles'} size={16} />
      </span>
      <div className="demo-banner__body">
        <div className="demo-banner__title">
          {title}
          {error?.code ? <span className="demo-banner__code">{error.code}</span> : null}
        </div>
        <div className="demo-banner__desc">
          {description ?? '当前显示本地演示数据；写操作不会写入后端，也不会伪造成功。'}
          {error?.message ? <span className="demo-banner__err">（{error.message}）</span> : null}
        </div>
      </div>
      {onRetry || onSettings ? (
        <div className="demo-banner__actions">
          {onRetry ? (
            <Button size="sm" variant="secondary" icon="refresh" onClick={onRetry}>
              重试连接
            </Button>
          ) : null}
          {onSettings ? (
            <Button size="sm" variant="ghost" icon="settings" onClick={onSettings}>
              打开设置
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

/* -------------------------------------------------------------- ScopePicker */

export interface ScopePickerProps {
  scope: Scope
  onChange: (scope: Scope) => void
  segments: SegmentView[]
  episodes?: number
  disabled?: boolean
  compact?: boolean
}

const SCOPE_KIND_OPTIONS: { value: Scope['kind']; label: string; icon: IconName; title: string }[] = [
  { value: 'project', label: '项目默认', icon: 'layers', title: '作用于项目默认（全片；已有段会受影响）' },
  { value: 'episode', label: '整集', icon: 'film', title: '作用于所选集的全部段' },
  { value: 'from_segment', label: '起段', icon: 'arrowRight', title: '从某段起（含之后所有段）' },
  { value: 'segment', label: '单段', icon: 'pin', title: '仅作用于所选单段' },
]

export function ScopePicker({ scope, onChange, segments, episodes = 1, disabled, compact }: ScopePickerProps): JSX.Element {
  const ep = scope.ep ?? 1
  const segsForEp = segments.filter((s) => s.ep === ep)
  const segList = segsForEp.length ? segsForEp : segments
  const segOptions = segList.map((s) => ({
    value: String(s.idx),
    label: `seg${String(s.idx).padStart(2, '0')}${s.title ? ` · ${s.title}` : ''}`,
  }))
  const epOptions = Array.from({ length: Math.max(1, episodes) }, (_, i) => ({ value: String(i + 1), label: `第 ${i + 1} 集` }))
  const hasSegs = segOptions.length > 0

  const changeKind = (kind: Scope['kind']) => {
    if (kind === 'project') return onChange({ kind: 'project' })
    if (kind === 'episode') return onChange({ kind: 'episode', ep })
    const first = segList[0]?.idx ?? 1
    if (kind === 'from_segment') return onChange({ kind: 'from_segment', ep, from_seg: scope.from_seg ?? first })
    return onChange({ kind: 'segment', ep, seg: scope.seg ?? first })
  }

  const changeEp = (v: string) => {
    const nextEp = Number(v)
    const nextSegs = segments.filter((s) => s.ep === nextEp)
    const first = nextSegs[0]?.idx ?? 1
    if (scope.kind === 'from_segment') onChange({ ...scope, ep: nextEp, from_seg: first })
    else if (scope.kind === 'segment') onChange({ ...scope, ep: nextEp, seg: first })
    else onChange({ ...scope, ep: nextEp })
  }

  return (
    <div className={cls('scope-picker', compact && 'scope-picker--compact', disabled && 'is-disabled')}>
      <div className="scope-picker__row">
        <span className="scope-picker__label">
          <Icon name="pin" size={13} /> 作用域
        </span>
        <Segmented
          size="sm"
          ariaLabel="作用域类型"
          options={SCOPE_KIND_OPTIONS.map((o) => ({
            value: o.value,
            label: o.label,
            icon: o.icon,
            title: o.title,
            disabled: disabled || ((o.value === 'segment' || o.value === 'from_segment') && !hasSegs),
          }))}
          value={scope.kind}
          onChange={changeKind}
        />
        {scope.kind !== 'project' && episodes > 1 ? (
          <Select
            size="sm"
            aria-label="集"
            options={epOptions}
            value={String(ep)}
            onChange={changeEp}
            wrapperClassName="scope-picker__select"
          />
        ) : null}
        {scope.kind === 'segment' ? (
          hasSegs ? (
            <Select
              size="sm"
              aria-label="段"
              options={segOptions}
              value={String(scope.seg ?? segList[0]?.idx ?? 1)}
              onChange={(v) => onChange({ ...scope, seg: Number(v) })}
              wrapperClassName="scope-picker__select"
            />
          ) : (
            <Badge tone="warn" size="sm">暂无段表</Badge>
          )
        ) : null}
        {scope.kind === 'from_segment' ? (
          hasSegs ? (
            <>
              <span className="scope-picker__from">从</span>
              <Select
                size="sm"
                aria-label="起段"
                options={segOptions}
                value={String(scope.from_seg ?? segList[0]?.idx ?? 1)}
                onChange={(v) => onChange({ ...scope, from_seg: Number(v) })}
                wrapperClassName="scope-picker__select"
              />
              <span className="scope-picker__from">起（含之后段）</span>
            </>
          ) : (
            <Badge tone="warn" size="sm">暂无段表</Badge>
          )
        ) : null}
        <span className="scope-picker__summary" title="当前作用域">
          {scopeLabel(scope, segments)}
        </span>
      </div>
    </div>
  )
}

/* ----------------------------------------------------------------- PlanStrip */

const STRIP_FULL: { key: keyof PlanDraft; label: string; short?: boolean }[] = [
  { key: 'style', label: '画风' },
  { key: 'image_recipe', label: '图像' },
  { key: 'video_recipe', label: '视频' },
  { key: 'motion', label: '运动' },
  { key: 'content_rating', label: '分级' },
  { key: 'video_base', label: '底模' },
  { key: 'video_accelerator', label: '加速' },
  { key: 'video_steps', label: '步数' },
  { key: 'video_size', label: '尺寸' },
  { key: 'segment_seconds', label: '时长' },
  { key: 'toolchain', label: '工具链' },
  { key: 'quality_profile', label: '质量档' },
  { key: 'video_refmod', label: 'RefMod', short: true },
  { key: 'prompt_template', label: '提示词模板', short: true },
]

export interface PlanStripProps {
  draft: PlanDraft
  basePlan?: EffectivePlan | null
  ctx: PlanCtx
  compact?: boolean
  scopeText?: string
  dirtyCount?: number
  className?: string
}

export function PlanStrip({ draft, basePlan, ctx, compact, scopeText, dirtyCount, className }: PlanStripProps): JSX.Element {
  const changed = new Map<string, { before: string; after: string }>()
  if (basePlan) {
    for (const d of diffSlots(draft, basePlan, ctx)) changed.set(d.key, { before: d.before, after: d.after })
  }
  const keys = compact ? STRIP_FULL.filter((s) => !s.short) : STRIP_FULL
  return (
    <div className={cls('plan-strip', compact && 'plan-strip--compact', className)}>
      {scopeText || dirtyCount != null ? (
        <div className="plan-strip__meta">
          {scopeText ? (
            <span className="plan-strip__scope">
              <Icon name="pin" size={12} /> {scopeText}
            </span>
          ) : null}
          {dirtyCount != null ? (
            dirtyCount > 0 ? (
              <Badge tone="accent" size="sm">草稿改 {dirtyCount} 项</Badge>
            ) : (
              <Badge tone="neutral" size="sm">草稿未改</Badge>
            )
          ) : null}
        </div>
      ) : null}
      <div className="plan-strip__chips">
        {keys.map(({ key, label }) => {
          const diff = changed.get(key)
          const val = formatSlotValue(key, draft[key], ctx)
          return (
            <span
              key={key}
              className={cls('plan-chip', diff && 'is-changed')}
              title={diff ? `${label}：${diff.before} → ${diff.after}（草稿）` : `${label}：${val}`}
            >
              <span className="plan-chip__label">{label}</span>
              <span className="plan-chip__value">{val}</span>
              {diff ? <span className="plan-chip__dot" aria-label="已修改" /> : null}
            </span>
          )
        })}
      </div>
    </div>
  )
}

/* ---------------------------------------------------------------- ImpactList */

function formatSegRanges(items: { ep: number; seg: number }[]): string {
  if (!items.length) return '—'
  const byEp = new Map<number, number[]>()
  for (const it of items) {
    const arr = byEp.get(it.ep) ?? []
    arr.push(it.seg)
    byEp.set(it.ep, arr)
  }
  const parts: string[] = []
  for (const [ep, segsRaw] of Array.from(byEp.entries()).sort((a, b) => a[0] - b[0])) {
    const segs = Array.from(new Set(segsRaw)).sort((a, b) => a - b)
    const runs: string[] = []
    let start = segs[0]
    let prev = segs[0]
    const flush = () => {
      const a = `seg${String(start).padStart(2, '0')}`
      const b = `seg${String(prev).padStart(2, '0')}`
      runs.push(start === prev ? a : `${a}–${b}`)
    }
    for (let i = 1; i < segs.length; i += 1) {
      if (segs[i] === prev + 1) prev = segs[i]
      else {
        flush()
        start = segs[i]
        prev = segs[i]
      }
    }
    flush()
    parts.push(`${byEp.size > 1 ? `ep${ep} ` : ''}${runs.join('、')}`)
  }
  return parts.join('；')
}

export interface ImpactListProps {
  impact: ImpactView
  action?: 'rerun' | 'plan'
  scopeText?: string
  compact?: boolean
  showStats?: boolean
  className?: string
}

export function ImpactList({ impact, action = 'rerun', scopeText, compact, showStats = true, className }: ImpactListProps): JSX.Element {
  const affected = impact.affected
  const stages = Array.from(new Set(affected.flatMap((a) => a.stages)))
  const keptStages = (['prompts', 'assets', 'keyframes', 'video', 'finish'] as const).filter((s) => !stages.includes(s))
  const keptSegs = impact.unchanged
  const groupTitle = action === 'rerun' ? '重做（自动跑）' : '仅标待重跑（不占 GPU）'
  return (
    <div className={cls('impact', compact && 'impact--compact', className)}>
      {impact.requiresConfirm && impact.confirmReasons.length ? (
        <div className="impact__confirm">
          <Icon name="alertTriangle" size={14} />
          <div>
            <div className="impact__confirm-title">需要确认</div>
            <ul className="impact__confirm-list">
              {impact.confirmReasons.map((r, i) => (
                <li key={i}>{r}</li>
              ))}
            </ul>
          </div>
        </div>
      ) : null}

      <div className="impact__groups">
        <div className="impact__group">
          <div className="impact__group-head">
            <span className={cls('impact__dot', action === 'rerun' ? 'impact__dot--redo' : 'impact__dot--stale')} />
            <span className="impact__group-title">{groupTitle}</span>
            <span className="impact__count">{affected.length} 段</span>
          </div>
          {affected.length === 0 ? (
            <div className="impact__empty">无段受影响（仅更新计划/默认；或尚未改动）</div>
          ) : (
            <ul className="impact__items">
              {affected.map((a) => (
                <li key={`${a.ep}-${a.seg}`} className="impact__item">
                  <span className="impact__seg">
                    {a.ep > 1 ? `ep${a.ep}·` : ''}seg{String(a.seg).padStart(2, '0')}
                  </span>
                  <span className="impact__stages">
                    {a.stages.length ? (
                      a.stages.map((s) => (
                        <Badge key={s} tone={s === 'video' ? 'accent' : s === 'finish' ? 'violet' : 'neutral'} size="sm">
                          {STAGE_LABELS[s] ?? s}
                        </Badge>
                      ))
                    ) : (
                      <Badge tone="neutral" size="sm">计划</Badge>
                    )}
                  </span>
                  {a.reasons?.length ? (
                    <span className="impact__reason" title={a.reasons.join('；')}>
                      {a.reasons[0]}
                      {a.reasons.length > 1 ? ` +${a.reasons.length - 1}` : ''}
                    </span>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="impact__group">
          <div className="impact__group-head">
            <span className="impact__dot impact__dot--keep" />
            <span className="impact__group-title">保留</span>
          </div>
          <ul className="impact__keep">
            <li>
              <span className="impact__keep-label">其他段</span>
              <span className="impact__keep-val">{keptSegs.length ? formatSegRanges(keptSegs) : '无（作用域覆盖全部段）'}</span>
            </li>
            <li>
              <span className="impact__keep-label">不受影响阶段</span>
              <span className="impact__keep-val">{keptStages.length ? keptStages.map((s) => STAGE_LABELS[s] ?? s).join(' / ') : '无'}</span>
            </li>
            <li>
              <span className="impact__keep-label">旧版</span>
              <span className="impact__keep-val">保留（不覆盖旧版本；对比人工回看）</span>
            </li>
            {scopeText ? (
              <li>
                <span className="impact__keep-label">作用域</span>
                <span className="impact__keep-val">{scopeText}</span>
              </li>
            ) : null}
          </ul>
        </div>
      </div>

      {showStats ? (
        <div className="impact__stats">
          <div className="impact__stat">
            <span className="impact__stat-label">影响段数</span>
            <span className="impact__stat-value">{affected.length} 段</span>
          </div>
          <div className="impact__stat">
            <span className="impact__stat-label">预计耗时（串行，估算）</span>
            <span className="impact__stat-value">{impact.estimatedSeconds > 0 ? fmtEta(impact.estimatedSeconds) : '—'}</span>
          </div>
          <div className="impact__stat">
            <span className="impact__stat-label">预计完成</span>
            <span className="impact__stat-value">{impact.estimatedSeconds > 0 ? completionClock(impact.estimatedSeconds) : '—'}</span>
          </div>
          <div className="impact__stat">
            <span className="impact__stat-label">任务数（估算）</span>
            <span className="impact__stat-value">{impact.estimatedJobs > 0 ? `${impact.estimatedJobs} 个` : '—'}</span>
          </div>
        </div>
      ) : null}

      <div className="impact__footnote">
        <Icon name="info" size={12} />
        {impact.source === 'server' ? (
          <span>影响与耗时来自服务端预览（ETA 为估算）。</span>
        ) : (
          <span>本地估算（演示模式或服务端预览不可用）；应用时以服务端校验/影响为准。</span>
        )}
      </div>
    </div>
  )
}

/* ---------------------------------------------------------------- ComboCard */

export function badgeTone(text: string): Tone {
  if (/18\+|缺件/.test(text)) return 'danger'
  if (/Pika/.test(text)) return 'info'
  if (/TURBO|动作/.test(text)) return 'warn'
  if (/候选|参考|RefMod/.test(text)) return 'violet'
  if (/MVP|默认|推荐/.test(text)) return 'success'
  return 'neutral'
}

export interface ComboCardProps {
  title: string
  subtitle?: string
  recipeId?: string
  badges?: string[]
  active?: boolean
  disabled?: boolean
  onClick?: () => void
  icon?: IconName
  meta?: ReactNode
  footer?: ReactNode
  tone?: 'default' | 'adult' | 'missing'
  className?: string
  titleAttr?: string
}

export function ComboCard({ title, subtitle, recipeId, badges, active, disabled, onClick, icon = 'layers', meta, footer, tone = 'default', className, titleAttr }: ComboCardProps): JSX.Element {
  return (
    <button
      type="button"
      className={cls('combo-card', active && 'is-active', disabled && 'is-disabled', tone !== 'default' && `combo-card--${tone}`, className)}
      onClick={onClick}
      disabled={disabled}
      title={titleAttr ?? subtitle}
      aria-pressed={active}
    >
      <span className="combo-card__top">
        <span className="combo-card__icon">
          <Icon name={icon} size={15} />
        </span>
        <span className="combo-card__title">{title}</span>
        {active ? (
          <span className="combo-card__check" aria-label="当前">
            <Icon name="check" size={13} />
          </span>
        ) : null}
      </span>
      {recipeId ? <span className="combo-card__id">{recipeId}</span> : null}
      {subtitle ? <span className="combo-card__sub">{subtitle}</span> : null}
      {badges?.length ? (
        <span className="combo-card__badges">
          {badges.map((b) => (
            <Badge key={b} tone={badgeTone(b)} size="sm">
              {b}
            </Badge>
          ))}
        </span>
      ) : null}
      {meta ? <span className="combo-card__meta">{meta}</span> : null}
      {footer ? <span className="combo-card__footer">{footer}</span> : null}
    </button>
  )
}

/* ------------------------------------------------------------ TemplateCard */

export function TemplateCard({ tpl, active, onClick, ctx }: { tpl: Template; active?: boolean; onClick?: () => void; ctx: PlanCtx }): JSX.Element {
  const def = templateDef(tpl) as Record<string, unknown>
  const style = String(def.style ?? tpl.style ?? '')
  const img = String(def.image_recipe ?? tpl.image_recipe ?? '')
  const vid = String(def.video_recipe ?? tpl.video_recipe ?? '')
  const rating = String(def.content_rating ?? tpl.content_rating ?? 'sfw')
  const profile = String(def.profile ?? tpl.profile ?? 'red')
  const motion = String(def.motion ?? tpl.motion ?? 'dialogue')
  const episodes = Number(def.episodes ?? tpl.episodes ?? 0)
  const badges = ((tpl.ui?.badges as string[] | undefined) ?? []).slice()
  if (tpl.mvp && !badges.includes('MVP')) badges.push('MVP')
  if (rating === 'adult' && !badges.includes('18+')) badges.push('18+')
  return (
    <ComboCard
      title={templateName(tpl)}
      subtitle={templateSummary(tpl)}
      recipeId={tpl.id}
      badges={badges}
      active={active}
      onClick={onClick}
      icon="book"
      tone={rating === 'adult' ? 'adult' : 'default'}
      meta={
        <span className="combo-card__metarow">
          <span>{styleLabel(ctx.styles, style)}</span>
          <span className="sep">·</span>
          <span>{recipeShort(img)} + {recipeShort(vid)}</span>
          {episodes ? <><span className="sep">·</span><span>{episodes} 集</span></> : null}
        </span>
      }
      footer={
        <span className="combo-card__metarow combo-card__metarow--muted">
          {PROFILE_LABELS[profile] ?? profile} · {RATING_LABELS[rating] ?? rating} · {motionLabel(motion)} · {TOOLCHAIN_LABELS[String(def.toolchain ?? 'comfy')] ?? 'comfy'}
        </span>
      }
    />
  )
}

/* ---------------------------------------------------------- StepIndicator */

export interface StepDef {
  key: string
  title: string
  desc?: string
}

export function StepIndicator({ steps, current, done, onStepClick }: { steps: StepDef[]; current: string; done: Set<string>; onStepClick?: (key: string) => void }): JSX.Element {
  return (
    <ol className="steps" aria-label="步骤">
      {steps.map((s, i) => {
        const isCurrent = s.key === current
        const isDone = done.has(s.key) && !isCurrent
        return (
          <li key={s.key} className={cls('steps__item', isCurrent && 'is-current', isDone && 'is-done')}>
            <button
              type="button"
              className="steps__btn"
              onClick={() => onStepClick?.(s.key)}
              disabled={!onStepClick || isCurrent}
              aria-current={isCurrent ? 'step' : undefined}
            >
              <span className="steps__num">{isDone ? <Icon name="check" size={13} strokeWidth={2.4} /> : i + 1}</span>
              <span className="steps__text">
                <span className="steps__title">{s.title}</span>
                {s.desc ? <span className="steps__desc">{s.desc}</span> : null}
              </span>
            </button>
            {i < steps.length - 1 ? <span className={cls('steps__line', isDone && 'is-done')} aria-hidden="true" /> : null}
          </li>
        )
      })}
    </ol>
  )
}

/* ------------------------------------------------------- FourViewLightbox */

export interface FourViewItem {
  id: string
  name: string
  image?: string
  engine?: string
  lang?: string
  pitfalls?: string[]
  fourviewStatus?: string
  tags?: string[]
}

export interface FourViewLightboxProps {
  open: boolean
  items: FourViewItem[]
  index: number
  onIndexChange: (index: number) => void
  onClose: () => void
  onChoose?: (id: string) => void
  chosenId?: string
}

export function FourViewLightbox({ open, items, index, onIndexChange, onClose, onChoose, chosenId }: FourViewLightboxProps): JSX.Element | null {
  const item = items[index]
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
      else if (e.key === 'ArrowRight') onIndexChange((index + 1) % Math.max(1, items.length))
      else if (e.key === 'ArrowLeft') onIndexChange((index - 1 + items.length) % Math.max(1, items.length))
    }
    document.addEventListener('keydown', onKey)
    const overflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      document.removeEventListener('keydown', onKey)
      document.body.style.overflow = overflow
    }
  }, [open, index, items.length, onClose, onIndexChange])

  if (!open || !item) return null
  return createPortal(
    <div className="lightbox" role="dialog" aria-modal="true" aria-label={`画风参考四视图：${item.name}`}>
      <div className="lightbox__backdrop" onClick={onClose} />
      <div className="lightbox__frame">
        <header className="lightbox__head">
          <div className="lightbox__titles">
            <span className="lightbox__eyebrow">画风参考四视图</span>
            <h2 className="lightbox__title">{item.name}</h2>
            <div className="lightbox__meta">
              <Badge tone="outline" size="sm">{item.id}</Badge>
              {item.engine ? <Badge tone="neutral" size="sm">{item.engine}</Badge> : null}
              {item.lang ? <Badge tone="neutral" size="sm">{item.lang}</Badge> : null}
              {item.fourviewStatus === 'missing' ? <Badge tone="neutral" size="sm">文字风格</Badge> : null}
            </div>
          </div>
          <div className="lightbox__tools">
            <span className="lightbox__counter">
              {index + 1} / {items.length}
            </span>
            <IconButton icon="chevronLeft" label="上一张（←）" onClick={() => onIndexChange((index - 1 + items.length) % items.length)} />
            <IconButton icon="chevronRight" label="下一张（→）" onClick={() => onIndexChange((index + 1) % items.length)} />
            <IconButton icon="x" label="关闭（Esc）" onClick={onClose} />
          </div>
        </header>
        <div className="lightbox__stage">
          {item.image ? (
            <img src={item.image} alt={`${item.name} 参考四视图`} className="lightbox__img" />
          ) : (
            <div className="fourview-placeholder fourview-placeholder--large">
              <Icon name="image" size={40} />
              <div className="fourview-placeholder__title">{item.name}</div>
              <div className="fourview-placeholder__desc">该画风未预置参考四视图，按文字提示词生成。</div>
            </div>
          )}
        </div>
        <footer className="lightbox__foot">
          <div className="lightbox__info">
            {item.pitfalls?.length ? (
              <ul className="lightbox__pitfalls">
                {item.pitfalls.map((p, i) => (
                  <li key={i}>
                    <Icon name="alert" size={12} /> {p}
                  </li>
                ))}
              </ul>
            ) : null}
            {item.tags?.length ? (
              <div className="lightbox__tags">
                {item.tags.map((t) => (
                  <Badge key={t} tone="neutral" size="sm">{t}</Badge>
                ))}
              </div>
            ) : null}
          </div>
          <div className="lightbox__actions">
            {onChoose ? (
              <Button
                variant={item.id === chosenId ? 'secondary' : 'primary'}
                icon={item.id === chosenId ? 'check' : 'sparkles'}
                onClick={() => {
                  onChoose(item.id)
                  onClose()
                }}
              >
                {item.id === chosenId ? '当前画风' : '选这个画风'}
              </Button>
            ) : null}
            <Button variant="ghost" onClick={onClose}>关闭</Button>
          </div>
        </footer>
      </div>
    </div>,
    document.body,
  )
}

/* ------------------------------------------------------------ small bits */

export function MetaRow({ label, children }: { label: string; children: ReactNode }): JSX.Element {
  return (
    <div className="meta-row">
      <span className="meta-row__label">{label}</span>
      <span className="meta-row__value">{children}</span>
    </div>
  )
}

export function RecipeChip({ recipeId, recipes, label, tone }: { recipeId?: string | null; recipes: { id: string; name?: string; ui?: { label?: string } }[]; label?: string; tone?: Tone }): JSX.Element {
  if (!recipeId) return <span className="muted">—</span>
  return (
    <span className="recipe-chip" title={`${recipeId}${label ? ` · ${label}` : ''}`}>
      <span className="recipe-chip__name">{recipeLabel(recipes as never, recipeId)}</span>
      <span className="recipe-chip__id">{recipeId}</span>
      {label ? <Badge tone={tone ?? 'neutral'} size="sm">{label}</Badge> : null}
    </span>
  )
}

export function StatBlock({ label, value, hint, tone }: { label: string; value: ReactNode; hint?: ReactNode; tone?: 'accent' | 'success' | 'warn' | 'danger' | 'info' }): JSX.Element {
  return (
    <div className={cls('stat', tone && `stat--${tone}`)}>
      <div className="stat__label">{label}</div>
      <div className="stat__value">{value}</div>
      {hint ? <div className="stat__hint">{hint}</div> : null}
    </div>
  )
}

export function StageDots({ stages }: { stages: { key: string; state: string }[] }): JSX.Element {
  return (
    <span className="stage-dots">
      {stages.map((s) => (
        <span key={s.key} className={cls('stage-dot', `stage-dot--${s.state}`)} title={`${STAGE_LABELS[s.key] ?? s.key}：${s.state}`} />
      ))}
    </span>
  )
}

export function prettyEta(seconds: number): string {
  return `${fmtEta(seconds)}（${fmtEtaLong(seconds)}）`
}
