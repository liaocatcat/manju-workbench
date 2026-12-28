import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ApiError, errorText, isApiError } from '../api/client'
import {
  DEMO_RECIPES,
  DEMO_STYLES,
  DEMO_TEMPLATES,
  demoPlanForScope,
  demoProjectById,
  demoProjectSegments,
  isDemoProjectId,
} from '../api/demoData'
import {
  compilePrompts,
  generateKeyframes,
  generateVideo,
  getPlan,
  getProject,
  listProjectJobs,
  listRecipes,
  listSegments,
  listStyles,
  listTemplates,
  previewPlan,
  switchPlan,
  type SwitchPayload,
} from '../api/endpoints'
import { cancelJobsBatch, retryJobsBatch, runBatch } from '../api/batch'
import {
  buildCustomRecipe,
  customRecipesOf,
  loadComboModels,
  saveNewCustomRecipe,
  type CustomRecipeKind,
} from '../api/combos'
import type {
  EffectivePlan,
  ImpactItem,
  ImpactView,
  Job,
  ModelInfo,
  PlanDraft,
  ProjectSummary,
  Recipe,
  Scope,
  SegmentView,
  SlotKey,
  Style,
  SwitchResponse,
  Template,
  ValidationItem,
} from '../api/types'
import { useApp } from '../state/AppContext'
import { useRoute } from '../lib/router'
import { navigate } from '../lib/router'
import {
  ALL_SLOT_KEYS,
  AUTO_CONFIRM_MAX_SEGS,
  adultSelected,
  applyAllFixes,
  applyFixToDraft,
  applyImageRecipe,
  applyStyle,
  applyTemplate,
  applyVideoRecipe,
  buildPatch,
  computeLocalImpact,
  computeLocalPreview,
  diffSlots,
  draftToPlan,
  imageRecipes,
  mapServerValidation,
  normalizeServerImpact,
  planToDraft,
  sameSlotValue,
  scopeLabel,
  videoRecipes,
} from '../lib/planEngine'
import { ACTIVE_JOB_STATUSES, jobProgressLabel, jobStageLabel, useProjectJobs } from '../lib/jobs'
import { useBatchSelection } from '../lib/useBatchSelection'
import {
  cls,
  episodeCount,
  fmtEta,
  isProjectTemplate,
  recipeIsMissing,
  recipeIsMvp,
  recipeLabel,
  recipeShort,
  shortModelName,
  templateDef,
} from '../lib/format'
import { useShellScope } from '../components/AppShell'
import { BatchBar } from '../components/BatchBar'
import {
  ComboCard,
  DemoBanner,
  ImpactList,
  PlanStrip,
  ScopePicker,
  TemplateCard,
} from '../components/common'
import { SlotEditor } from '../components/SlotEditor'
import { ValidationList } from '../components/ValidationList'
import {
  ApplySwitchDialog,
  ImportPreviewDialog,
  MigrationDialog,
  type ApplyDialogChecks,
  type ImportComboPayload,
} from '../components/SwitchDialogs'
import { Badge, Button, Checkbox, EmptyState, ErrorCard, Field, IconButton, InlineNote, Modal, Segmented, Skeleton, Tabs, TextInput } from '../components/ui/ui'
import { Icon } from '../components/ui/Icon'
import type { SavedCombo } from '../api/types'
import '../styles/combos.css'

interface PreviewState {
  plan: EffectivePlan
  validation: ValidationItem[]
  impact: ImpactView
}

const EMPTY_IMPACT: ImpactView = {
  affected: [],
  unchanged: [],
  requiresConfirm: false,
  confirmReasons: [],
  estimatedSeconds: 0,
  estimatedJobs: 0,
  source: 'local',
}

/** 批量应用当前草稿到选中段（逐段 scope=segment）的聚合预览。 */
interface BatchApplyPreview {
  patch: Record<string, unknown>
  targets: SegmentView[]
  affected: ImpactItem[]
  unchanged: { ep: number; seg: number }[]
  requiresConfirm: boolean
  confirmReasons: string[]
  needsAdult: boolean
  estimatedSeconds: number
  estimatedJobs: number
  errors: ValidationItem[]
  warns: ValidationItem[]
  ackCodes: string[]
  perSeg: { seg: SegmentView; stages: string[] }[]
}

function scopeKey(scope: Scope): string {
  switch (scope.kind) {
    case 'project':
      return 'project'
    case 'episode':
      return `episode:${scope.ep ?? 1}`
    case 'episode_range':
      return `range:${scope.ep_from ?? 1}-${scope.ep_to ?? 1}`
    case 'from_segment':
      return `from:${scope.ep ?? 1}:${scope.from_seg ?? 1}`
    case 'segment':
      return `segment:${scope.ep ?? 1}:${scope.seg ?? 1}`
    default:
      return scope.kind
  }
}

function sameScope(a: Scope, b: Scope): boolean {
  return scopeKey(a) === scopeKey(b)
}

function initialScopeFromQuery(q: URLSearchParams, segs: SegmentView[]): Scope {
  const ep = Number(q.get('ep') || '1') || 1
  const kind = q.get('scope')
  if (kind === 'project') return { kind: 'project' }
  if (kind === 'episode') return { kind: 'episode', ep }
  if (kind === 'from') return { kind: 'from_segment', ep, from_seg: Number(q.get('from') || q.get('seg') || 1) }
  if (kind === 'seg' || kind === 'segment') return { kind: 'segment', ep, seg: Number(q.get('seg') || 1) }
  const stale = segs.find((s) => s.status === 'stale' || s.status === 'failed')
  if (stale) return { kind: 'segment', ep: stale.ep, seg: stale.idx }
  return { kind: 'project' }
}

function recipeMeta(r: Recipe): string {
  if (r.kind === 'video') {
    const v = r.video ?? {}
    const size = Array.isArray(v.size) ? `${v.size[0]}×${v.size[1]}` : '—'
    const eta = r.estimated_seconds ? `~${Math.round(r.estimated_seconds / 60)} 分钟` : ''
    return `${v.steps ?? '—'} 步 · ${v.sampler ?? '—'} · ${size} · ${eta}`.replace(/\s·\s$/, '')
  }
  const img = r.image ?? {}
  const eta = r.estimated_seconds ? `~${r.estimated_seconds}s` : ''
  return `${img.steps ?? '—'} 步 · cfg ${img.cfg ?? '—'} · ${img.sampler ?? '—'} · ${eta}`.replace(/\s·\s$/, '')
}

/** 用户 recipe（builtin=false）在组合卡上始终带「自定义」徽章；其余沿用 registry 徽章。 */
function comboBadges(r: Recipe): string[] {
  const badges = Array.isArray(r.ui?.badges) ? [...(r.ui?.badges as string[])] : []
  if (r.builtin === false && !badges.includes('自定义')) badges.unshift('自定义')
  return badges
}

