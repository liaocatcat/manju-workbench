import type { EventItem, ProjectSummary, Recipe, SegmentView, Style } from '../api/types'
import {
  cls,
  fmtDateTime,
  fmtRelative,
  motionLabel,
  recipeLabel,
  RATING_LABELS,
  shortSeg,
  STAGE_LABELS,
  STAGE_ORDER,
  stageLabel,
  styleLabel,
} from '../lib/format'
import { Badge, Button, Checkbox, IconButton, StatusBadge } from './ui/ui'
import { Icon, type IconName } from './ui/Icon'

export type SegAction = 'select_keyframe' | 'rerun' | 'cancel' | 'retry' | 'generate' | 'combo' | 'detail'

interface ActionDef {
  action: SegAction
  label: string
  icon: IconName
  variant: 'primary' | 'secondary' | 'ghost' | 'danger'
}

function actionsFor(seg: SegmentView): ActionDef[] {
  switch (seg.status) {
    case 'needs_keyframe':
      return [{ action: 'select_keyframe', label: '去选', icon: 'image', variant: 'secondary' }]
    case 'stale':
      return [{ action: 'rerun', label: '重跑', icon: 'refresh', variant: 'secondary' }]
    case 'queued':
    case 'running':
      return [{ action: 'cancel', label: '取消', icon: 'x', variant: 'ghost' }]
    case 'failed':
      return [{ action: 'retry', label: '重试', icon: 'rotate', variant: 'secondary' }]
    case 'pending':
      return [{ action: 'generate', label: '生成', icon: 'play', variant: 'secondary' }]
    case 'done':
      return [{ action: 'rerun', label: '重跑', icon: 'refresh', variant: 'ghost' }]
    default:
      return [{ action: 'generate', label: '生成', icon: 'play', variant: 'ghost' }]
  }
}

function stageCell(seg: SegmentView, stage: 'keyframes' | 'prompts' | 'video'): { text: string; tone: 'success' | 'warn' | 'danger' | 'info' | 'stale' | 'neutral'; icon?: IconName } {
  const state = seg.stage_states?.[stage]
  if (stage === 'keyframes') {
    if (seg.selected?.keyframe_id) return { text: String(seg.selected.keyframe_id), tone: 'success', icon: 'check' }
    if (seg.status === 'needs_keyframe') return { text: '待生成', tone: 'warn', icon: 'image' }
    if (state === 'pending') return { text: '待做', tone: 'neutral' }
    if (state === 'failed') return { text: '失败', tone: 'danger' }
    if (state === 'stale') return { text: 'stale', tone: 'stale' }
    return { text: state === 'done' ? 'OK' : '—', tone: state === 'done' ? 'success' : 'neutral' }
  }
  if (stage === 'prompts') {
    const ver = seg.selected?.prompt_version != null ? `v${seg.selected.prompt_version}` : ''
    if (state === 'failed') return { text: `${ver} 失败`.trim(), tone: 'danger' }
    if (state === 'stale') return { text: `${ver} stale`.trim(), tone: 'stale' }
    if (state === 'pending') return { text: `${ver} 待做`.trim(), tone: 'neutral' }
    if (state === 'done') return { text: `${ver} OK`.trim(), tone: 'success', icon: 'check' }
    return { text: ver || '—', tone: 'neutral' }
  }
  // video
  const videoStale = (seg.stale ?? []).some((s) => s.stage === 'video')
  if (seg.status === 'failed') return { text: '失败', tone: 'danger', icon: 'xCircle' }
  if (seg.status === 'running') return { text: '生成中', tone: 'info' }
  if (seg.status === 'queued') return { text: '#2 排队', tone: 'info', icon: 'clock' }
  if (videoStale || state === 'stale') return { text: 'v1 !', tone: 'stale', icon: 'rotate' }
  if (seg.selected?.clip_id) return { text: 'v1 当前', tone: 'success', icon: 'check' }
  if (state === 'done') return { text: 'OK', tone: 'success', icon: 'check' }
  return { text: '—', tone: 'neutral' }
}

function primaryReason(seg: SegmentView): string {
  const stale = seg.stale?.[0]
  if (stale) {
    const stage = STAGE_LABELS[stale.stage] ?? stale.stage
    return `${stage}：${stale.reasons[0] ?? '上游变更'}${stale.reasons.length > 1 ? ` 等 ${stale.reasons.length} 项` : ''}`
  }
  if (seg.notes) return seg.notes
  switch (seg.status) {
    case 'done':
      return '已通过，旧版保留'
    case 'needs_keyframe':
      return '关键帧待生成'
    case 'queued':
      return '排队中'
    case 'running':
      return '生成中'
    case 'pending':
      return '待生成'
    case 'stale':
      return '组合/上游已变更，待重跑（旧版保留）'
    case 'failed':
      return '失败（详见运行中心/错误码）'
    default:
      return '—'
  }
}

export interface SegmentTableProps {
  segments: SegmentView[]
  recipes: Recipe[]
  selected: Set<string>
  activeId: string | null
  onToggle: (id: string) => void
  onToggleAll: () => void
  onRowClick: (seg: SegmentView) => void
  onAction: (seg: SegmentView, action: SegAction) => void
  showEp?: boolean
}

export function SegmentTable({ segments, recipes, selected, activeId, onToggle, onToggleAll, onRowClick, onAction, showEp }: SegmentTableProps): JSX.Element {
  const allSelected = segments.length > 0 && segments.every((s) => selected.has(s.id))
  const someSelected = segments.some((s) => selected.has(s.id))
  const toggleAll = () => {
    void allSelected
    void someSelected
    onToggleAll()
  }

  return (
    <div className="seg-table-wrap">
      <table className="seg-table">
        <thead>
          <tr>
            <th className="seg-table__check">
              <Checkbox checked={allSelected} indeterminate={!allSelected && someSelected} onChange={toggleAll} ariaLabel="全选当前列表段" />
            </th>
            <th className="seg-table__seg">段</th>
            <th>首帧</th>
            <th>提示词</th>
            <th>视频</th>
            <th className="seg-table__combo">组合（来源）</th>
            <th className="seg-table__status">状态 / 原因</th>
            <th className="seg-table__ops">操作</th>
          </tr>
        </thead>
        <tbody>
          {segments.map((seg) => {
            const kf = stageCell(seg, 'keyframes')
            const pr = stageCell(seg, 'prompts')
            const vd = stageCell(seg, 'video')
            const isSelected = selected.has(seg.id)
            const isActive = activeId === seg.id
            const videoRecipe = seg.effective?.video_recipe
            const override = (seg.overrides_count ?? 0) > 0
            const actions = actionsFor(seg)
            const comboName = videoRecipe ? recipeLabel(recipes, videoRecipe) : '—'
            const comboIdShort = videoRecipe ? videoRecipe.replace(/^R-VID-/, '') : ''
            const showComboId = !!comboIdShort && comboIdShort.toLowerCase() !== comboName.toLowerCase()
            return (
              <tr
                key={seg.id}
                className={cls(
                  'seg-row',
                  isSelected && 'is-selected',
                  isActive && 'is-active',
                  seg.status === 'stale' && 'is-stale',
                  seg.status === 'failed' && 'is-failed',
                  seg.status === 'done' && 'is-done',
                )}
                onClick={() => onRowClick(seg)}
                tabIndex={0}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    if ((e.target as HTMLElement).tagName === 'BUTTON' || (e.target as HTMLElement).tagName === 'INPUT') return
                    e.preventDefault()
                    onRowClick(seg)
                  }
                }}
                aria-selected={isActive}
              >
                <td className="seg-table__check" onClick={(e) => e.stopPropagation()}>
                  <Checkbox checked={isSelected} onChange={() => onToggle(seg.id)} ariaLabel={`选择 ${seg.code}`} />
                </td>
                <td className="seg-table__seg">
                  <span className="seg-code">
                    {showEp && seg.ep > 1 ? <span className="seg-code__ep">ep{seg.ep}</span> : null}
                    {shortSeg(seg)}
                  </span>
                  <span className="seg-title" title={seg.title}>
                    {seg.title ?? `第 ${seg.idx} 段`}
                  </span>
                </td>
                <td>
                  <span className={cls('cell-mark', `cell-mark--${kf.tone}`)}>
                    {kf.icon ? <Icon name={kf.icon} size={12} /> : null}
                    {kf.text}
                  </span>
                </td>
                <td>
                  <span className={cls('cell-mark', `cell-mark--${pr.tone}`)}>
                    {pr.icon ? <Icon name={pr.icon} size={12} /> : null}
                    {pr.text}
                  </span>
                </td>
                <td>
                  <span className={cls('cell-mark', `cell-mark--${vd.tone}`)}>
                    {vd.icon ? <Icon name={vd.icon} size={12} /> : null}
                    {vd.text}
                  </span>
                </td>
                <td className="seg-table__combo">
                  <button
                    type="button"
                    className="combo-chip"
                    onClick={(e) => {
                      e.stopPropagation()
                      onAction(seg, 'combo')
                    }}
                    title={`打开 Combo Studio（作用域：仅 ${seg.code}）· ${videoRecipe ?? '—'}`}
                  >
                    <span className="combo-chip__name">{comboName}</span>
                    {showComboId ? <span className="combo-chip__id">{comboIdShort}</span> : null}
                    <span className={cls('combo-chip__src', override && 'is-override')}>{override ? '段覆盖' : '默认'}</span>
                    <Icon name="chevronRight" size={11} />
                  </button>
                  {override ? <span className="combo-chip__note">改自项目默认</span> : null}
                </td>
                <td className="seg-table__status">
                  <div className="seg-status">
                    <StatusBadge status={seg.status} size="sm" />
                    {seg.status !== 'stale' && seg.stale?.length ? <Badge tone="stale" size="sm">stale</Badge> : null}
                  </div>
                  <div className="seg-reason" title={primaryReason(seg)}>
                    {primaryReason(seg)}
                  </div>
                </td>
                <td className="seg-table__ops" onClick={(e) => e.stopPropagation()}>
                  <div className="seg-ops">
                    {actions.map((a) => (
                      <Button
                        key={a.action}
                        size="sm"
                        variant={a.variant}
                        icon={a.icon}
                        onClick={() => onAction(seg, a.action)}
                        title={`${a.label} ${seg.code}`}
                      >
                        {a.label}
                      </Button>
                    ))}
                    <IconButton size="sm" icon="list" label={`查看 ${seg.code} 详情`} onClick={() => onAction(seg, 'detail')} />
                  </div>
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

/* --------------------------------------------------------- SegmentInspector */

export interface SegmentInspectorProps {
  seg: SegmentView | null
  recipes: Recipe[]
  styles: Style[]
  project?: ProjectSummary | null
  demo?: boolean
  /** 真实事件（GET /projects/{pid}/events + SSE）；null = 演示/不可用 → 回退到按状态推导 */
  events?: EventItem[] | null
  eventsError?: string | null
  onClose?: () => void
  onAction: (seg: SegmentView, action: SegAction) => void
  onOpenCombo: (seg: SegmentView) => void
  drawer?: boolean
}

interface DerivedEvent {
  time: string
  code: string
  text: string
  tone: 'success' | 'warn' | 'danger' | 'info' | 'neutral'
  title?: string
  actor?: string
  id?: number
}

function scopeTextOf(scope: unknown): string {
  if (!scope || typeof scope !== 'object') return '—'
  const s = scope as Record<string, unknown>
  switch (String(s.kind ?? '')) {
    case 'project':
      return '项目默认（全片）'
    case 'episode':
      return `第 ${s.ep ?? '?'} 集`
    case 'episode_range':
      return `第 ${s.ep_from ?? '?'}–${s.ep_to ?? '?'} 集`
    case 'from_segment':
      return `第 ${s.ep ?? '?'} 集 · 从 seg${String(s.from_seg ?? '?').padStart(2, '0')} 起`
    case 'segment':
      return `第 ${s.ep ?? '?'} 集 · seg${String(s.seg ?? '?').padStart(2, '0')}`
    default:
      return String(s.kind ?? '—')
  }
}

function describeEvent(ev: EventItem): { text: string; tone: DerivedEvent['tone'] } {
  const p = (ev.payload ?? {}) as Record<string, unknown>
  switch (ev.type) {
    case 'project.created':
      return {
        text: `项目创建：${String(p.title ?? '')} · ${String(p.profile ?? '')}·${String(p.content_rating ?? '')}${p.template ? ` · 模板 ${String(p.template)}` : ''}`,
        tone: 'success',
      }
    case 'project.updated':
      return { text: `项目元数据更新：${Object.keys(p).join('、') || '—'}`, tone: 'info' }
    case 'episode.added':
      return { text: `新增第 ${String(p.idx ?? '?')} 集`, tone: 'neutral' }
    case 'segments.added': {
      const items = Array.isArray(p.items) ? p.items : []
      return { text: `新增 ${items.length || '?'} 段`, tone: 'neutral' }
    }
    case 'segment.updated': {
      const patch = (p.patch ?? {}) as Record<string, unknown>
      return { text: `段元数据更新：${Object.keys(patch).join('、') || '—'}`, tone: 'info' }
    }
    case 'plan.switched': {
      const imp = (p.impact ?? {}) as { affected?: unknown[] }
      const apply = String(p.apply ?? 'plan')
      return {
        text: `应用切换（${apply === 'rerun' ? '应用并重跑' : '只改计划'}）· ${scopeTextOf(p.scope)} · 影响 ${Array.isArray(imp.affected) ? imp.affected.length : 0} 段${p.override_id ? ` · override ${String(p.override_id)}` : ''}`,
        tone: apply === 'rerun' ? 'info' : 'warn',
      }
    }
    case 'run.created': {
      const jobs = Array.isArray(p.job_ids) ? p.job_ids : []
      return {
        text: `创建运行 ${ev.run_id ?? ''}（${String(p.kind ?? 'switch_rerun')}）· 任务 ${jobs.length} 个${p.affected != null ? ` · 影响 ${String(p.affected)} 段` : ''}`,
        tone: 'info',
      }
    }
    case 'project.imported':
      return { text: `导入旧项目${p.source ? `：${String(p.source)}` : ''}`, tone: 'info' }
    default:
      return { text: ev.type, tone: 'neutral' }
  }
}

function eventRelevantToSegment(ev: EventItem, seg: SegmentView): boolean {
  const p = (ev.payload ?? {}) as Record<string, unknown>
  if (ev.target_type === 'segment' && ev.target_id === seg.id) return true
  const scope = p.scope as Record<string, unknown> | undefined
  if (scope && typeof scope === 'object') {
    if (scope.kind === 'project') return true
    if (scope.kind === 'episode' && Number(scope.ep) === seg.ep) return true
    if (scope.kind === 'from_segment' && Number(scope.ep) === seg.ep && seg.idx >= Number(scope.from_seg ?? 1)) return true
    if (scope.kind === 'segment' && Number(scope.ep) === seg.ep && Number(scope.seg) === seg.idx) return true
  }
  if (p.ep != null && p.seg != null) return Number(p.ep) === seg.ep && Number(p.seg) === seg.idx
  const imp = p.impact as { affected?: { ep?: number; seg?: number }[] } | undefined
  if (imp && Array.isArray(imp.affected)) {
    if (imp.affected.some((a) => Number(a.ep) === seg.ep && Number(a.seg) === seg.idx)) return true
  }
  if (ev.type === 'run.created' && p.kind === 'switch_rerun') {
    return Array.isArray(imp?.affected) ? imp.affected.some((a) => Number(a.ep) === seg.ep && Number(a.seg) === seg.idx) : true
  }
  return ['project.created', 'project.updated', 'segments.added', 'episode.added'].includes(ev.type)
}

function realEventsFor(events: EventItem[], seg: SegmentView): DerivedEvent[] {
  const matched = events.filter((ev) => eventRelevantToSegment(ev, seg)).slice(-6).reverse()
  return matched.map((ev) => {
    const d = describeEvent(ev)
    return {
      time: fmtRelative(ev.ts),
      code: ev.type,
      text: d.text,
      tone: d.tone,
      title: ev.ts ? fmtDateTime(ev.ts) : undefined,
      actor: ev.actor,
      id: ev.id,
    }
  })
}

function deriveEvents(seg: SegmentView): DerivedEvent[] {
  const events: DerivedEvent[] = []
  if (seg.selected?.prompt_version != null) {
    events.push({ time: '1 小时前', code: 'prompt.compiled', text: `提示词 v${seg.selected.prompt_version} 编译完成`, tone: 'success' })
  }
  if (seg.selected?.keyframe_id) {
    events.push({ time: '48 分钟前', code: 'keyframe.selected', text: `${seg.selected.keyframe_id} 设为段首帧`, tone: 'success' })
  }
  if (seg.selected?.clip_id) {
    events.push({ time: '20 分钟前', code: 'video.generated', text: `视频版本 ${seg.selected.clip_id} 生成完成（旧版保留）`, tone: 'success' })
  }
  if (seg.stale?.length) {
    events.push({
      time: '12 分钟前',
      code: 'plan.switched',
      text: seg.stale.map((s) => `${stageLabel(s.stage)}：${s.reasons[0] ?? ''}`).join('；'),
      tone: 'warn',
    })
    events.push({ time: '12 分钟前', code: 'video.stale', text: '标记待重跑（旧版保留，等待重跑）', tone: 'warn' })
  }
  if (seg.status === 'failed') {
    events.push({ time: '8 分钟前', code: 'job.failed', text: seg.notes ?? 'E_COMFY_OFFLINE：ComfyUI 8188 未连接', tone: 'danger' })
  }
  if (seg.status === 'queued' || seg.status === 'running') {
    events.push({ time: '2 分钟前', code: 'job.queued', text: seg.notes ?? '已入队（单卡串行）', tone: 'info' })
  }
  if (seg.status === 'pending') {
    events.push({ time: '刚刚', code: 'segment.created', text: '段表已生成，等待关键帧/视频', tone: 'neutral' })
  }
  if (!events.length) {
    events.push({ time: '刚刚', code: 'segment.created', text: '段已创建', tone: 'neutral' })
  }
  return events
}

export function SegmentInspector({ seg, recipes, styles, demo, events: realEvents, eventsError, onClose, onAction, onOpenCombo, drawer }: SegmentInspectorProps): JSX.Element {
  if (!seg) {
    return (
      <div className="inspector inspector--empty">
        <div className="inspector__empty-art">
          <Icon name="list" size={24} />
        </div>
        <div className="inspector__empty-title">选中一段查看详情</div>
        <div className="inspector__empty-desc">计划 / 组合来源 / 阶段状态 / 事件。点击段行或「详情」查看。</div>
      </div>
    )
  }
  const useRealEvents = !demo && Array.isArray(realEvents) && !eventsError
  const events: DerivedEvent[] = useRealEvents ? realEventsFor(realEvents, seg) : deriveEvents(seg)
  const eventMode: 'demo' | 'real' | 'fallback' = demo ? 'demo' : useRealEvents ? 'real' : 'fallback'
  const videoRecipe = seg.effective?.video_recipe
  const override = (seg.overrides_count ?? 0) > 0
  return (
    <aside className={cls('inspector', drawer && 'inspector--drawer')} aria-label="Inspector">
      <header className="inspector__head">
        <div>
          <div className="inspector__eyebrow">
            <span className="inspector__code">{seg.code}</span>
            <span>第 {seg.ep} 集 · 段 {seg.idx}</span>
          </div>
          <h3 className="inspector__title">{seg.title ?? `第 ${seg.idx} 段`}</h3>
        </div>
        {onClose ? <IconButton icon="x" label="关闭详情" onClick={onClose} /> : null}
      </header>

      <div className="inspector__statusrow">
        <StatusBadge status={seg.status} />
        {seg.status !== 'stale' && seg.stale?.length ? <Badge tone="stale">待重跑 (stale)</Badge> : null}
        {seg.content_rating === 'adult' ? <Badge tone="danger">18+</Badge> : null}
      </div>

      <div className="inspector__meta">
        <span>
          <Icon name="clock" size={12} /> {seg.duration_sec ?? 8}s
        </span>
        <span>
          <Icon name="zap" size={12} /> {seg.mode ?? 'i2va'}
        </span>
        <span>
          <Icon name="film" size={12} /> {motionLabel(seg.motion)}
        </span>
        <span>
          <Icon name="sparkles" size={12} /> {styleLabel(styles, seg.style)}
        </span>
        <span>
          <Icon name="shield" size={12} /> {RATING_LABELS[seg.content_rating ?? 'sfw'] ?? seg.content_rating}
        </span>
      </div>

      {seg.stale?.length ? (
        <section className="inspector__section">
          <h4 className="inspector__h4">
            <Icon name="rotate" size={13} /> 待重跑原因
          </h4>
          <ul className="inspector__reasons">
            {seg.stale.map((s, i) => (
              <li key={i}>
                <Badge tone="stale" size="sm">{stageLabel(s.stage)}</Badge>
                <span>{s.reasons.join('；')}</span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <section className="inspector__section">
        <h4 className="inspector__h4">
          <Icon name="layers" size={13} /> 组合与来源
          {override ? <Badge tone="violet" size="sm">段覆盖</Badge> : <Badge tone="neutral" size="sm">项目默认</Badge>}
        </h4>
        <dl className="kv">
          <div>
            <dt>视频组合</dt>
            <dd>
              <span className="kv__main">{videoRecipe ? recipeLabel(recipes, videoRecipe) : '—'}</span>
              {videoRecipe ? <span className="kv__sub">{videoRecipe}</span> : null}
            </dd>
          </div>
          <div>
            <dt>图像组合</dt>
            <dd>
              <span className="kv__main">{seg.effective?.image_recipe ? recipeLabel(recipes, seg.effective.image_recipe) : '—'}</span>
              {seg.effective?.image_recipe ? <span className="kv__sub">{seg.effective.image_recipe}</span> : null}
            </dd>
          </div>
          <div>
            <dt>关键帧组合</dt>
            <dd>
              <span className="kv__main">{seg.effective?.keyframe_recipe ? recipeLabel(recipes, seg.effective.keyframe_recipe) : '—'}</span>
              {seg.effective?.keyframe_recipe ? <span className="kv__sub">{seg.effective.keyframe_recipe}</span> : null}
            </dd>
          </div>
          <div>
            <dt>来源</dt>
            <dd>
              <span className="kv__main">{override ? '段覆盖（改自项目默认）' : '项目默认'}</span>
              {override ? <span className="kv__sub">override × {seg.overrides_count} · 旧版保留</span> : null}
            </dd>
          </div>
        </dl>
      </section>

      <section className="inspector__section">
        <h4 className="inspector__h4">
          <Icon name="flag" size={13} /> 阶段状态
        </h4>
        <div className="inspector__stages">
          {STAGE_ORDER.map((stage) => {
            const state = seg.stage_states?.[stage] ?? 'pending'
            const stale = (seg.stale ?? []).some((s) => s.stage === stage)
            return (
              <div key={stage} className="inspector__stage">
                <span className="inspector__stage-name">{STAGE_LABELS[stage]}</span>
                <StatusBadge status={stale ? 'stale' : state} size="sm" />
              </div>
            )
          })}
        </div>
        {seg.notes ? (
          <div className="inspector__note">
            <Icon name="fileText" size={13} /> {seg.notes}
          </div>
        ) : null}
      </section>

      <section className="inspector__section">
        <h4 className="inspector__h4">
          <Icon name="history" size={13} /> 事件{' '}
          {eventMode === 'demo' ? (
            <Badge tone="violet" size="sm">演示示例</Badge>
          ) : eventMode === 'real' ? (
            <Badge tone="success" size="sm">实时</Badge>
          ) : (
            <Badge tone="neutral" size="sm">由状态推导</Badge>
          )}
          {eventMode === 'real' ? <span className="inspector__h4-sub">{realEvents?.length ?? 0} 条项目事件</span> : null}
        </h4>
        {events.length === 0 ? (
          <div className="inspector__events-empty">
            <Icon name="history" size={15} />
            <span>该段暂无事件记录；应用切换、更新段或运行任务后将实时出现。</span>
          </div>
        ) : (
          <ol className="events">
            {events.map((e, i) => (
              <li key={e.id != null ? `ev-${e.id}` : i} className={cls('event', `event--${e.tone}`)} title={e.title}>
                <span className="event__dot" />
                <div className="event__body">
                  <div className="event__top">
                    <span className="event__code">
                      {e.code}
                      {e.id != null ? <span className="event__id"> #{e.id}</span> : null}
                    </span>
                    <span className="event__time">
                      {e.actor && e.actor !== 'owner' ? `${e.actor} · ` : ''}
                      {e.time}
                    </span>
                  </div>
                  <div className="event__text">{e.text}</div>
                </div>
              </li>
            ))}
          </ol>
        )}
        <div className="inspector__event-note">
          {eventMode === 'real' ? (
            <>
              来自 <code>GET /api/projects/{'{pid}'}/events</code> + SSE <code>/api/events</code>（按项目/作用域过滤，最新在前）。
            </>
          ) : eventMode === 'demo' ? (
            <>演示示例事件；接入真实后端后显示 DB 事件流（SSE 实时刷新）。</>
          ) : (
            <>事件接口不可用{eventsError ? `（${eventsError}）` : ''}；当前按段状态推导，点击刷新可重试。</>
          )}
        </div>
      </section>

      <div className="inspector__actions">
        <Button size="sm" variant="primary" icon="sliders" onClick={() => onOpenCombo(seg)} block>
          在 Combo Studio 调整此段
        </Button>
        <div className="inspector__actions-row">
          {seg.status === 'needs_keyframe' ? (
            <Button size="sm" variant="secondary" icon="image" onClick={() => onAction(seg, 'select_keyframe')}>
              去选关键帧
            </Button>
          ) : null}
          {['stale', 'done', 'failed', 'pending'].includes(String(seg.status)) ? (
            <Button
              size="sm"
              variant="secondary"
              icon={seg.status === 'failed' ? 'rotate' : 'refresh'}
              onClick={() => onAction(seg, seg.status === 'failed' ? 'retry' : seg.status === 'pending' ? 'generate' : 'rerun')}
            >
              {seg.status === 'failed' ? '重试失败项' : seg.status === 'pending' ? '生成视频' : '重跑视频'}
            </Button>
          ) : null}
          {seg.status === 'queued' || seg.status === 'running' ? (
            <Button size="sm" variant="ghost" icon="x" onClick={() => onAction(seg, 'cancel')}>
              取消任务
            </Button>
          ) : null}
        </div>
        <div className="inspector__foot">
          <Icon name="info" size={12} /> 仅重跑本段；旧版保留；影响见 Combo Studio。
        </div>
      </div>
      <div className="inspector__stamp">
        <Icon name="clock" size={11} /> 更新于 {fmtDateTime(new Date().toISOString())}（本地渲染）
      </div>
    </aside>
  )
}