export function ComboStudioPage(): JSX.Element {
  const route = useRoute()
  const app = useApp()
  const pid = route.segments[1] ?? ''

  const [loading, setLoading] = useState(true)
  const [fatal, setFatal] = useState<ApiError | null>(null)
  const [demo, setDemo] = useState(false)
  const [project, setProject] = useState<ProjectSummary | null>(null)
  const [segments, setSegments] = useState<SegmentView[]>([])
  const [styles, setStyles] = useState<Style[]>([])
  const [recipes, setRecipes] = useState<Recipe[]>([])
  const [models, setModels] = useState<ModelInfo[]>([])
  const [templates, setTemplates] = useState<Template[]>([])
  const [revision, setRevision] = useState<number | undefined>(undefined)
  const [scope, setScope] = useState<Scope>({ kind: 'project' })
  const [basePlan, setBasePlan] = useState<EffectivePlan | null>(null)
  const [draft, setDraft] = useState<PlanDraft | null>(null)
  const [locks, setLocks] = useState<Set<SlotKey>>(new Set())
  const [history, setHistory] = useState<PlanDraft[]>([])
  const [preview, setPreview] = useState<PreviewState | null>(null)
  const [previewLoading, setPreviewLoading] = useState(false)
  const [previewError, setPreviewError] = useState<string | null>(null)
  const [acks, setAcks] = useState<Set<string>>(new Set())
  const [scopeLoading, setScopeLoading] = useState(false)

  const [leftTab, setLeftTab] = useState<'combos' | 'templates' | 'mine'>('combos')
  const [recipeFilter, setRecipeFilter] = useState<'all' | 'mvp' | 'adult' | 'custom'>('all')
  const [applyAction, setApplyAction] = useState<'rerun' | 'plan' | null>(null)
  const [saveOpen, setSaveOpen] = useState(false)
  const [saveKind, setSaveKind] = useState<CustomRecipeKind>('video')
  const [saveName, setSaveName] = useState('')
  const [saveIncludeLocks, setSaveIncludeLocks] = useState(true)
  const [saveAndApply, setSaveAndApply] = useState(false)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [migrationOpen, setMigrationOpen] = useState(false)
  const [switchError, setSwitchError] = useState<ApiError | null>(null)
  const [switching, setSwitching] = useState(false)
  const [rightOpen, setRightOpen] = useState(false)
  const [importOpen, setImportOpen] = useState(false)
  const [importPayload, setImportPayload] = useState<ImportComboPayload | null>(null)
  const fileRef = useRef<HTMLInputElement>(null)
  const demoAppliedRef = useRef<Record<string, EffectivePlan>>({})

  /* 批量选段（与上方当前作用域独立；批量应用按选中段逐段 scope=segment） */
  const [batchBusy, setBatchBusy] = useState<string | null>(null)
  const [batchApplyOpen, setBatchApplyOpen] = useState(false)
  const [batchApplyPreview, setBatchApplyPreview] = useState<BatchApplyPreview | null>(null)
  const [batchApplyError, setBatchApplyError] = useState<ApiError | null>(null)
  const [batchApplyKind, setBatchApplyKind] = useState<'plan' | 'rerun' | null>(null)
  const [batchAckAll, setBatchAckAll] = useState(false)
  const [batchRiskAck, setBatchRiskAck] = useState(false)
  const [batchAdultCheck, setBatchAdultCheck] = useState(false)
  const segmentIds = useMemo(() => segments.map((s) => s.id), [segments])
  const batchSel = useBatchSelection(segmentIds)
  const selectedSegs = useMemo(() => segments.filter((s) => batchSel.selected.has(s.id)), [segments, batchSel.selected])
  const selectedIdSet = useMemo(() => new Set(selectedSegs.map((s) => s.id)), [selectedSegs])
  const { jobs, refresh: refreshJobs } = useProjectJobs(isDemoProjectId(pid) ? null : pid)
  const selectedActiveJobs = useMemo(
    () =>
      jobs.filter(
        (j) => j.target_type === 'segment' && selectedIdSet.has(String(j.target_id)) && ACTIVE_JOB_STATUSES.includes(j.status),
      ),
    [jobs, selectedIdSet],
  )
  const selectedRetryableJobs = useMemo(
    () =>
      jobs.filter(
        (j) =>
          j.target_type === 'segment' &&
          selectedIdSet.has(String(j.target_id)) &&
          ['failed', 'interrupted'].includes(j.status),
      ),
    [jobs, selectedIdSet],
  )

  const ctx = useMemo(() => ({ styles, recipes, models }), [styles, recipes, models])

  /* ---------------------------------------------------------- 初始加载 */
  useEffect(() => {
    let cancelled = false
    const load = async () => {
      setLoading(true)
      setFatal(null)
      setPreview(null)
      setPreviewError(null)
      setSwitchError(null)
      setApplyAction(null)
      setRightOpen(false)
      setBatchApplyOpen(false)
      setBatchApplyPreview(null)
      setBatchApplyError(null)
      setBatchBusy(null)
      batchSel.clear()

      if (isDemoProjectId(pid)) {
        const p = demoProjectById(pid)
        if (!p) {
          setFatal(new ApiError('E_NOT_FOUND', '演示项目不存在'))
          setLoading(false)
          return
        }
        const segs = demoProjectSegments(pid)
        const sc = initialScopeFromQuery(route.query, segs)
        const bp = demoPlanForScope(pid, sc)
        setDemo(true)
        setProject(p)
        setSegments(segs)
        setStyles(DEMO_STYLES)
        setRecipes(DEMO_RECIPES)
        setModels([])
        setTemplates(DEMO_TEMPLATES)
        setScope(sc)
        setBasePlan(bp)
        setDraft(planToDraft(bp, DEMO_RECIPES))
        setRevision(7)
        setLocks(new Set())
        setHistory([])
        setAcks(new Set())
        setLoading(false)
        return
      }

      try {
        const [projRes, segRes, styleRes, recipeRes, tplRes, modelRes] = await Promise.allSettled([
          getProject(pid),
          listSegments(pid),
          listStyles(),
          listRecipes(),
          listTemplates(),
          loadComboModels(),
        ])
        if (cancelled) return
        if (projRes.status === 'rejected') throw projRes.reason
        const detail = projRes.value
        const proj: ProjectSummary =
          detail.project ?? ({ id: pid, title: (detail as { title?: string }).title ?? pid, profile: 'red', content_rating: 'sfw', style: 'd25_c' } as ProjectSummary)
        const segs = segRes.status === 'fulfilled' ? segRes.value : []
        const st = styleRes.status === 'fulfilled' && styleRes.value.length ? styleRes.value : DEMO_STYLES
        const rc = recipeRes.status === 'fulfilled' && recipeRes.value.length ? recipeRes.value : DEMO_RECIPES
        const md = modelRes.status === 'fulfilled' ? modelRes.value : []
        const tpAll = tplRes.status === 'fulfilled' && tplRes.value.length ? tplRes.value : DEMO_TEMPLATES
        const tp = tpAll.filter(isProjectTemplate)
        const sc = initialScopeFromQuery(route.query, segs)

        let bp: EffectivePlan | null = null
        let rev: number | undefined
        let serverValidation: { errors?: never[]; warns?: never[] } | undefined
        try {
          const pv = await previewPlan(pid, { scope: sc, patch: {} })
          bp = pv.effective_plan ?? null
          rev = pv.revision
          serverValidation = pv.validation as never
        } catch {
          try {
            const gp = await getPlan(pid)
            bp = gp.plan
            rev = gp.revision
          } catch (e2) {
            throw e2
          }
        }
        if (cancelled) return
        if (!bp) throw new ApiError('E_PLAN', '无法读取生效计划（/plan 与 /plan/preview 均不可用）')
        if (serverValidation) bp = { ...bp, validation: serverValidation as EffectivePlan['validation'] }
        setDemo(false)
        setProject(proj)
        setSegments(segs)
        setStyles(st)
        setRecipes(rc)
        setModels(md)
        setTemplates(tp.length ? tp : DEMO_TEMPLATES)
        setScope(sc)
        setBasePlan(bp)
        setDraft(planToDraft(bp, rc))
        setRevision(rev)
        setLocks(new Set())
        setHistory([])
        setAcks(new Set())
      } catch (e) {
        if (cancelled) return
        setFatal(isApiError(e) ? e : new ApiError('E_UNKNOWN', errorText(e)))
      } finally {
        if (!cancelled) setLoading(false)
      }
    }
    void load()
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pid])

  /* ------------------------------------------------------ 本地/服务端预览 */
  useEffect(() => {
    if (!basePlan || !draft) return
    if (demo) {
      const res = computeLocalPreview(basePlan, draft, scope, segments, ctx)
      setPreview({ plan: res.plan, validation: res.validation, impact: res.impact })
      setPreviewError(null)
      setPreviewLoading(false)
      return
    }
    const patch = buildPatch(draft, basePlan, ctx)
    const localImpact = computeLocalImpact(basePlan, draft, scope, segments, ctx)
    if (Object.keys(patch).length === 0) {
      setPreview({
        plan: basePlan,
        validation: mapServerValidation(basePlan.validation, draft, ctx),
        impact: localImpact,
      })
      setPreviewError(null)
      setPreviewLoading(false)
      return
    }
    const ac = new AbortController()
    let cancelled = false
    setPreviewLoading(true)
    const timer = window.setTimeout(async () => {
      try {
        const data = await previewPlan(pid, { scope, patch, base_revision: revision }, ac.signal)
        if (cancelled) return
        const plan = data.effective_plan ?? draftToPlan(basePlan, draft, ctx)
        const validation = mapServerValidation(data.validation, draft, ctx)
        const impact = normalizeServerImpact(data.impact, localImpact)
        setPreview({ plan, validation, impact })
        setPreviewError(null)
      } catch (e) {
        if (cancelled || (isApiError(e) && e.code === 'E_ABORTED')) return
        const res = computeLocalPreview(basePlan, draft, scope, segments, ctx)
        setPreview({ plan: res.plan, validation: res.validation, impact: res.impact })
        setPreviewError(errorText(e))
      } finally {
        if (!cancelled) setPreviewLoading(false)
      }
    }, 340)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
      ac.abort()
    }
  }, [draft, basePlan, scope, segments, recipes, styles, demo, pid, revision, ctx])

  const validationItems = preview?.validation ?? []
  const impact = preview?.impact ?? EMPTY_IMPACT
  const diffs = useMemo(() => (draft && basePlan ? diffSlots(draft, basePlan, ctx) : []), [draft, basePlan, ctx])
  const errors = validationItems.filter((v) => v.level === 'error')
  const dirty = diffs.length > 0
  const affectedCount = impact.affected.length

  const scopeText = scopeLabel(scope, segments)

  useShellScope(
    draft && project
      ? {
          profile: draft.profile,
          content_rating: draft.content_rating,
          style: draft.style,
          motion: draft.motion,
          video_recipe: draft.video_recipe,
          scopeLabel: scopeText,
          dirty: diffs.length,
          demo,
        }
      : null,
  )

  /* ------------------------------------------------------------ 草稿操作 */
  const pushDraft = useCallback(
    (next: PlanDraft) => {
      if (!draft) return
      setHistory((h) => [...h.slice(-19), draft])
      setDraft(next)
      setSwitchError(null)
    },
    [draft],
  )

  const undo = useCallback(() => {
    setHistory((h) => {
      if (!h.length) return h
      const prev = h[h.length - 1]
      setDraft(prev)
      setSwitchError(null)
      return h.slice(0, -1)
    })
  }, [])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== 'z') return
      const t = e.target as HTMLElement | null
      if (t && ['INPUT', 'TEXTAREA', 'SELECT'].includes(t.tagName)) return
      if (applyAction || saveOpen || migrationOpen || importOpen || batchApplyOpen) return
      e.preventDefault()
      undo()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [undo, applyAction, saveOpen, migrationOpen, importOpen, batchApplyOpen])

  const applyRecipeCard = (recipe: Recipe, kind: 'video' | 'image') => {
    if (!draft) return
    const res = kind === 'video' ? applyVideoRecipe(draft, recipe, locks, ctx) : applyImageRecipe(draft, recipe, locks)
    pushDraft(res.draft)
    if (!res.changed.length) {
      app.toast('未改动：相关槽位已锁定', {
        tone: 'info',
        detail: res.skipped.length ? `已锁：${res.skipped.join('、')}` : undefined,
      })
    } else if (res.skipped.length) {
      app.toast(`已套用 ${recipeLabel(recipes, recipe.id)}`, {
        tone: 'info',
        detail: `保留 ${res.skipped.length} 个锁定槽位：${res.skipped.join('、')}`,
      })
    }
  }

  const applyStyleCard = (style: Style) => {
    if (!draft) return
    const res = applyStyle(draft, style, locks, ctx)
    pushDraft(res.draft)
    if (!res.changed.length) app.toast('未改动：画风槽位已锁定', { tone: 'info' })
    else if (res.skipped.length) app.toast(`已切换画风：${style.name}`, { tone: 'info', detail: `保留 ${res.skipped.length} 个锁定槽位` })
  }

  const applyTemplateCard = (tpl: Template) => {
    if (!draft) return
    const res = applyTemplate(draft, templateDef(tpl) as never, locks, ctx)
    pushDraft(res.draft)
    if (!res.changed.length) app.toast('未改动：相关槽位已锁定', { tone: 'info' })
    else
      app.toast(`已套用模板「${tpl.name}」`, {
        tone: 'info',
        detail: `改动 ${res.changed.length} 项${res.skipped.length ? ` · 保留 ${res.skipped.length} 个锁定槽位` : ''}`,
      })
  }

  const toggleLock = (key: SlotKey) => {
    setLocks((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  const onlyBase = () => {
    const next = new Set<SlotKey>(ALL_SLOT_KEYS.filter((k) => k !== 'video_base'))
    setLocks(next)
    app.toast('已锁定其余槽位：接下来选卡/换组合只换底模', { tone: 'info', detail: '解锁其他槽位请点「全部解锁」；底模槽位保持可编辑。' })
  }

  const unlockAll = () => setLocks(new Set())

  const revertSlot = (key: SlotKey) => {
    if (!draft || !basePlan) return
    const baseDraft = planToDraft(basePlan, recipes)
    pushDraft({ ...draft, [key]: baseDraft[key] })
  }

  const resetDraft = () => {
    if (!basePlan) return
    setDraft(planToDraft(basePlan, recipes))
    setHistory([])
    setAcks(new Set())
    setSwitchError(null)
    app.toast('已重置草稿为当前生效计划', { tone: 'info' })
  }

  const fixItem = (item: ValidationItem) => {
    if (!draft) return
    const res = applyFixToDraft(draft, item, ctx)
    if (res.applied) {
      pushDraft(res.draft)
      app.toast(res.note ?? `已修复 ${item.code}`, { tone: 'info', scope: '草稿内可撤销（Ctrl+Z）' })
    }
  }

  const fixAll = () => {
    if (!draft) return
    const res = applyAllFixes(draft, validationItems, ctx)
    if (res.applied) {
      pushDraft(res.draft)
      app.toast(`已一键修复 ${res.applied} 项（草稿内可撤销）`, {
        tone: 'success',
        detail: res.notes.join('；'),
      })
    } else {
      app.toast('没有可机械修复的错误', { tone: 'info', detail: '底模/画风/内容/分辨率需你选择候选或使用迁移向导' })
    }
  }

  const ack = (code: string, acked: boolean) => {
    setAcks((prev) => {
      const next = new Set(prev)
      if (acked) next.add(code)
      else next.delete(code)
      return next
    })
  }

  const applyMigration = (recipe: Recipe) => {
    if (!draft) return
    const res = applyVideoRecipe(draft, recipe, locks, ctx)
    if (res.skipped.includes('video_recipe')) {
      app.toast('迁移未应用：视频 recipe 槽位已锁定', { tone: 'warn', detail: '请先解锁「视频 recipe」槽位' })
      return
    }
    pushDraft(res.draft)
    setMigrationOpen(false)
    app.toast(`已采用迁移候选 ${recipe.id}`, { tone: 'success', detail: '草稿已更新（可撤销）；确认 diff 后再应用' })
  }

  /* ------------------------------------------------------------ 作用域切换 */
  const changeScope = async (next: Scope) => {
    if (!draft || sameScope(next, scope)) return
    setScope(next)
    setAcks(new Set())
    setHistory([])
    setLocks(new Set())
    setSwitchError(null)
    setRightOpen(false)
    if (demo) {
      const bp = demoAppliedRef.current[scopeKey(next)] ?? demoPlanForScope(pid, next)
      setBasePlan(bp)
      setDraft(planToDraft(bp, recipes))
      setPreview(null)
      setPreviewError(null)
      return
    }
    setScopeLoading(true)
    try {
      const pv = await previewPlan(pid, { scope: next, patch: {}, base_revision: revision })
      let bp: EffectivePlan | null = pv.effective_plan
      if (!bp) {
        const gp = await getPlan(pid)
        bp = gp.plan
      }
      if (bp) {
        setBasePlan(pv.validation ? { ...bp, validation: pv.validation } : bp)
        setDraft(planToDraft(bp, recipes))
        setRevision(pv.revision ?? revision)
      }
    } catch (e) {
      try {
        const gp = await getPlan(pid)
        if (gp.plan) {
          setBasePlan(gp.plan)
          setDraft(planToDraft(gp.plan, recipes))
        }
      } catch {
        setPreviewError(errorText(e))
      }
    } finally {
      setScopeLoading(false)
    }
  }

  /* ------------------------------------------------------------ 应用 / 切换 */
  const doSwitch = async (apply: 'rerun' | 'plan', checks: ApplyDialogChecks) => {
    if (!draft || !basePlan) return
    const patch = buildPatch(draft, basePlan, ctx)
    if (Object.keys(patch).length === 0) {
      app.toast('草稿未改动，无需应用', { tone: 'info' })
      return
    }
    if (errors.length > 0) {
      app.toast('仍有硬拦错误，修复后才能应用', { tone: 'danger', detail: errors.map((e) => `${e.code} ${e.message}`).join('；') })
      return
    }
    const adult = adultSelected(draft, ctx)
    const adultNeed = adult
    if (adultNeed && !checks.adultConsent) {
      app.toast('18+ 内容需 18+ 确认', { tone: 'warn', detail: '请勾选「我已年满 18 周岁」后重试' })
      return
    }
    const warnCodes = checks.ackWarnings

    if (demo) {
      const newPlan = draftToPlan(basePlan, draft, ctx)
      const affectedMap = new Map(impact.affected.map((a) => [`${a.ep}:${a.seg}`, a.stages]))
      setSegments((prev) =>
        prev.map((seg) => {
          const stages = affectedMap.get(`${seg.ep}:${seg.idx}`)
          if (!stages) return seg
          const next: SegmentView = {
            ...seg,
            effective: {
              ...(seg.effective ?? {}),
              image_recipe: draft.image_recipe,
              video_recipe: draft.video_recipe,
            },
          }
          if (apply === 'rerun') {
            return {
              ...next,
              status: stages.includes('video') ? 'queued' : seg.status === 'failed' ? 'queued' : seg.status,
              stale: (seg.stale ?? []).filter((s) => !stages.includes(s.stage)),
              stage_states: {
                ...(seg.stage_states ?? {}),
                ...(stages.includes('video') ? { video: 'running' } : {}),
                ...(stages.includes('finish') ? { finish: 'pending' } : {}),
              },
              overrides_count: (seg.overrides_count ?? 0) + (scope.kind === 'project' ? 0 : 1),
              notes: `演示：已本地模拟应用${stages.includes('video') ? '并提交重跑' : ''}（旧版保留）`,
            }
          }
          return {
            ...next,
            status: 'stale',
            stale: (seg.stale ?? [])
              .filter((s) => !stages.includes(s.stage))
              .concat([{ stage: stages.includes('video') ? 'video' : 'prompts', reasons: ['只改计划：组合已切换，待重跑'] }]),
            stage_states: {
              ...(seg.stage_states ?? {}),
              ...(stages.includes('video') ? { video: 'stale' } : {}),
              ...(stages.includes('finish') ? { finish: 'stale' } : {}),
            },
            overrides_count: (seg.overrides_count ?? 0) + (scope.kind === 'project' ? 0 : 1),
            notes: '演示：只改计划，已标记待重跑（不占 GPU）',
          }
        }),
      )
      demoAppliedRef.current[scopeKey(scope)] = newPlan
      setBasePlan(newPlan)
      setDraft(planToDraft(newPlan, recipes))
      setLocks(new Set())
      setHistory([])
      setAcks(new Set())
      setPreview(null)
      setPreviewError(null)
      setRevision((r) => (r ?? 7) + 1)
      setApplyAction(null)
      setSwitchError(null)
      app.toast(apply === 'rerun' ? '演示模式：本地模拟应用并重跑' : '演示模式：本地模拟只改计划', {
        tone: 'success',
        detail:
          apply === 'rerun'
            ? `作用域：${scopeText} · 重跑 ${affectedCount} 段视频 · 旧版保留`
            : `已标记 ${affectedCount} 段待重跑（不占 GPU）· 旧版保留`,
        scope: '未调用 /switch；演示数据不落盘',
      })
      return
    }

    setSwitching(true)
    setSwitchError(null)
    try {
      const payload: SwitchPayload = {
        scope,
        patch,
        apply,
        apply_to: 'existing',
        base_revision: revision,
        confirm: true,
        ack_warnings: warnCodes,
        ...(adultNeed ? { adult_consent: { confirmed: true as const, version: 'v2' } } : {}),
      }
      const res = await switchPlan(pid, payload)
      setApplyAction(null)
      app.toast(apply === 'rerun' ? `已应用组合并重跑 ${affectedCount} 段视频` : `已只改计划：标记 ${affectedCount} 段待重跑`, {
        tone: 'success',
        detail: `作用域：${scopeText} · 旧版保留 · revision ${res.revision ?? '—'}`,
        scope: `apply=${apply} · apply_to=existing${warnCodes.length ? ` · ack=${warnCodes.join(',')}` : ''}`,
      })
      await reloadAfterSwitch(res)
    } catch (e) {
      const err = isApiError(e) ? e : new ApiError('E_UNKNOWN', errorText(e))
      setSwitchError(err)
    } finally {
      setSwitching(false)
    }
  }

  const reloadAfterSwitch = async (res: SwitchResponse) => {
    setAcks(new Set())
    setHistory([])
    setLocks(new Set())
    setPreview(null)
    setPreviewError(null)
    setSwitchError(null)
    try {
      const [segRes, projRes] = await Promise.allSettled([listSegments(pid), getProject(pid)])
      if (segRes.status === 'fulfilled') setSegments(segRes.value)
      if (projRes.status === 'fulfilled' && projRes.value.project) setProject(projRes.value.project)
    } catch {
      /* ignore */
    }
    try {
      const pv = await previewPlan(pid, { scope, patch: {}, base_revision: res.revision ?? revision })
      let bp: EffectivePlan | null = pv.effective_plan
      if (!bp) {
        const gp = await getPlan(pid)
        bp = gp.plan
      }
      if (bp) {
        setBasePlan(pv.validation ? { ...bp, validation: pv.validation } : bp)
        setDraft(planToDraft(bp, recipes))
        setRevision(pv.revision ?? res.revision ?? revision)
      }
    } catch (e) {
      if (res.plan) {
        setBasePlan(res.plan)
        setDraft(planToDraft(res.plan, recipes))
      }
      setRevision(res.revision ?? revision)
      setPreviewError(errorText(e))
    }
  }

  /* -------------------------------------------------------- 批量选段操作 */
  const toastErr = (title: string, e: unknown) => {
    const err = isApiError(e) ? e : new ApiError('E_UNKNOWN', errorText(e))
    app.toast(title, { tone: 'danger', detail: `${err.code}：${err.message}${err.fix ? ` · ${err.fix}` : ''}` })
  }

  const refreshSegments = useCallback(async () => {
    if (isDemoProjectId(pid)) return
    try {
      const segs = await listSegments(pid)
      setSegments(segs)
    } catch {
      /* ignore transient refresh error */
    }
  }, [pid])

  const fetchFreshProjectJobs = async (): Promise<Job[]> => {
    try {
      return await listProjectJobs(pid, { limit: 300 })
    } catch {
      return jobs
    }
  }

  const segCodeForJob = (job: Job): string => {
    const seg = segments.find((s) => s.id === String(job.target_id))
    return seg?.code ?? String(job.target_id ?? '').slice(-8)
  }

  const jobBriefLines = (list: Job[], limit = 8): string => {
    const lines = list.slice(0, limit).map((j) => `${segCodeForJob(j)} · ${jobStageLabel(j.stage)} · ${jobProgressLabel(j)}`)
    if (list.length > limit) lines.push(`… 共 ${list.length} 个`)
    return lines.join('\n')
  }

  /** 逐段调用 previewPlan，聚合批量应用的影响/校验/确认项（不写库）。 */
  const buildBatchApplyPreview = async (targets: SegmentView[]): Promise<BatchApplyPreview> => {
    if (!draft || !basePlan) throw new ApiError('E_PLAN', '草稿或生效计划缺失')
    const patch = buildPatch(draft, basePlan, ctx)
    const affected: ImpactItem[] = []
    const errors: ValidationItem[] = []
    const warns: ValidationItem[] = []
    const confirmReasons: string[] = []
    const perSeg: { seg: SegmentView; stages: string[] }[] = []
    let estimatedSeconds = 0
    let estimatedJobs = 0
    let requiresConfirm = false
    let needsAdult = adultSelected(draft, ctx)

    const mergeValidation = (items: ValidationItem[]) => {
      for (const it of items) {
        if (it.level === 'error') {
          if (!errors.some((e) => e.code === it.code && e.message === it.message)) errors.push(it)
        } else if (it.level === 'warn') {
          if (!warns.some((w) => w.code === it.code && w.message === it.message)) warns.push(it)
        }
      }
    }
    const addConfirm = (reasons: string[]) => {
      for (const r of reasons) if (r && !confirmReasons.includes(r)) confirmReasons.push(r)
    }
    const collect = (seg: SegmentView, imp: ImpactView) => {
      addConfirm(imp.confirmReasons)
      requiresConfirm = requiresConfirm || imp.requiresConfirm
      estimatedSeconds += imp.estimatedSeconds
      estimatedJobs += imp.estimatedJobs
      const segAffected = imp.affected.filter((a) => a.ep === seg.ep && a.seg === seg.idx)
      if (segAffected.length) {
        affected.push(...segAffected)
        perSeg.push({ seg, stages: Array.from(new Set(segAffected.flatMap((a) => a.stages))) })
      }
    }

    if (demo) {
      for (const seg of targets) {
        const sc: Scope = { kind: 'segment', ep: seg.ep, seg: seg.idx }
        const local = computeLocalPreview(basePlan, draft, sc, segments, ctx)
        mergeValidation(local.validation)
        collect(seg, local.impact)
      }
    } else {
      const res = await runBatch(
        targets,
        async (seg) => {
          const sc: Scope = { kind: 'segment', ep: seg.ep, seg: seg.idx }
          const localImpact = computeLocalImpact(basePlan, draft, sc, segments, ctx)
          const pv = await previewPlan(pid, { scope: sc, patch, base_revision: revision })
          const imp = normalizeServerImpact(pv.impact, localImpact)
          const validation = mapServerValidation(pv.validation, draft, ctx)
          const pvNeedsAdult = Boolean((pv.validation as { needs_adult_consent?: boolean } | undefined)?.needs_adult_consent)
          return { seg, imp, validation, pvNeedsAdult }
        },
        { keyOf: (seg) => seg.code, concurrency: 4 },
      )
      if (res.errors.length) {
        const first = res.errors[0]
        throw new ApiError('E_BATCH_PREVIEW', `批量预览失败（${res.errors.length} 段）：${first.key} ${first.error}`, {
          fix: '未应用任何变更；检查所选段或刷新后重试',
        })
      }
      for (const item of res.results) {
        if (!item) continue
        mergeValidation(item.validation)
        needsAdult = needsAdult || item.pvNeedsAdult
        collect(item.seg, item.imp)
      }
    }

    const perSegKeys = new Set(perSeg.map((p) => `${p.seg.ep}:${p.seg.idx}`))
    const unchanged = segments
      .filter((s) => !perSegKeys.has(`${s.ep}:${s.idx}`))
      .map((s) => ({ ep: s.ep, seg: s.idx }))
    if (affected.length > AUTO_CONFIRM_MAX_SEGS) {
      addConfirm([`本次批量影响 ${affected.length} 段，超过自动确认上限 ${AUTO_CONFIRM_MAX_SEGS} 段`])
      requiresConfirm = true
    }
    if (adultSelected(draft, ctx)) requiresConfirm = true
    if (confirmReasons.length > 0) requiresConfirm = true
    const ackCodes = Array.from(new Set(warns.filter((w) => w.ackable).map((w) => w.code)))
    return {
      patch,
      targets,
      affected,
      unchanged,
      requiresConfirm,
      confirmReasons,
      needsAdult,
      estimatedSeconds,
      estimatedJobs,
      errors,
      warns,
      ackCodes,
      perSeg,
    }
  }

  /** 批量应用入口：先逐段预览，再打开确认弹窗（只改计划 / 应用并重跑）。 */
  const openBatchApply = async () => {
    if (!draft || !basePlan || !selectedSegs.length || batchBusy) return
    if (!dirty) {
      app.toast('草稿未改动', { tone: 'info', detail: '先调整槽位或从左侧选卡/套模板，再批量应用' })
      return
    }
    setBatchBusy('preview')
    setBatchApplyError(null)
    try {
      const pv = await buildBatchApplyPreview(selectedSegs)
      if (!pv.errors.length && !pv.affected.length) {
        app.toast('所选段无受影响变化', {
          tone: 'info',
          detail: '草稿改动对这些段已是当前生效值，或所选段不在改动范围；可改选其他段，或使用右侧「应用并重跑」按当前作用域应用。',
        })
        return
      }
      setBatchApplyPreview(pv)
      setBatchAckAll(false)
      setBatchRiskAck(false)
      setBatchAdultCheck(false)
      setBatchApplyKind(null)
      setBatchApplyOpen(true)
    } catch (e) {
      const err = isApiError(e) ? e : new ApiError('E_UNKNOWN', errorText(e))
      app.toast('批量应用预览失败（未应用任何变更）', {
        tone: 'danger',
        detail: `${err.code}：${err.message}${err.fix ? ` · ${err.fix}` : ''}`,
      })
    } finally {
      setBatchBusy(null)
    }
  }

  /** 批量应用：逐段 switchPlan(scope=segment)；失败即停并报告已成功段。 */
  const confirmBatchApply = async (apply: 'plan' | 'rerun') => {
    if (!draft || !basePlan || !batchApplyPreview || batchBusy) return
    const pv = batchApplyPreview
    if (pv.errors.length > 0 || pv.perSeg.length === 0) return
    const pendingAck = pv.ackCodes.filter((c) => !acks.has(c))
    const needsAdult = pv.needsAdult
    if (pendingAck.length > 0 && !batchAckAll) {
      app.toast('请先确认可确认警告', { tone: 'warn' })
      return
    }
    if (pv.requiresConfirm && !batchRiskAck) {
      app.toast('请先勾选「我了解本次影响范围与风险」', { tone: 'warn' })
      return
    }
    if (needsAdult && !batchAdultCheck) {
      app.toast('18+ 内容需 18+ 确认', { tone: 'warn', detail: '请勾选「我已年满 18 周岁」后重试' })
      return
    }
    const warnCodes = Array.from(new Set([...acks, ...pv.ackCodes]))
    const applicable = pv.perSeg
    setBatchBusy('apply')
    setBatchApplyKind(apply)
    setBatchApplyError(null)

    if (demo) {
      try {
        const applyKeys = new Set(applicable.map((p) => `${p.seg.ep}:${p.seg.idx}`))
        const stagesMap = new Map(applicable.map((p) => [`${p.seg.ep}:${p.seg.idx}`, p.stages]))
        const newPlan = draftToPlan(basePlan, draft, ctx)
        setSegments((prev) =>
          prev.map((seg) => {
            if (!applyKeys.has(`${seg.ep}:${seg.idx}`)) return seg
            const stages = stagesMap.get(`${seg.ep}:${seg.idx}`) ?? []
            const next: SegmentView = {
              ...seg,
              effective: {
                ...(seg.effective ?? {}),
                image_recipe: draft.image_recipe,
                video_recipe: draft.video_recipe,
              },
            }
            if (apply === 'rerun') {
              return {
                ...next,
                status: stages.includes('video') ? 'queued' : seg.status === 'failed' ? 'queued' : seg.status,
                stale: (seg.stale ?? []).filter((s) => !stages.includes(s.stage)),
                stage_states: {
                  ...(seg.stage_states ?? {}),
                  ...(stages.includes('video') ? { video: 'running' } : {}),
                  ...(stages.includes('finish') ? { finish: 'pending' } : {}),
                },
                overrides_count: (seg.overrides_count ?? 0) + 1,
                notes: `演示：已本地模拟批量应用${stages.includes('video') ? '并提交重跑' : ''}（旧版保留）`,
              }
            }
            return {
              ...next,
              status: 'stale',
              stale: (seg.stale ?? [])
                .filter((s) => !stages.includes(s.stage))
                .concat([{ stage: stages.includes('video') ? 'video' : 'prompts', reasons: ['只改计划：组合已切换，待重跑'] }]),
              stage_states: {
                ...(seg.stage_states ?? {}),
                ...(stages.includes('video') ? { video: 'stale' } : {}),
                ...(stages.includes('finish') ? { finish: 'stale' } : {}),
              },
              overrides_count: (seg.overrides_count ?? 0) + 1,
              notes: '演示：只改计划，已标记待重跑（不占 GPU）',
            }
          }),
        )
        for (const p of applicable) {
          demoAppliedRef.current[scopeKey({ kind: 'segment', ep: p.seg.ep, seg: p.seg.idx })] = newPlan
        }
        setBatchApplyOpen(false)
        setBatchApplyPreview(null)
        setBatchApplyKind(null)
        setBatchBusy(null)
        app.toast(`演示模式：本地模拟批量${apply === 'rerun' ? '应用并重跑' : '只改计划'} ${applicable.length} 段`, {
          tone: 'success',
          detail:
            apply === 'rerun'
              ? '逐段 scope=segment · 重跑受影响阶段 · 旧版保留'
              : '逐段 scope=segment · 标记待重跑（不占 GPU）· 旧版保留',
          scope: '未调用 /switch；演示数据不落盘',
        })
        return
      } catch (e) {
        setBatchApplyKind(null)
        setBatchBusy(null)
        setBatchApplyError(isApiError(e) ? e : new ApiError('E_UNKNOWN', errorText(e)))
        return
      }
    }

    let rev = revision
    let ok = 0
    let failed: { seg: SegmentView; err: unknown } | null = null
    const appliedKeys = new Set<string>()
    try {
      for (const item of applicable) {
        try {
          const payload: SwitchPayload = {
            scope: { kind: 'segment', ep: item.seg.ep, seg: item.seg.idx },
            patch: pv.patch,
            apply,
            apply_to: 'existing',
            base_revision: rev,
            confirm: true,
            ack_warnings: warnCodes,
            ...(needsAdult ? { adult_consent: { confirmed: true as const, version: 'v2' } } : {}),
          }
          const res = await switchPlan(pid, payload)
          rev = res.revision ?? rev
          ok += 1
          appliedKeys.add(`${item.seg.ep}:${item.seg.idx}`)
        } catch (e) {
          failed = { seg: item.seg, err: e }
          break
        }
      }
      if (ok > 0) {
        await reloadAfterSwitch({ revision: rev, applied: apply })
        await refreshJobs()
        await app.refreshQueue()
      }
      if (failed) {
        const err = isApiError(failed.err) ? failed.err : new ApiError('E_UNKNOWN', errorText(failed.err))
        const remaining = applicable.filter((p) => !appliedKeys.has(`${p.seg.ep}:${p.seg.idx}`))
        const remainingKeys = new Set(remaining.map((p) => `${p.seg.ep}:${p.seg.idx}`))
        setBatchApplyPreview((prev) =>
          prev
            ? {
                ...prev,
                targets: prev.targets.filter((s) => remainingKeys.has(`${s.ep}:${s.idx}`)),
                perSeg: remaining,
                affected: prev.affected.filter((a) => remainingKeys.has(`${a.ep}:${a.seg}`)),
              }
            : prev,
        )
        setBatchApplyError(err)
        setBatchApplyOpen(true)
        app.toast(`批量应用：已应用 ${ok} 段，${failed.seg.code} 失败`, {
          tone: 'danger',
          detail: `${err.code}：${err.message}${ok ? `；其余 ${remaining.length} 段未应用` : ''}${err.fix ? ` · ${err.fix}` : ''}`,
        })
        return
      }
      setBatchApplyOpen(false)
      setBatchApplyPreview(null)
      setBatchApplyError(null)
      app.toast(`已批量${apply === 'rerun' ? '应用并重跑' : '只改计划'} ${ok} 段`, {
        tone: 'success',
        detail: `逐段 scope=segment · ${applicable.map((p) => p.seg.code).join('、')} · 旧版保留 · revision ${rev ?? '—'}`,
        scope: `apply=${apply} · apply_to=existing${warnCodes.length ? ` · ack=${warnCodes.join(',')}` : ''}`,
      })
    } catch (e) {
      setBatchApplyError(isApiError(e) ? e : new ApiError('E_UNKNOWN', errorText(e)))
      setBatchApplyOpen(true)
    } finally {
      setBatchBusy(null)
      setBatchApplyKind(null)
    }
  }

  /** 批量重跑：缺关键帧先出关键帧；已有首帧的 force=true 重跑视频（旧版保留）。 */
  const batchRerun = async () => {
    if (!selectedSegs.length || batchBusy) return
    if (demo) {
      app.toast('演示模式：未调用后端', {
        tone: 'info',
        detail: `将批量重跑选中 ${selectedSegs.length} 段（缺关键帧先出关键帧；已有首帧强制重跑视频；旧版保留）`,
        scope: '演示数据不落盘',
      })
      return
    }
    const fresh = await fetchFreshProjectJobs()
    const ids = new Set(selectedSegs.map((s) => s.id))
    const activeIds = new Set(
      fresh
        .filter((j) => j.target_type === 'segment' && ids.has(String(j.target_id)) && ACTIVE_JOB_STATUSES.includes(j.status))
        .map((j) => String(j.target_id)),
    )
    const targets = selectedSegs.filter((s) => !activeIds.has(s.id))
    const skippedActive = selectedSegs.length - targets.length
    if (!targets.length) {
      app.toast('所选段均在排队/运行中', {
        tone: 'info',
        detail: '重跑会跳过已有排队/运行任务的段；如需取消请用「取消生成」，或等待当前任务结束后再重跑。',
      })
      return
    }
    const missingKf = targets.filter((s) => !s.selected?.keyframe_id)
    const withKf = targets.filter((s) => Boolean(s.selected?.keyframe_id))
    if (
      !window.confirm(
        `批量重跑选中的 ${targets.length} 段？${skippedActive ? `（另有 ${skippedActive} 段正在排队/运行，已跳过）` : ''}\n\n${
          missingKf.length
            ? `· 缺关键帧 ${missingKf.length} 段（${missingKf.map((s) => s.code).join('、')}）：先生成关键帧（新版本自动设为当前；完成后可再次批量重跑视频）\n`
            : ''
        }${
          withKf.length
            ? `· 已有首帧 ${withKf.length} 段（${withKf.map((s) => s.code).join('、')}）：force=true 重跑视频（新版本为候选，旧版保留）\n`
            : ''
        }\n单卡串行；旧版保留。`,
      )
    )
      return
    setBatchBusy('rerun')
    let kfEnqueued = 0
    try {
      const notes: string[] = []
      if (missingKf.length) {
        const body: Parameters<typeof generateKeyframes>[1] & { segment_ids: string[] } = {
          segment_ids: missingKf.map((s) => s.id),
          segs: missingKf.map((s) => ({ ep: s.ep, seg: s.idx })),
          force: true,
          confirm: true,
        }
        const res = await generateKeyframes(pid, body)
        kfEnqueued = res.job_ids?.length ?? 0
        notes.push(`关键帧 ${missingKf.length} 段（${kfEnqueued} 任务）`)
      }
      if (withKf.length) {
        const needPrompt = withKf.filter((s) => s.selected?.prompt_version == null)
        if (needPrompt.length) {
          const cres = await compilePrompts(pid, {
            segs: needPrompt.map((s) => ({ ep: s.ep, seg: s.idx })),
            force: false,
          })
          notes.push(`自动编译提示词 ${(cres.items ?? []).filter((i) => !i.reused).length} 段`)
        }
        const res = await generateVideo(pid, {
          segment_ids: withKf.map((s) => s.id),
          segments: withKf.map((s) => s.code),
          mode: 'continue',
          force: true,
          confirm: true,
        })
        notes.push(`视频 ${withKf.length} 段（${res.job_ids?.length ?? 0} 任务）`)
      }
      app.toast(`已受理：批量重跑 ${targets.length} 段`, {
        tone: 'success',
        detail: `${notes.join(' · ')} · 旧版保留${missingKf.length && !withKf.length ? '；关键帧完成后可再次批量重跑视频' : ''}`,
        scope: 'force=true · 单卡串行',
      })
      await refreshJobs()
      await app.refreshQueue()
      await refreshSegments()
    } catch (e) {
      const err = isApiError(e) ? e : new ApiError('E_UNKNOWN', errorText(e))
      const partial = kfEnqueued > 0 ? `关键帧 ${missingKf.length} 段已入队（${kfEnqueued} 任务）；` : ''
      if (err.code === 'E_VALIDATION') {
        app.toast('批量重跑未提交', {
          tone: 'warn',
          detail: `${partial}${err.message}${err.fix ? ` · ${err.fix}` : ''}。可先补齐提示词/首帧，或到资产页生成参考图。`,
        })
      } else {
        toastErr(`${partial ? '部分已入队，其余' : ''}批量重跑失败（未提交）`, e)
      }
      if (kfEnqueued > 0) {
        await refreshJobs()
        await app.refreshQueue()
        await refreshSegments()
      }
    } finally {
      setBatchBusy(null)
    }
  }

  const batchCancel = async () => {
    if (!selectedSegs.length || batchBusy) return
    if (demo) {
      app.toast('演示模式：未调用后端', {
        tone: 'info',
        detail: `将取消选中 ${selectedSegs.length} 段的排队/运行中任务（旧版保留）`,
        scope: '演示数据不落盘',
      })
      return
    }
    const fresh = await fetchFreshProjectJobs()
    const ids = new Set(selectedSegs.map((s) => s.id))
    const active = fresh.filter(
      (j) => j.target_type === 'segment' && ids.has(String(j.target_id)) && ACTIVE_JOB_STATUSES.includes(j.status),
    )
    if (!active.length) {
      app.toast('没有可取消的任务', {
        tone: 'info',
        detail: `选中 ${selectedSegs.length} 段当前没有排队/提交中/运行中的任务（可能已完成或尚未提交）`,
      })
      await refreshJobs()
      return
    }
    if (
      !window.confirm(
        `取消选中段当前的 ${active.length} 个排队/运行中任务？\n\n${jobBriefLines(active)}\n\n排队任务立即取消；运行中任务会请求中断 ComfyUI（需等待确认）；旧版保留。`,
      )
    )
      return
    setBatchBusy('cancel')
    try {
      const res = await cancelJobsBatch(
        active.map((j) => j.id),
        { confirm: true },
      )
      app.toast(`批量取消：已取消 ${res.cancelled} 个任务`, {
        tone: res.errors.length ? 'warn' : 'success',
        detail: `请求中断 ${res.requested} · 跳过 ${res.skipped?.length ?? 0} · 失败 ${res.errors.length}${
          res.errors.length ? `（${res.errors.slice(0, 2).map((e) => e.error).join('；')}）` : ''
        } · 旧版保留`,
      })
      await refreshJobs()
      await app.refreshQueue()
      await refreshSegments()
    } catch (e) {
      toastErr('批量取消任务失败', e)
    } finally {
      setBatchBusy(null)
    }
  }

  const batchRetry = async () => {
    if (!selectedSegs.length || batchBusy) return
    if (demo) {
      app.toast('演示模式：未调用后端', {
        tone: 'info',
        detail: `将重试选中 ${selectedSegs.length} 段的失败/中断任务（新 job；旧任务保留）`,
        scope: '演示数据不落盘',
      })
      return
    }
    const fresh = await fetchFreshProjectJobs()
    const ids = new Set(selectedSegs.map((s) => s.id))
    const targets = fresh.filter(
      (j) =>
        j.target_type === 'segment' && ids.has(String(j.target_id)) && ['failed', 'interrupted'].includes(j.status),
    )
    if (!targets.length) {
      app.toast('没有可重试的失败任务', {
        tone: 'info',
        detail: `选中 ${selectedSegs.length} 段当前没有 failed/interrupted 任务；已取消任务可重新生成，或到运行中心查看。`,
      })
      await refreshJobs()
      return
    }
    if (
      targets.length > AUTO_CONFIRM_MAX_SEGS &&
      !window.confirm(
        `重试选中段的 ${targets.length} 个失败/中断任务？\n\n${jobBriefLines(targets)}\n\n每个任务会新建 queued job（旧任务/旧版保留）；单卡串行。`,
      )
    )
      return
    setBatchBusy('retry')
    try {
      const res = await retryJobsBatch(
        targets.map((j) => j.id),
        { confirm: true },
      )
      app.toast(`批量重试：成功 ${res.retried} 个`, {
        tone: res.errors.length ? 'warn' : 'success',
        detail: `跳过 ${res.skipped?.length ?? 0} · 失败 ${res.errors.length}${
          res.errors.length ? `（${res.errors.slice(0, 2).map((e) => e.error).join('；')}）` : ''
        } · 旧版保留`,
      })
      await refreshJobs()
      await app.refreshQueue()
      await refreshSegments()
    } catch (e) {
      toastErr('批量重试失败', e)
    } finally {
      setBatchBusy(null)
    }
  }

  /* -------------------------------------------------------- 另存 / 我的组合 */
  const customRecipes = useMemo(() => customRecipesOf(recipes), [recipes])

  const defaultNameFor = useCallback(
    (kind: CustomRecipeKind): string => {
      if (!draft) return kind === 'video' ? '我的视频组合' : '我的图像组合'
      const base = kind === 'video' ? recipeLabel(recipes, draft.video_recipe) : recipeLabel(recipes, draft.image_recipe)
      return `${base || (kind === 'video' ? '视频组合' : '图像组合')} · 自定义`
    },
    [draft, recipes],
  )

  const openSaveDialog = (kind: CustomRecipeKind = 'video') => {
    if (!draft) return
    setSaveKind(kind)
    setSaveName(defaultNameFor(kind))
    setSaveIncludeLocks(locks.size > 0)
    setSaveAndApply(false)
    setSaveError(null)
    setSaveOpen(true)
  }

  const changeSaveKind = (kind: CustomRecipeKind) => {
    setSaveKind(kind)
    setSaveName(defaultNameFor(kind))
    setSaveError(null)
  }

  const closeSaveDialog = useCallback(() => {
    if (saving) return
    setSaveOpen(false)
    setSaveError(null)
  }, [saving])

  const saveCombo = async () => {
    if (!draft || !basePlan || saving) return
    const name = saveName.trim()
    if (!name) {
      setSaveError('请填写组合名称')
      return
    }
    const includeLocks = saveIncludeLocks
    const applyAfter = saveAndApply && errors.length === 0
    const localDraft: PlanDraft = { ...draft, video_loras: [...draft.video_loras] }
    const baseLocks = includeLocks ? Array.from(locks) : []
    setSaving(true)
    setSaveError(null)

    if (demo) {
      const combo: SavedCombo = {
        id: `my_${Date.now().toString(36)}`,
        name,
        createdAt: new Date().toISOString(),
        baseRecipe: draft.video_recipe,
        locks: baseLocks,
        draft: localDraft,
        patch: buildPatch(draft, basePlan, ctx),
        note: `演示模式 · ${scopeText} · 草稿改 ${diffs.length} 项`,
      }
      app.saveMyCombo(combo)
      setSaving(false)
      setSaveOpen(false)
      setLeftTab('mine')
      app.toast(`已另存为我的组合「${name}」`, {
        tone: 'success',
        detail: `槽位 ${ALL_SLOT_KEYS.length} 个 · 锁定 ${combo.locks.length} 个 · 仅保存在本地`,
        scope: '演示模式：不调用后端、不写 DB',
      })
      if (saveAndApply) {
        if (dirty) setApplyAction('rerun')
        else app.toast('草稿未改动，无需应用', { tone: 'info' })
      }
      return
    }

    let saved: Recipe
    try {
      saved = await saveNewCustomRecipe(saveKind, (id) =>
        buildCustomRecipe({ kind: saveKind, id, name, draft, recipes, models, locks: baseLocks }),
      )
    } catch (e) {
      if (!isApiError(e)) {
        // 构造失败（例如图像 recipe 不存在）：保留弹窗并明确提示，不静默降级。
        setSaving(false)
        setSaveError(errorText(e))
        return
      }
      // 后端不可用/保存失败：本地兜底，但明确告知未写入组合库。
      const combo: SavedCombo = {
        id: `my_${Date.now().toString(36)}`,
        name,
        createdAt: new Date().toISOString(),
        baseRecipe: draft.video_recipe,
        locks: baseLocks,
        draft: localDraft,
        patch: buildPatch(draft, basePlan, ctx),
        note: `后端保存失败 · 仅本地 · ${scopeText}`,
      }
      app.saveMyCombo(combo)
      setSaving(false)
      setSaveOpen(false)
      setLeftTab('mine')
      app.toast('后端保存失败，已降级保存到本地「我的组合」', {
        tone: 'warn',
        detail: errorText(e),
        scope: '本地兜底：仅当前浏览器可见；后端恢复后可重新另存到组合库',
      })
      return
    }

    const savedId = saved.id
    let nextRecipes = recipes
    try {
      nextRecipes = await listRecipes()
    } catch {
      nextRecipes = [...recipes.filter((r) => r.id !== saved.id), saved]
    }
    setRecipes(nextRecipes)
    const nextDraft: PlanDraft = saveKind === 'video' ? { ...localDraft, video_recipe: savedId } : { ...localDraft, image_recipe: savedId }
    const combo: SavedCombo = {
      id: `my_${Date.now().toString(36)}`,
      name,
      createdAt: new Date().toISOString(),
      baseRecipe: saveKind === 'video' ? savedId : draft.video_recipe,
      locks: baseLocks,
      draft: nextDraft,
      patch: buildPatch(draft, basePlan, ctx),
      note: `组合库 ${savedId} · ${scopeText} · 草稿改 ${diffs.length} 项`,
    }
    app.saveMyCombo(combo)
    setSaving(false)
    setSaveOpen(false)
    setLeftTab('mine')
    app.toast(`已保存到组合库「${name}」`, {
      tone: 'success',
      detail: `recipe ${savedId} · ${saveKind === 'video' ? '视频' : '图像'}组合 · 已写入后端 templates(kind=recipe) · 可在「组合卡」/「我的」套用`,
      scope: 'POST /api/recipes · builtin=false',
    })
    if (applyAfter) {
      pushDraft(nextDraft)
      setApplyAction('rerun')
    } else if (saveAndApply && errors.length > 0) {
      app.toast(`已保存，但当前草稿有 ${errors.length} 项硬拦错误`, {
        tone: 'warn',
        detail: `修复后才能应用：${errors.map((e) => e.code).join('、')}`,
      })
    }
  }

  const applySavedCombo = (saved: SavedCombo) => {
    if (!draft) return
    const next: PlanDraft = { ...draft, video_loras: [...draft.video_loras] }
    const changed: SlotKey[] = []
    const skipped: SlotKey[] = []
    for (const key of ALL_SLOT_KEYS) {
      const target = saved.draft[key]
      if (target === undefined) continue
      if (sameSlotValue(key, next[key], target)) continue
      if (locks.has(key)) {
        skipped.push(key)
        continue
      }
      ;(next as unknown as Record<string, unknown>)[key] = target
      changed.push(key)
    }
    if (!changed.length) {
      app.toast('未改动：相关槽位已锁定或与当前一致', { tone: 'info' })
      return
    }
    pushDraft(next)
    app.toast(`已套用我的组合「${saved.name}」`, {
      tone: 'info',
      detail: `改动 ${changed.length} 项${skipped.length ? ` · 保留 ${skipped.length} 个锁定槽位` : ''}`,
    })
  }

  /* ------------------------------------------------------------ 导入 / 导出 */
  const exportCombo = () => {
    if (!draft || !basePlan) return
    const name = `${recipeLabel(recipes, draft.video_recipe)} · 草稿`
    const payload = {
      schema_version: '1',
      kind: 'manjucombo',
      name,
      definition: { ...draft, locks: Array.from(locks) },
      dependencies: {
        image_recipe: draft.image_recipe,
        video_recipe: draft.video_recipe,
        style: draft.style,
        base: draft.video_base,
        loras: draft.video_loras.map((l) => l.name),
      },
      overrides: buildPatch(draft, basePlan, ctx),
      provenance: {
        exported_at: new Date().toISOString(),
        app: 'manju-workbench',
        note: '导出不含 token / 绝对秘密路径；导入前先预览 schema/缺件/冲突',
      },
    }
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `${name.replace(/[\\/:*?"<>|]/g, '_')}.manjucombo.json`
    document.body.appendChild(a)
    a.click()
    a.remove()
    URL.revokeObjectURL(url)
    app.toast('已导出组合文件', { tone: 'success', detail: `${a.download} · 含 schema_version / 依赖 / overrides / 许可来源` })
  }

  const onImportFile = (file: File | null) => {
    if (!file) return
    const reader = new FileReader()
    reader.onload = () => {
      try {
        const raw = JSON.parse(String(reader.result ?? '{}')) as Record<string, unknown>
        const def = (raw.definition ?? {}) as Partial<PlanDraft> & { locks?: string[] }
        const payload: ImportComboPayload = {
          schema_version: raw.schema_version != null ? String(raw.schema_version) : undefined,
          kind: raw.kind != null ? String(raw.kind) : undefined,
          name: raw.name != null ? String(raw.name) : file.name.replace(/\.manjucombo\.json$/i, ''),
          definition: def,
          dependencies: (raw.dependencies ?? {}) as Record<string, unknown>,
          overrides: (raw.overrides ?? {}) as Record<string, unknown>,
          provenance: (raw.provenance ?? {}) as Record<string, unknown>,
          raw,
        }
        setImportPayload(payload)
        setImportOpen(true)
      } catch (e) {
        app.toast('导入失败：文件不是合法 JSON', { tone: 'danger', detail: e instanceof Error ? e.message : String(e) })
      }
    }
    reader.readAsText(file)
    if (fileRef.current) fileRef.current.value = ''
  }

  const doImport = (name: string, payload: ImportComboPayload) => {
    if (!draft) return
    const def = (payload.definition ?? {}) as Partial<PlanDraft> & { locks?: SlotKey[] }
    const merged: PlanDraft = {
      ...draft,
      ...def,
      video_loras: Array.isArray(def.video_loras) ? def.video_loras : draft.video_loras,
    }
    const combo: SavedCombo = {
      id: `my_${Date.now().toString(36)}`,
      name,
      createdAt: new Date().toISOString(),
      baseRecipe: merged.video_recipe,
      locks: Array.isArray(def.locks) ? def.locks : [],
      draft: merged,
      patch: {},
      note: `导入 · 来源 ${String((payload.provenance as { app?: string } | undefined)?.app ?? '未知')}`,
    }
    app.saveMyCombo(combo)
    setImportOpen(false)
    setLeftTab('mine')
    app.toast(`已导入为我的组合「${name}」`, { tone: 'success', detail: '不自动应用；在「我的」中点击套用' })
  }

  /* ------------------------------------------------------------ 渲染 */
  if (loading) {
    return (
      <div className="page combo-page">
        <div className="combo-skeleton">
          <Skeleton width="40%" height={28} />
          <Skeleton width="100%" height={48} radius={12} />
          <div className="combo-skeleton__cols">
            <Skeleton height={480} radius={12} />
            <Skeleton height={480} radius={12} />
            <Skeleton height={480} radius={12} />
          </div>
        </div>
      </div>
    )
  }

  if (fatal || !project || !draft || !basePlan) {
    return (
      <div className="page">
        <ErrorCard
          title="无法打开 Combo Studio"
          error={fatal ?? { message: '项目或计划数据缺失' }}
          onRetry={() => navigate(`/p/${pid}/combo`, { replace: true })}
          actions={
            <>
              <Button size="sm" variant="ghost" icon="arrowLeft" onClick={() => navigate('/')}>
                返回项目列表
              </Button>
              {!isDemoProjectId(pid) ? (
                <Button size="sm" variant="ghost" icon="sparkles" onClick={() => navigate('/p/p_dusk_archive/combo')}>
                  打开演示项目
                </Button>
              ) : null}
            </>
          }
        />
      </div>
    )
  }

  const videoList = videoRecipes(recipes).filter((r) => {
    if (recipeFilter === 'mvp') return recipeIsMvp(r)
    if (recipeFilter === 'adult') return r.content_rating === 'adult'
    if (recipeFilter === 'custom') return r.builtin === false
    return true
  })
  const imageList = imageRecipes(recipes).filter((r) => {
    if (recipeFilter === 'mvp') return recipeIsMvp(r)
    if (recipeFilter === 'adult') return r.content_rating === 'adult'
    if (recipeFilter === 'custom') return r.builtin === false
    return true
  })
  const effectivePreview = preview?.plan ?? basePlan
  const planHash = String(effectivePreview.plan_hash ?? '—')

  const openApply = (kind: 'rerun' | 'plan') => {
    if (!dirty) {
      app.toast('草稿未改动', { tone: 'info', detail: '先调整槽位或从左侧选卡/套模板' })
      return
    }
    if (errors.length > 0) {
      app.toast(`仍有 ${errors.length} 项硬拦错误，修复后才能应用`, {
        tone: 'danger',
        detail: errors.map((e) => e.code).join('、'),
      })
      return
    }
    setSwitchError(null)
    setApplyAction(kind)
    setRightOpen(false)
  }

  /* 批量应用确认弹窗的派生校验状态 */
  const batchPendingAck = batchApplyPreview ? batchApplyPreview.ackCodes.filter((c) => !acks.has(c)) : []
  const batchNeedsAdult = Boolean(batchApplyPreview?.needsAdult)
  const batchNeedsRisk = Boolean(batchApplyPreview?.requiresConfirm)
  const batchCanApply = Boolean(
    batchApplyPreview &&
      batchApplyPreview.errors.length === 0 &&
      batchApplyPreview.perSeg.length > 0 &&
      (!batchNeedsAdult || batchAdultCheck) &&
      (!batchNeedsRisk || batchRiskAck) &&
      (batchPendingAck.length === 0 || batchAckAll) &&
      batchBusy === null,
  )
  const batchImpactView: ImpactView | null = batchApplyPreview
    ? {
        affected: batchApplyPreview.affected,
        unchanged: batchApplyPreview.unchanged,
        requiresConfirm: batchApplyPreview.requiresConfirm,
        confirmReasons: batchApplyPreview.confirmReasons,
        estimatedSeconds: batchApplyPreview.estimatedSeconds,
        estimatedJobs: batchApplyPreview.estimatedJobs,
        source: demo ? 'local' : 'server',
      }
    : null

  return (
    <div className="page combo-page">
      <div className="combo__head">
        <div className="combo__heading">
          <div className="combo__eyebrow">
            <Icon name="layers" size={13} /> Combo Studio
            {demo ? <Badge tone="violet" size="sm">演示</Badge> : null}
            {project.content_rating === 'adult' ? <Badge tone="danger" size="sm">18+</Badge> : null}
          </div>
          <h1 className="combo__title">{project.title}</h1>
          <div className="combo__sub">
            <span>
              <Icon name="folder" size={12} /> {project.type ?? '漫剧'}
            </span>
            <span>
              <Icon name="film" size={12} /> {episodeCount(project)} 集 · {segments.length} 段
            </span>
            <span>
              <Icon name="key" size={12} /> revision {revision ?? '—'}
            </span>
          </div>
        </div>
        <div className="combo__head-actions">
          <Button size="sm" variant="ghost" icon="refresh" onClick={() => navigate(`/p/${pid}/combo`, { replace: true })} title="重新加载项目与计划">
            刷新
          </Button>
          <Button size="sm" variant="secondary" icon="home" onClick={() => navigate(`/p/${pid}`)}>
            项目总览
          </Button>
        </div>
      </div>

      {demo ? (
        <DemoBanner
          title="演示项目 · 本地数据"
          description={
            <>
              「{project.title}」为演示数据；{pid === 'p_dusk_archive' ? 'seg04 含旧段覆盖（TURBO + Pika），打开即演示 C01 拦截 / 修复 / 迁移向导 / 影响。' : '可自由切换作用域与槽位查看校验、影响与 18+ 流程。'}
              应用/只改计划仅在浏览器本地模拟，不调用后端、不落盘。
            </>
          }
          onRetry={() => navigate(`/p/${pid}/combo`, { replace: true })}
          onSettings={() => navigate('/settings')}
        />
      ) : previewError ? (
        <InlineNote tone="warn">
          服务端预览不可用（{previewError}）；当前校验/影响为本地估算，应用时以服务端校验为准。
        </InlineNote>
      ) : null}

      {/* 作用域行 */}
      <div className="combo__scopebar">
        <ScopePicker
          scope={scope}
          onChange={(next) => void changeScope(next)}
          segments={segments}
          episodes={episodeCount(project) || 1}
          disabled={scopeLoading || switching}
        />
        <div className="combo__scope-actions">
          {scopeLoading ? (
            <span className="combo__scope-loading">
              <Icon name="loader" size={13} className="spin" /> 读取作用域计划…
            </span>
          ) : null}
          <Badge tone={dirty ? 'accent' : 'neutral'} size="sm">
            草稿改 {diffs.length} 项
          </Badge>
          <Button size="sm" variant="ghost" icon="rotate" onClick={resetDraft} disabled={!dirty || switching} title="放弃草稿，恢复生效计划">
            重置草稿
          </Button>
          <Button
            size="sm"
            variant="secondary"
            icon="sliders"
            className="combo__right-toggle only-narrow"
            onClick={() => setRightOpen(true)}
          >
            影响 / 应用{affectedCount > 0 ? `（${affectedCount}）` : ''}
          </Button>
        </div>
      </div>

      {/* 批量选段（与上方作用域独立：逐段 scope=segment 应用/重跑/取消/重试） */}
      <section className="combo__scopebar" aria-label="批量选择段" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 8 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <span className="scope-picker__label">
            <Icon name="checkCircle" size={13} /> 批量选段
          </span>
          <Checkbox
            checked={segments.length > 0 && batchSel.allSelected}
            indeterminate={batchSel.someSelected && !batchSel.allSelected}
            disabled={!segments.length}
            onChange={(checked) => {
              if (checked) batchSel.selectAll()
              else batchSel.clear()
            }}
            label={`全选（${segments.length}）`}
            ariaLabel="全选当前段表用于批量操作"
          />
          {selectedSegs.length ? (
            <Button size="sm" variant="ghost" icon="x" onClick={batchSel.clear}>
              清空
            </Button>
          ) : null}
          <span className="muted">
            已选 {selectedSegs.length}/{segments.length} 段 · 勾选后可批量应用当前草稿（逐段 scope=segment）/ 重跑视频 / 取消 / 重试
          </span>
          <span style={{ marginLeft: 'auto', display: 'inline-flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
            {app.queue?.comfy?.external_busy ? (
              <Badge tone="warn" size="sm">ComfyUI 外部占用</Badge>
            ) : app.queue?.comfy?.own_busy ? (
              <Badge tone="info" size="sm">ComfyUI 平台任务运行中</Badge>
            ) : null}
            {selectedActiveJobs.length ? <Badge tone="info" size="sm">排队/运行中 {selectedActiveJobs.length}</Badge> : null}
            {selectedRetryableJobs.length ? <Badge tone="danger" size="sm">失败/中断 {selectedRetryableJobs.length}</Badge> : null}
          </span>
        </div>
        {segments.length ? (
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px 10px', maxHeight: 108, overflowY: 'auto', padding: '2px 2px' }}>
            {segments.map((s) => (
              <Checkbox
                key={s.id}
                checked={batchSel.selected.has(s.id)}
                onChange={(checked) => batchSel.toggle(s.id, checked)}
                label={
                  <span>
                    <span className="mono">{s.code}</span>
                    {s.title ? <span className="muted"> · {s.title}</span> : null}
                  </span>
                }
                ariaLabel={`选择段 ${s.code} 用于批量操作`}
              />
            ))}
          </div>
        ) : (
          <div className="muted">还没有段表；先到「剧本与分镜」建段。</div>
        )}
        <BatchBar
          sticky={false}
          count={selectedSegs.length}
          total={segments.length}
          label="段"
          names={selectedSegs.map((s) => s.code).join('、')}
          onClear={batchSel.clear}
          onSelectAll={batchSel.selectAll}
          allSelected={batchSel.allSelected}
          someSelected={batchSel.someSelected}
          ariaLabel="Combo Studio 批量操作"
          actions={[
            {
              key: 'apply',
              label: '批量应用当前组合',
              icon: 'layers',
              variant: 'primary',
              onClick: () => void openBatchApply(),
              loading: batchBusy === 'preview' || batchBusy === 'apply',
              disabled: !dirty || batchBusy !== null || selectedSegs.length === 0,
              title: !dirty
                ? '草稿未改动：先调整槽位/选卡，再批量应用'
                : '把当前草稿 patch 逐段应用到选中段（scope=segment）；弹窗预览影响并确认（只改计划 / 应用并重跑）',
            },
            {
              key: 'rerun',
              label: '批量重跑视频',
              icon: 'refresh',
              onClick: () => void batchRerun(),
              loading: batchBusy === 'rerun',
              disabled: batchBusy !== null || selectedSegs.length === 0,
              title: '对选中段强制重跑：缺关键帧先出关键帧；已有首帧的 force=true 重跑视频（旧版保留；需确认）',
            },
            {
              key: 'cancel',
              label: `取消生成${selectedActiveJobs.length ? `（${selectedActiveJobs.length}）` : ''}`,
              icon: 'x',
              onClick: () => void batchCancel(),
              loading: batchBusy === 'cancel',
              disabled: batchBusy !== null || selectedSegs.length === 0,
              title: '取消选中段当前排队/提交中/运行中的任务（跨阶段；需确认；旧版保留）',
            },
            {
              key: 'retry',
              label: `重试失败${selectedRetryableJobs.length ? `（${selectedRetryableJobs.length}）` : ''}`,
              icon: 'rotate',
              onClick: () => void batchRetry(),
              loading: batchBusy === 'retry',
              disabled: batchBusy !== null || selectedSegs.length === 0,
              title: `重试选中段 failed/interrupted 任务（新 job；>${AUTO_CONFIRM_MAX_SEGS} 个先确认；旧任务/旧版保留）`,
            },
          ]}
          hint={
            <>
              {!dirty
                ? '草稿未改动：先调整槽位/选卡；批量应用只对「选中段」逐段写 override（scope=segment），不改变项目默认/当前作用域。'
                : '批量应用会逐段写 override（scope=segment），不改变项目默认/当前作用域；弹窗中可选「只改计划」或「应用并重跑」。'}
              {errors.length > 0 ? ` 当前草稿有 ${errors.length} 项硬拦错误，批量应用预览会拦截并提示。` : ''}
              {selectedSegs.length ? ` 已选 ${selectedSegs.length} 段。` : ''}
            </>
          }
        />
      </section>

      {/* 三栏 */}
      <div className="combo__grid">
        {/* 左：组合卡 / 模板 / 我的 */}
        <aside className="combo__left" aria-label="组合卡与模板">
          <div className="combo__panel-head">
            <Tabs
              variant="pill"
              ariaLabel="组合来源"
              value={leftTab}
              onChange={(v) => setLeftTab(v as 'combos' | 'templates' | 'mine')}
              items={[
                { key: 'combos', label: '组合卡', icon: 'layers' },
                { key: 'templates', label: '模板', icon: 'book' },
                { key: 'mine', label: '我的', icon: 'star', count: app.myCombos.length + customRecipes.length || undefined },
              ]}
            />
            <div className="combo__panel-tools">
              <IconButton size="sm" icon="upload" label="导入组合（.manjucombo.json）" onClick={() => fileRef.current?.click()} />
              <IconButton size="sm" icon="download" label="导出当前组合" onClick={exportCombo} />
              <input
                ref={fileRef}
                type="file"
                accept=".json,.manjucombo.json,application/json"
                className="visually-hidden"
                onChange={(e) => onImportFile(e.target.files?.[0] ?? null)}
              />
            </div>
          </div>

          {leftTab === 'combos' ? (
            <>
              <div className="combo__filter">
                <Segmented
                  size="sm"
                  ariaLabel="组合筛选"
                  options={[
                    { value: 'all', label: '全部' },
                    { value: 'mvp', label: 'MVP' },
                    { value: 'adult', label: '18+' },
                    { value: 'custom', label: '自定义' },
                  ]}
                  value={recipeFilter}
                  onChange={(v) => setRecipeFilter(v as 'all' | 'mvp' | 'adult' | 'custom')}
                />
                <span className="combo__filter-count">{videoList.length + imageList.length} 个</span>
              </div>
              <div className="combo__list">
                <div className="combo__list-group">
                  <div className="combo__list-title">
                    <Icon name="video" size={13} /> 视频组合
                    <span className="combo__list-hint">选卡 = 套用底模/LoRA/步数/尺寸（锁定槽位保留）</span>
                  </div>
                  {videoList.map((r) => {
                    const active = r.id === draft.video_recipe
                    return (
                      <ComboCard
                        key={r.id}
                        title={r.ui?.label ?? r.name}
                        subtitle={r.ui?.summary ?? r.name}
                        recipeId={r.id}
                        badges={comboBadges(r)}
                        active={active}
                        tone={recipeIsMissing(r) ? 'missing' : r.content_rating === 'adult' ? 'adult' : 'default'}
                        icon="video"
                        onClick={() => applyRecipeCard(r, 'video')}
                        meta={<span className="combo-card__metarow">{recipeMeta(r)}</span>}
                        titleAttr={`${r.name}（${r.id}）· 点击套用${active ? ' · 当前' : ''}`}
                      />
                    )
                  })}
                </div>
                <div className="combo__list-group">
                  <div className="combo__list-title">
                    <Icon name="image" size={13} /> 图像组合
                  </div>
                  {imageList.map((r) => {
                    const active = r.id === draft.image_recipe
                    return (
                      <ComboCard
                        key={r.id}
                        title={r.ui?.label ?? r.name}
                        subtitle={r.ui?.summary ?? r.name}
                        recipeId={r.id}
                        badges={comboBadges(r)}
                        active={active}
                        tone={r.content_rating === 'adult' ? 'adult' : 'default'}
                        icon="image"
                        onClick={() => applyRecipeCard(r, 'image')}
                        meta={<span className="combo-card__metarow">{recipeMeta(r)}</span>}
                        titleAttr={`${r.name}（${r.id}）· 点击套用${active ? ' · 当前' : ''}`}
                      />
                    )
                  })}
                </div>
                <div className="combo__list-note">
                  <Icon name="info" size={12} /> 缺件组合标灰/禁出片；候选/参考需确认；18+ 组合需 18+ 确认且 content_rating=adult。
                </div>
              </div>
            </>
          ) : null}

          {leftTab === 'templates' ? (
            <>
              <div className="combo__filter">
                <span className="combo__filter-note">内置模板只读 · 套用会带出画风/组合/运动（锁定槽位保留）</span>
              </div>
              <div className="combo__list">
                {templates.length === 0 ? (
                  <EmptyState compact icon="book" title="暂无模板" description="registry/templates 尚未加载" />
                ) : (
                  templates.map((t) => (
                    <TemplateCard key={t.id} tpl={t} ctx={ctx} onClick={() => applyTemplateCard(t)} />
                  ))
                )}
                <div className="combo__list-note">
                  <Icon name="book" size={12} /> 内置模板支持套用与从模板新建；组合文件支持导出与导入预览。
                  <button type="button" className="link-btn" onClick={() => navigate('/new')}>
                    从模板新建项目 →
                  </button>
                </div>
              </div>
            </>
          ) : null}

          {leftTab === 'mine' ? (
            <div className="combo__list">
              {customRecipes.length > 0 ? (
                <div className="combo__list-group">
                  <div className="combo__list-title">
                    <Icon name="save" size={13} /> 组合库 · 自定义 recipe
                    <span className="combo__list-hint">已保存到后端 DB；刷新/换浏览器仍在</span>
                  </div>
                  {customRecipes.map((r) => {
                    const active = r.id === (r.kind === 'image' ? draft.image_recipe : draft.video_recipe)
                    return (
                      <ComboCard
                        key={r.id}
                        title={r.ui?.label ?? r.name}
                        subtitle={r.ui?.summary ?? r.name}
                        recipeId={r.id}
                        badges={comboBadges(r)}
                        active={active}
                        tone={recipeIsMissing(r) ? 'missing' : r.content_rating === 'adult' ? 'adult' : 'default'}
                        icon={r.kind === 'image' ? 'image' : 'video'}
                        onClick={() => applyRecipeCard(r, r.kind === 'image' ? 'image' : 'video')}
                        meta={<span className="combo-card__metarow">{recipeMeta(r)}</span>}
                        titleAttr={`${r.name}（${r.id}）· 点击套用${active ? ' · 当前' : ''}`}
                      />
                    )
                  })}
                </div>
              ) : null}
              <div className="combo__list-group">
                <div className="combo__list-title">
                  <Icon name="star" size={13} /> 本地草稿组合
                  <span className="combo__list-hint">浏览器 localStorage 兜底；含槽位/锁定/overrides</span>
                </div>
                {app.myCombos.length === 0 ? (
                  customRecipes.length === 0 ? (
                    <EmptyState
                      compact
                      icon="star"
                      title="还没有保存的组合"
                      description="在右侧「另存为我的组合」保存当前槽位、锁定与 overrides；会同时写入后端组合库与本地兜底，另存不应用。"
                      action={
                        <Button size="sm" variant="secondary" icon="save" onClick={() => openSaveDialog('video')}>
                          另存当前草稿
                        </Button>
                      }
                    />
                  ) : (
                    <div className="combo__list-note">
                      <Icon name="info" size={12} /> 还没有本地草稿组合；点击「另存为我的组合」可同时写入组合库与本地。
                    </div>
                  )
                ) : (
                  app.myCombos.map((saved) => (
                    <div key={saved.id} className="my-combo">
                      <button type="button" className="my-combo__main" onClick={() => applySavedCombo(saved)} title="套用到当前草稿（锁定槽位保留）">
                        <span className="my-combo__top">
                          <span className="my-combo__name">{saved.name}</span>
                          <Icon name="arrowRight" size={13} />
                        </span>
                        <span className="my-combo__meta">
                          <Badge tone="neutral" size="sm">{recipeShort(saved.baseRecipe)}</Badge>
                          {saved.locks.length ? <Badge tone="violet" size="sm">锁 {saved.locks.length}</Badge> : null}
                          <span className="muted">{saved.note ?? ''}</span>
                        </span>
                      </button>
                      <IconButton
                        size="sm"
                        icon="trash"
                        label={`删除我的组合「${saved.name}」`}
                        onClick={() => {
                          app.deleteMyCombo(saved.id)
                          app.toast(`已删除我的组合「${saved.name}」`, { tone: 'info' })
                        }}
                      />
                    </div>
                  ))
                )}
              </div>
              <div className="combo__list-note">
                <Icon name="info" size={12} /> 组合库（后端 templates kind=recipe）与本地「我的」同时保存；自定义底模/LoRA 仍受 C01/C08/C09/C13 校验。点击套用后仍需确认应用。
              </div>
            </div>
          ) : null}
        </aside>

        {/* 中：生效计划 + 槽位 + 校验 */}
        <section className="combo__mid" aria-label="槽位与校验">
          {errors.length > 0 ? (
            <div className="combo__alert" role="alert">
              <span className="combo__alert-icon">
                <Icon name="alertTriangle" size={18} />
              </span>
              <div className="combo__alert-body">
                <div className="combo__alert-title">
                  校验未通过 · {errors.length} 项硬拦错误
                  <span>修复后才能应用；硬拦错误不可 force</span>
                </div>
                <ul>
                  {errors.slice(0, 2).map((e, i) => (
                    <li key={i}>
                      <span className="val-code">{e.code}</span> {e.message}
                    </li>
                  ))}
                  {errors.length > 2 ? <li className="muted">… 还有 {errors.length - 2} 项，见下方校验列表</li> : null}
                </ul>
              </div>
              <div className="combo__alert-actions">
                {errors.some((e) => e.fixAction) ? (
                  <Button size="sm" variant="primary" icon="wand" onClick={fixAll}>
                    一键修复（{errors.filter((e) => e.fixAction).length}）
                  </Button>
                ) : null}
                {errors.some((e) => e.code === 'C01') ? (
                  <Button size="sm" variant="secondary" icon="gitBranch" onClick={() => setMigrationOpen(true)}>
                    迁移向导
                  </Button>
                ) : null}
                <Button
                  size="sm"
                  variant="ghost"
                  icon="chevronDown"
                  onClick={() => document.getElementById('combo-validation')?.scrollIntoView({ behavior: 'smooth', block: 'center' })}
                >
                  查看校验
                </Button>
              </div>
            </div>
          ) : null}
          <div className="combo__preview-strip">
            <PlanStrip
              draft={draft}
              basePlan={basePlan}
              ctx={ctx}
              compact
              scopeText={scopeText}
              dirtyCount={diffs.length}
            />
          </div>
          <SlotEditor
            draft={draft}
            basePlan={basePlan}
            locks={locks}
            ctx={ctx}
            onDraftChange={pushDraft}
            onToggleLock={toggleLock}
            onApplyRecipe={applyRecipeCard}
            onApplyStyle={applyStyleCard}
            onRevertSlot={revertSlot}
            onReset={resetDraft}
            onUndo={undo}
            canUndo={history.length > 0}
            onOnlyBase={onlyBase}
            onUnlockAll={unlockAll}
          />
          <div id="combo-validation">
            <ValidationList
              items={validationItems}
              acks={acks}
              onAck={ack}
              onFix={fixItem}
              onFixAll={fixAll}
              onMigration={() => setMigrationOpen(true)}
              loading={previewLoading}
              previewError={previewError}
              onRetryPreview={() => navigate(`/p/${pid}/combo`, { replace: true })}
            />
          </div>
        </section>

        {/* 右：预览 / 影响 / 耗时 / 操作 */}
        <aside className={cls('combo__right', rightOpen && 'is-open')} aria-label="预览、影响与操作">
          <div className="combo__panel-head combo__right-head">
            <div className="combo__right-title">
              <Icon name="sliders" size={14} /> 生效计划 · 影响 · 应用
              {previewLoading ? <Icon name="loader" size={13} className="spin" /> : null}
            </div>
            <IconButton icon="x" label="关闭影响面板" onClick={() => setRightOpen(false)} className="combo__right-close only-narrow" />
          </div>

          <div className="combo__right-body">
            <section className="side-card">
              <div className="side-card__head">
                <h3>生效计划预览</h3>
                <Badge tone={demo ? 'violet' : 'info'} size="sm">{demo ? '本地模拟' : '服务端/本地'}</Badge>
              </div>
              <PlanStrip draft={draft} basePlan={basePlan} ctx={ctx} compact />
              {diffs.length > 0 ? (
                <ul className="right-diff">
                  {diffs.map((d) => (
                    <li key={d.key}>
                      <span className="right-diff__label">{d.label}</span>
                      <span className="right-diff__before">{d.before}</span>
                      <Icon name="arrowRight" size={11} />
                      <span className="right-diff__after">{d.after}</span>
                    </li>
                  ))}
                </ul>
              ) : (
                <div className="right-diff__empty">草稿与当前生效计划一致；从左侧选卡或修改槽位开始。</div>
              )}
              <div className="side-card__meta">
                <span>作用域：{scopeText}</span>
                <span className="mono" title={planHash}>plan_hash {planHash.slice(0, 16)}</span>
              </div>
            </section>

            <section className="side-card">
              <div className="side-card__head">
                <h3>影响与耗时</h3>
                <Badge tone={impact.source === 'server' ? 'info' : 'neutral'} size="sm">
                  {impact.source === 'server' ? '服务端影响' : '本地估算'}
                </Badge>
              </div>
              <ImpactList impact={impact} action="rerun" scopeText={scopeText} compact />
              <div className="side-card__note">
                <Icon name="info" size={12} /> 「只改计划」：不占 GPU，仅写 plan + 标 stale + 待办；旧版保留。自动确认上限 {3} 段；≥4 段 / 项目·整集 / 画风·评级·profile / 18+ 内容 → 弹窗确认。
              </div>
            </section>

            <section className="side-card side-card--actions">
              <div className="side-card__head">
                <h3>应用</h3>
                {errors.length > 0 ? (
                  <Badge tone="danger" size="sm">错误 {errors.length} · 禁止应用</Badge>
                ) : dirty ? (
                  <Badge tone="success" size="sm">可应用</Badge>
                ) : (
                  <Badge tone="neutral" size="sm">未改动</Badge>
                )}
              </div>
              <div className="apply-actions">
                <Button variant="primary" icon="play" onClick={() => openApply('rerun')} disabled={!dirty || errors.length > 0} block>
                  应用并重跑 {affectedCount} 段视频
                </Button>
                <Button variant="secondary" icon="save" onClick={() => openApply('plan')} disabled={!dirty || errors.length > 0} block>
                  只改计划（标记 {affectedCount} 段待重跑）
                </Button>
                <Button variant="secondary" icon="star" onClick={() => openSaveDialog()} block>
                  另存为我的组合
                </Button>
                <Button variant="ghost" icon="rotate" onClick={resetDraft} disabled={!dirty} block>
                  取消草稿改动
                </Button>
              </div>
              {diffs.length > 0 && impact.requiresConfirm ? (
                <div className="apply-risks">
                  <Icon name="alertTriangle" size={13} />
                  <div>
                    <div className="apply-risks__title">应用前需确认</div>
                    <ul>
                      {impact.confirmReasons.slice(0, 4).map((r, i) => (
                        <li key={i}>{r}</li>
                      ))}
                    </ul>
                  </div>
                </div>
              ) : null}
              <div className="side-card__meta">
                <span>
                  <Icon name="shield" size={11} /> 旧版保留
                </span>
                <span>
                  <Icon name="pin" size={11} /> 范围外段不动
                </span>
                <span>
                  <Icon name="clock" size={11} /> 预计 {impact.estimatedSeconds > 0 ? fmtEta(impact.estimatedSeconds) : '—'}
                </span>
              </div>
            </section>
          </div>
        </aside>
      </div>

      {/* 底部操作条 */}
      <div className="combo__actionbar">
        <div className="combo__actionbar-info">
          <span className="combo__actionbar-scope">
            <Icon name="pin" size={13} /> {scopeText}
          </span>
          <span className="combo__actionbar-dot">·</span>
          <span>草稿改 {diffs.length} 项</span>
          <span className="combo__actionbar-dot">·</span>
          <span>影响 {affectedCount} 段</span>
          <span className="combo__actionbar-dot">·</span>
          <span>预计 {impact.estimatedSeconds > 0 ? fmtEta(impact.estimatedSeconds) : '—'}（串行估算）</span>
          <span className="combo__actionbar-dot">·</span>
          <span className="muted">旧版保留</span>
          {demo ? <Badge tone="violet" size="sm">演示</Badge> : null}
        </div>
        <div className="combo__actionbar-btns">
          <Button variant="ghost" size="sm" icon="x" onClick={resetDraft} disabled={!dirty || switching}>
            取消
          </Button>
          <Button variant="secondary" size="sm" icon="star" onClick={() => openSaveDialog()} disabled={switching}>
            另存
          </Button>
          <Button variant="secondary" size="sm" icon="save" onClick={() => openApply('plan')} disabled={!dirty || errors.length > 0 || switching}>
            只改计划
          </Button>
          <Button variant="primary" size="sm" icon="play" onClick={() => openApply('rerun')} disabled={!dirty || errors.length > 0 || switching}>
            应用并重跑 {affectedCount} 段
          </Button>
        </div>
      </div>

      {/* 弹窗 */}
      <ApplySwitchDialog
        open={applyAction !== null}
        action={applyAction ?? 'rerun'}
        draft={draft}
        basePlan={basePlan}
        scope={scope}
        segments={segments}
        ctx={ctx}
        impact={impact}
        validation={validationItems}
        acks={acks}
        demo={demo}
        projectTitle={project.title}
        switching={switching}
        error={switchError}
        onClose={() => {
          if (switching) return
          setApplyAction(null)
          setSwitchError(null)
        }}
        onConfirm={(apply, checks) => void doSwitch(apply, checks)}
        onRefresh={
          switchError && (switchError.code === 'E_REVISION_CONFLICT' || switchError.status === 409)
            ? () => navigate(`/p/${pid}/combo`, { replace: true })
            : undefined
        }
      />

      {/* 批量应用当前组合：逐段预览 + 确认（只改计划 / 应用并重跑） */}
      {batchApplyPreview && batchImpactView ? (
        <Modal
          open={batchApplyOpen}
          onClose={() => {
            if (batchBusy) return
            setBatchApplyOpen(false)
            setBatchApplyPreview(null)
            setBatchApplyError(null)
          }}
          dismissible={batchBusy === null}
          size="lg"
          title={
            batchApplyPreview.perSeg.length
              ? `批量应用当前组合到 ${batchApplyPreview.perSeg.length} 段？`
              : '批量应用当前组合 · 校验未通过'
          }
          subtitle={`${project.title} · 逐段 scope=segment（与上方当前作用域独立）· 旧版保留 · 范围外段不动`}
          icon="layers"
          footer={
            <div className="modal-actions modal-actions--split">
              <div className="modal-actions__hint">
                {batchApplyPreview.errors.length > 0 ? (
                  <span className="text-danger">
                    <Icon name="xCircle" size={13} /> 仍有 {batchApplyPreview.errors.length} 项硬拦错误，修复后才能应用
                  </span>
                ) : !batchCanApply ? (
                  <span className="text-warn">
                    <Icon name="alertTriangle" size={13} /> 请先完成下方确认勾选
                  </span>
                ) : (
                  <span className="muted">
                    <Icon name="shield" size={12} /> 确认后逐段写入 plan + override/event；旧版保留
                  </span>
                )}
              </div>
              <div className="modal-actions__btns">
                <Button
                  variant="ghost"
                  onClick={() => {
                    if (batchBusy) return
                    setBatchApplyOpen(false)
                    setBatchApplyPreview(null)
                    setBatchApplyError(null)
                  }}
                  disabled={batchBusy !== null}
                >
                  取消
                </Button>
                <Button
                  variant="secondary"
                  icon="save"
                  onClick={() => void confirmBatchApply('plan')}
                  disabled={!batchCanApply || batchApplyPreview.perSeg.length === 0}
                  loading={batchBusy === 'apply' && batchApplyKind === 'plan'}
                >
                  只改计划（{batchApplyPreview.perSeg.length} 段）
                </Button>
                <Button
                  variant="primary"
                  icon="play"
                  onClick={() => void confirmBatchApply('rerun')}
                  disabled={!batchCanApply || batchApplyPreview.perSeg.length === 0}
                  loading={batchBusy === 'apply' && batchApplyKind === 'rerun'}
                >
                  应用并重跑（{batchApplyPreview.perSeg.length} 段）
                </Button>
              </div>
            </div>
          }
        >
          <div className="apply-dialog">
            {demo ? (
              <DemoBanner
                compact
                title="演示模式 · 本次操作仅在浏览器本地模拟"
                description="不会调用 /switch、不会写入后端或落盘；用于展示批量逐段应用/待重跑 → 确认 → 影响的完整交互。"
              />
            ) : null}
            {batchApplyError ? (
              <ErrorCard
                compact
                title="批量应用失败（已成功应用的段保留，其余未应用）"
                error={{ code: batchApplyError.code, message: batchApplyError.message, fix: batchApplyError.fix, details: batchApplyError.details }}
                onRetry={
                  batchApplyError.code === 'E_REVISION_CONFLICT' || batchApplyError.status === 409
                    ? () => navigate(`/p/${pid}/combo`, { replace: true })
                    : undefined
                }
                retryLabel="刷新项目后重试"
              />
            ) : null}
            <section className="apply-dialog__section">
              <h4 className="apply-dialog__h">
                <Icon name="sliders" size={14} /> 改动 diff（前 → 后）
                <Badge tone="accent" size="sm">{diffs.length} 项</Badge>
              </h4>
              {diffs.length === 0 ? (
                <div className="muted">草稿与当前生效计划一致，无改动。</div>
              ) : (
                <div className="diff-table">
                  {diffs.map((d) => (
                    <div key={d.key} className="diff-row">
                      <span className="diff-row__label">{d.label}</span>
                      <span className="diff-row__before" title={d.before}>{d.before}</span>
                      <Icon name="arrowRight" size={13} className="diff-row__arrow" />
                      <span className="diff-row__after" title={d.after}>{d.after}</span>
                      <Badge tone="neutral" size="sm">草稿</Badge>
                    </div>
                  ))}
                </div>
              )}
            </section>
            <section className="apply-dialog__section">
              <h4 className="apply-dialog__h">
                <Icon name="alertTriangle" size={14} /> 影响 / 成本 / 保留
              </h4>
              <ImpactList
                impact={batchImpactView}
                action={batchApplyKind === 'plan' ? 'plan' : 'rerun'}
                scopeText={`将应用 ${batchApplyPreview.perSeg.length} 段 / 已选 ${batchApplyPreview.targets.length} 段（逐段 scope=segment；当前作用域 ${scopeText} 不变）`}
                compact
                showStats
              />
            </section>
            {batchApplyPreview.errors.length > 0 ? (
              <InlineNote tone="danger">
                校验未通过（硬拦错误）：{batchApplyPreview.errors.map((e) => `${e.code} ${e.message}`).join('；')}。硬拦错误不可 force；请修复草稿或取消勾选有问题的段。
              </InlineNote>
            ) : null}
            {batchPendingAck.length > 0 ? (
              <section className="apply-dialog__section apply-dialog__checks">
                <Checkbox
                  checked={batchAckAll}
                  onChange={setBatchAckAll}
                  label={<span>我已知悉以下可确认警告：{batchPendingAck.join('、')}</span>}
                  hint="警告项（C05/C11/C16/C17/C22）需确认后随 ack_warnings 落库；硬拦错误不可 force。"
                />
                <ul className="apply-dialog__warnlist">
                  {batchApplyPreview.warns
                    .filter((w) => batchPendingAck.includes(w.code))
                    .map((w, i) => (
                      <li key={`${w.code}-${i}`}>
                        <Badge tone="warn" size="sm">{w.code}</Badge> {w.message}
                      </li>
                    ))}
                </ul>
              </section>
            ) : batchApplyPreview.ackCodes.length > 0 ? (
              <InlineNote tone="success">可确认警告已全部确认（{batchApplyPreview.ackCodes.join('、')}）。</InlineNote>
            ) : null}
            {batchNeedsRisk ? (
              <section className="apply-dialog__section apply-dialog__checks">
                <Checkbox
                  checked={batchRiskAck}
                  onChange={setBatchRiskAck}
                  label={
                    <span>
                      我了解本次批量影响范围与风险（影响 {batchApplyPreview.affected.length} 段 · 逐段独立应用 · 旧版保留 · 不删除任何版本）
                    </span>
                  }
                  hint={batchApplyPreview.confirmReasons.length ? `触发确认的原因：${batchApplyPreview.confirmReasons.join('；')}` : undefined}
                />
              </section>
            ) : null}
            {batchNeedsAdult ? (
              <section className="apply-dialog__section apply-dialog__checks apply-dialog__adult">
                <div className="apply-dialog__adult-head">
                  <Icon name="shield" size={15} /> 18+ 内容（强制确认）
                </div>
                <Checkbox
                  checked={batchAdultCheck}
                  onChange={setBatchAdultCheck}
                  label="我已年满 18 周岁，并确认本次批量切换 / 生成属于 18+ 内容（content_rating=adult），将写入 adult_consent 与事件"
                />
              </section>
            ) : null}
            <InlineNote tone="info">
              将逐段调用 <code>POST /projects/{'{pid}'}/switch</code>（scope=<code>{'{kind:"segment",ep,seg}'}</code>）；只作用于选中段，不改项目默认/当前作用域；旧版保留。
              {batchApplyPreview.unchanged.length ? ` 未受影响/跳过的段：${batchApplyPreview.unchanged.length} 段。` : ''}
            </InlineNote>
          </div>
        </Modal>
      ) : null}

      <Modal
        open={saveOpen}
        onClose={closeSaveDialog}
        size="md"
        title="另存为我的组合"
        subtitle="写入后端组合库（POST /api/recipes，builtin=false），并同步本地「我的」兜底；内置 recipe 只读不覆盖"
        icon="save"
        dismissible={!saving}
        footer={
          <div className="modal-actions modal-actions--split">
            <div className="modal-actions__hint">
              <Icon name="info" size={12} /> 另存不应用、不占 GPU；保存后可在「组合卡」/「我的」中套用。
            </div>
            <div className="modal-actions__btns">
              <Button variant="ghost" onClick={closeSaveDialog} disabled={saving}>
                取消
              </Button>
              <Button variant="primary" icon="save" onClick={() => void saveCombo()} disabled={saving || !saveName.trim()}>
                {saving ? '保存中…' : demo ? '保存到本地' : '保存到组合库'}
              </Button>
            </div>
          </div>
        }
      >
        <div className="save-dialog custom-save">
          <Field label="组合类型" hint="视频组合=当前底模/LoRA/步数/采样/尺寸快照；图像组合=当前图像 recipe 的副本（底模/LoRA 沿用）。">
            <Segmented
              size="sm"
              ariaLabel="组合类型"
              options={[
                { value: 'video', label: '视频组合', icon: 'video' },
                { value: 'image', label: '图像组合', icon: 'image' },
              ]}
              value={saveKind}
              onChange={(v) => changeSaveKind(v as CustomRecipeKind)}
            />
          </Field>
          <Field label="组合名称" hint="保存为自定义 recipe（id 以 rcp_ 开头）；可在组合卡/我的中复用。">
            <TextInput
              value={saveName}
              onChange={(e) => setSaveName(e.target.value)}
              placeholder="例如：2.5D C 悬疑 · 我的 Pika 档"
              data-autofocus="true"
              disabled={saving}
            />
          </Field>
          <div className="save-dialog__meta">
            <Badge tone="accent" size="sm">
              草稿改 {diffs.length} 项
            </Badge>
            <Badge tone="violet" size="sm">
              <Icon name="lock" size={11} /> 锁定 {locks.size} 个
            </Badge>
            {saveKind === 'video' ? (
              <>
                <Badge tone="neutral" size="sm">底模 {shortModelName(draft.video_base)}</Badge>
                <Badge tone="neutral" size="sm">LoRA {draft.video_loras.length}</Badge>
                <Badge tone="neutral" size="sm">
                  {draft.video_steps} 步 · {draft.video_sampler}
                </Badge>
              </>
            ) : (
              <>
                <Badge tone="neutral" size="sm">图像 {recipeShort(draft.image_recipe)}</Badge>
                <Badge tone="neutral" size="sm">画风 {draft.style}</Badge>
              </>
            )}
            {errors.length > 0 ? (
              <Badge tone="danger" size="sm">
                硬拦错误 {errors.length}
              </Badge>
            ) : null}
          </div>
          <Checkbox checked={saveIncludeLocks} onChange={setSaveIncludeLocks} label="保存槽位锁定（随「我的组合」保存，不继承到段）" />
          <Checkbox checked={saveAndApply} onChange={setSaveAndApply} label="保存并打开应用确认（不自动应用）" />
          {errors.length > 0 ? (
            <InlineNote tone="warn">
              当前草稿有 {errors.length} 项硬拦错误（{errors.map((e) => e.code).join('、')}）。组合仍可保存，但套用/应用时会被校验拦截；请先修复。
            </InlineNote>
          ) : null}
          {demo ? (
            <InlineNote tone="violet">演示模式：不调用后端，仅保存到本地「我的组合」。</InlineNote>
          ) : (
            <InlineNote tone="info">
              保存到后端 templates(kind=recipe) 后，刷新/换浏览器仍在；自定义底模/LoRA 仍由 C01/C08/C09/C13 校验。导出/导入本地兜底继续可用。
            </InlineNote>
          )}
          {saveError ? <InlineNote tone="danger">{saveError}</InlineNote> : null}
        </div>
      </Modal>

      <MigrationDialog
        open={migrationOpen}
        draft={draft}
        ctx={ctx}
        locks={locks}
        onClose={() => setMigrationOpen(false)}
        onChoose={applyMigration}
      />

      <ImportPreviewDialog
        open={importOpen}
        payload={importPayload}
        ctx={ctx}
        onClose={() => {
          setImportOpen(false)
          setImportPayload(null)
        }}
        onImport={doImport}
      />
    </div>
  )
}
