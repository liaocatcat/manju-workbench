import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ApiError, errorText, isApiError, mediaPath } from '../api/client'
import { DEMO_STYLES, isDemoProjectId } from '../api/demoData'
import {
  cancelJob,
  cancelProjectJobs,
  continueProduction,
  createAsset,
  deleteAsset,
  deleteAssetVersion,
  deleteKeyframe,
  generateAssets,
  generateKeyframes,
  getProject,
  getKeyframeRefOptions,
  listAssets,
  listSegments,
  patchSegment,
  selectAssetVersion,
  updateAsset,
  selectKeyframe,
  type EnqueueResp,
} from '../api/endpoints'
import {
  addKeyframeCardImage,
  batchKeyframeCards,
  batchKeyframes,
  createKeyframeCard,
  deleteKeyframeCard,
  generateKeyframeCards,
  listKeyframeCards,
  updateKeyframeCard,
  type KeyframeCard,
} from '../api/keyframeCards'
import { cancelJobsBatch, retryJobsBatch } from '../api/batch'
import type { Asset, AssetVersion, Job, Keyframe, KeyframeRefOptions, ProjectSummary, SegmentView } from '../api/types'
import { getWorkflow, listWorkflows, type WorkflowBinding, type WorkflowDetail } from '../api/workflows'
import { useApp } from '../state/AppContext'
import { useRoute, navigate } from '../lib/router'
import { cls, fmtRelative, motionLabel, styleLabel } from '../lib/format'
import { isActiveJob, isFailedJob, jobProgressLabel, useNewFinishedJobRefresh, useProjectJobs } from '../lib/jobs'
import { useBatchSelection } from '../lib/useBatchSelection'
import { useShellScope } from '../components/AppShell'
import { BatchBar, type BatchAction } from '../components/BatchBar'
import { EmptyState, ErrorCard, InlineNote, Modal, ProgressBar, Skeleton } from '../components/ui/ui'
import { Badge, Button, Checkbox, Field, Select, Spinner, StatusBadge, Tabs, TextInput, Textarea } from '../components/ui/ui'
import { Icon } from '../components/ui/Icon'

const KIND_LABEL: Record<string, string> = { char: '角色', env: '场景', prop: '道具', refmod: 'RefMod' }
const KIND_ICON: Record<string, 'user' | 'image' | 'flag' | 'shield'> = { char: 'user', env: 'image', prop: 'flag', refmod: 'shield' }
const ROLE_OPTIONS = [
  { value: 'portrait', label: 'portrait（定妆/单人）' },
  { value: 'landscape', label: 'landscape（场景/横版）' },
  { value: 'fourview', label: 'fourview（四视图）' },
  { value: 'keyframe', label: 'keyframe（关键帧）' },
]

function defaultRole(kind: string): string {
  return kind === 'env' ? 'landscape' : 'portrait'
}

function workflowImageBindings(wf: WorkflowDetail): WorkflowBinding[] {
  const bindings = (wf.bindings ?? []).filter((b) => String(b.key || '').startsWith('image_'))
  return bindings.sort((a, b) => {
    const na = Number(String(a.key).match(/(\d+)$/)?.[1] ?? 9999)
    const nb = Number(String(b.key).match(/(\d+)$/)?.[1] ?? 9999)
    return na - nb
  })
}

function workflowHasPromptBinding(wf: WorkflowDetail): boolean {
  return (wf.bindings ?? []).some((b) => b.key === 'prompt')
}

/** 与后端 _prompt_for_asset 在 visual 为空时的兜底保持一致。 */
function autoAssetPrompt(asset: Asset): string {
  return `${asset.name}，${asset.role || defaultRole(asset.kind)}，电影感设定图，干净背景，高质量。`
}

export function AssetsPage(): JSX.Element {
  const route = useRoute()
  const app = useApp()
  const pid = route.segments[1] ?? ''
  const demo = isDemoProjectId(pid)
  const focusSeg = Number(route.query.get('seg') || '0') || 0

  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<ApiError | null>(null)
  const [project, setProject] = useState<ProjectSummary | null>(null)
  const [segments, setSegments] = useState<SegmentView[]>([])
  const [assets, setAssets] = useState<Asset[]>([])
  // 关键帧卡片 = 资料（提示词/参考/所属段/备注），每张卡片至多一张图片。
  const [cards, setCards] = useState<KeyframeCard[]>([])
  const [cardCounts, setCardCounts] = useState<{ cards: number; with_image: number; without_image: number; images: number } | null>(null)
  const [cardsError, setCardsError] = useState<ApiError | null>(null)
  // 从总览/视频页带 ?seg=N 跳转（选关键帧）时直接落在关键帧卡片页。
  const [tab, setTab] = useState<'assets' | 'keyframes'>(focusSeg ? 'keyframes' : 'assets')

  const [busy, setBusy] = useState<string | null>(null)
  const [cancelBusy, setCancelBusy] = useState<string | null>(null)
  const [confirm, setConfirm] = useState<null | { kind: 'assets' | 'keyframes'; count: number; run: () => Promise<void>; label: string }>(null)
  const [createOpen, setCreateOpen] = useState(false)
  const [editAssetId, setEditAssetId] = useState<string | null>(null)
  const [form, setForm] = useState({ kind: 'char', name: '', role: 'portrait', visual: '' })
  const [createBusy, setCreateBusy] = useState(false)
  const [assetSaveIntent, setAssetSaveIntent] = useState<'save' | 'regenerate' | null>(null)
  const [createError, setCreateError] = useState<ApiError | null>(null)
  // 关键帧提示词（编辑卡片资料提示词；仅影响关键帧生成，不改 video 提示词版本）
  const [kfPromptOpen, setKfPromptOpen] = useState(false)
  const [kfPromptCardId, setKfPromptCardId] = useState('')
  const [kfPromptFromImage, setKfPromptFromImage] = useState(false)
  const [kfPromptDraft, setKfPromptDraft] = useState('')
  const [kfPromptBusy, setKfPromptBusy] = useState<'save' | 'regenerate' | null>(null)
  const [kfPromptError, setKfPromptError] = useState<ApiError | null>(null)
  const [kfPromptLoading, setKfPromptLoading] = useState(false)
  const [kfPromptCtx, setKfPromptCtx] = useState<KeyframeRefOptions | null>(null)
  const kfPromptTextareaRef = useRef<HTMLTextAreaElement>(null)
  const kfPromptReqSeq = useRef(0)
  // 关键帧卡片列表：搜索 / 筛选 / 当前卡片 / 资料草稿 / 弹窗
  const [kfQuery, setKfQuery] = useState('')
  const [kfImageFilter, setKfImageFilter] = useState<'all' | 'with' | 'without'>('all')
  const [activeCardId, setActiveCardId] = useState('')
  const [cardDraft, setCardDraft] = useState({ title: '', prompt_text: '', note: '', segment_id: '' })
  const [cardDraftCardId, setCardDraftCardId] = useState('')
  const [cardDraftStamp, setCardDraftStamp] = useState('')
  const [cardSaving, setCardSaving] = useState<'save' | 'save-regen' | null>(null)
  const [cardSaveError, setCardSaveError] = useState<ApiError | null>(null)
  const [cardEditOpen, setCardEditOpen] = useState(false)
  const [cardEditDraft, setCardEditDraft] = useState({ title: '', prompt_text: '', note: '', segment_id: '' })
  const [cardEditBusy, setCardEditBusy] = useState<'save' | 'save-regen' | null>(null)
  const [cardEditError, setCardEditError] = useState<ApiError | null>(null)
  // 新增卡片
  const [kfCreateOpen, setKfCreateOpen] = useState(false)
  const [kfCreateForm, setKfCreateForm] = useState({ segment_id: '', title: '', prompt_text: '', note: '' })
  const [kfCreateBusy, setKfCreateBusy] = useState<'create' | 'create-gen' | null>(null)
  const [kfCreateError, setKfCreateError] = useState<ApiError | null>(null)
  // 批量新增卡片（按选中的段各建一张资料卡片）
  const [kfBatchCreateOpen, setKfBatchCreateOpen] = useState(false)
  const [kfBatchCreateSegs, setKfBatchCreateSegs] = useState<Set<string>>(new Set())
  const [kfBatchCreateForm, setKfBatchCreateForm] = useState({ title: '', prompt_text: '', note: '' })
  const [kfBatchCreateBusy, setKfBatchCreateBusy] = useState(false)
  const [kfBatchCreateError, setKfBatchCreateError] = useState<ApiError | null>(null)
  // 手动新增/替换卡片图片
  const [kfImageOpen, setKfImageOpen] = useState(false)
  const [kfImageForm, setKfImageForm] = useState<{ mode: 'copy' | 'asset'; source_kf_id: string; asset_vid: string; prompt_text: string; note: string; select: boolean; segment_id: string }>({ mode: 'copy', source_kf_id: '', asset_vid: '', prompt_text: '', note: '', select: true, segment_id: '' })
  const [kfImageBusy, setKfImageBusy] = useState(false)
  const [kfImageError, setKfImageError] = useState<ApiError | null>(null)
  // 批量编辑卡片资料 / 批量移动到段
  const [kfBatchEditOpen, setKfBatchEditOpen] = useState(false)
  const [kfBatchEditForm, setKfBatchEditForm] = useState({ title_on: false, title: '', prompt_on: false, prompt_text: '', note_on: false, note: '' })
  const [kfBatchEditBusy, setKfBatchEditBusy] = useState(false)
  const [kfBatchEditError, setKfBatchEditError] = useState<ApiError | null>(null)
  const [kfBatchMoveOpen, setKfBatchMoveOpen] = useState(false)
  const [kfBatchMoveSegId, setKfBatchMoveSegId] = useState('')
  const [kfBatchMoveSelect, setKfBatchMoveSelect] = useState(false)
  const [kfBatchMoveBusy, setKfBatchMoveBusy] = useState(false)
  const [kfBatchMoveError, setKfBatchMoveError] = useState<ApiError | null>(null)
  // 关键帧参考图（每段可覆盖自动选图；可勾选多张并决定图1/base）
  const [kfRefOpen, setKfRefOpen] = useState(false)
  const [kfRefSegId, setKfRefSegId] = useState('')
  const [kfRefCardId, setKfRefCardId] = useState('')
  const [kfRefData, setKfRefData] = useState<KeyframeRefOptions | null>(null)
  const [kfRefOrder, setKfRefOrder] = useState<string[]>([])
  const [kfRefResetAuto, setKfRefResetAuto] = useState(false)
  const [kfRefLoading, setKfRefLoading] = useState(false)
  const [kfRefBusy, setKfRefBusy] = useState<'save' | 'regenerate' | null>(null)
  const [kfRefError, setKfRefError] = useState<ApiError | null>(null)
  const kfRefReqSeq = useRef(0)
  const [previewAsset, setPreviewAsset] = useState<{ asset: Asset; version: AssetVersion } | null>(null)
  const [previewKf, setPreviewKf] = useState<{ card: KeyframeCard; image: Keyframe } | null>(null)

  // 生成设置：t2i/i2i + 可选图片工作流（仅资产/关键帧使用）
  const [assetMode, setAssetMode] = useState<'t2i' | 'i2i'>('t2i')
  const [kfMode, setKfMode] = useState<'auto' | 't2i' | 'i2i'>('auto')
  const [assetWorkflowId, setAssetWorkflowId] = useState('')
  const [kfWorkflowId, setKfWorkflowId] = useState('')
  const [assetPrompt, setAssetPrompt] = useState('')
  const [kfPrompt, setKfPrompt] = useState('')
  const [imageWorkflows, setImageWorkflows] = useState<WorkflowDetail[]>([])
  const [workflowLoading, setWorkflowLoading] = useState(false)
  const [workflowError, setWorkflowError] = useState<string | null>(null)

  /* ---------------------------------------------- 派生列表 / 两套批量选择 */
  const kfQueryNorm = kfQuery.trim().toLowerCase()
  const visibleCards = useMemo(() => {
    return cards.filter((c) => {
      if (kfImageFilter === 'with' && !c.image) return false
      if (kfImageFilter === 'without' && c.image) return false
      if (!kfQueryNorm) return true
      const img = c.image
      const hay = [
        c.id,
        c.title ?? '',
        c.prompt_text ?? '',
        c.note ?? '',
        c.segment?.code ?? '',
        c.segment?.title ?? '',
        c.segment_id ?? '',
        img?.prompt_text ?? '',
        img?.engine ?? '',
        String(img?.params?.note ?? ''),
      ].join(' ').toLowerCase()
      return hay.includes(kfQueryNorm)
    })
  }, [cards, kfQueryNorm, kfImageFilter])
  const visibleCardIds = useMemo(() => visibleCards.map((c) => c.id), [visibleCards])
  const visibleImageIds = useMemo(
    () => visibleCards.map((c) => c.image?.id).filter((x): x is string => Boolean(x)),
    [visibleCards],
  )
  const assetIds = useMemo(() => assets.map((a) => a.id), [assets])
  // 两套独立选择：卡片（资料）一套、卡片下的图片一套；资产页另有一套。
  const cardSel = useBatchSelection(visibleCardIds)
  const imageSel = useBatchSelection(visibleImageIds)
  const assetSel = useBatchSelection(assetIds)
  const activeCard = useMemo(() => cards.find((c) => c.id === activeCardId) ?? null, [cards, activeCardId])
  const activeCardSeg = useMemo(
    () => (activeCard?.segment_id ? segments.find((s) => s.id === activeCard.segment_id) ?? null : null),
    [activeCard?.segment_id, segments],
  )
  const allCardImages = useMemo(
    () => cards.flatMap((c) => (c.image ? [{ card: c, image: c.image }] : [])),
    [cards],
  )
  const kfAssetOptions = useMemo(
    () =>
      assets.flatMap((a) =>
        (a.versions ?? []).filter((v) => v.image_path).map((v) => ({ asset: a, version: v, key: `${a.id}:${v.id}` })),
      ),
    [assets],
  )
  const cardTotal = cardCounts?.cards ?? cards.length
  const imageTotal = cardCounts?.images ?? cards.filter((c) => Boolean(c.image)).length
  const withImageTotal = cardCounts?.with_image ?? imageTotal

  // 当前卡片跟随列表：被删/首次加载时落到 focusSeg 对应卡片或第一张。
  useEffect(() => {
    setActiveCardId((prev) => {
      if (prev && cards.some((c) => c.id === prev)) return prev
      const focusCard = focusSeg ? cards.find((c) => c.segment?.idx === focusSeg) : undefined
      return focusCard?.id ?? cards[0]?.id ?? ''
    })
  }, [cards, focusSeg])

  // 搜索/筛选后当前卡片不在可见列表里时，切到第一张可见卡片，避免详情与列表脱节、图片勾选被裁剪。
  useEffect(() => {
    if (!visibleCardIds.length) return
    if (activeCardId && visibleCardIds.includes(activeCardId)) return
    if (cards.some((c) => c.id === activeCardId)) setActiveCardId(visibleCardIds[0])
  }, [visibleCardIds, activeCardId, cards])

  // ?seg=N 跳转只应用一次（同项目后续刷新/重载不抢用户手动选择的卡片）。
  const focusAppliedRef = useRef('')
  useEffect(() => {
    const key = focusSeg ? `${pid}:${focusSeg}` : ''
    if (!key || focusAppliedRef.current === key) return
    const focusCard = cards.find((c) => c.segment?.idx === focusSeg)
    if (!focusCard) return
    focusAppliedRef.current = key
    setActiveCardId(focusCard.id)
  }, [pid, focusSeg, cards])

  // 卡片资料草稿：切卡或卡片 updated_at 变化时同步；普通任务完成刷新不会覆盖正在编辑的草稿。
  useEffect(() => {
    if (!activeCard) {
      setCardDraftCardId('')
      return
    }
    const stamp = String(activeCard.updated_at ?? '')
    if (cardDraftCardId === activeCard.id && cardDraftStamp === stamp) return
    setCardDraft({
      title: activeCard.title ?? '',
      prompt_text: activeCard.prompt_text ?? '',
      note: activeCard.note ?? '',
      segment_id: activeCard.segment_id ?? '',
    })
    setCardDraftCardId(activeCard.id)
    setCardDraftStamp(stamp)
    setCardSaveError(null)
  }, [activeCard, cardDraftCardId, cardDraftStamp])

  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  const load = useCallback(async () => {
    if (!pid || demo) {
      setLoading(false)
      return
    }
    try {
      const [projRes, segRes, assetRes, cardRes] = await Promise.allSettled([
        getProject(pid),
        listSegments(pid),
        listAssets(pid),
        listKeyframeCards(pid),
      ])
      if (projRes.status === 'rejected') throw projRes.reason
      if (!mounted.current) return
      const proj = projRes.value.project ?? ({ id: pid, title: pid, profile: 'red', content_rating: 'sfw', style: 'd25_c' } as ProjectSummary)
      const segs = segRes.status === 'fulfilled' ? segRes.value : []
      setProject(proj)
      setSegments(segs)
      setAssets(assetRes.status === 'fulfilled' ? assetRes.value : [])
      if (cardRes.status === 'fulfilled') {
        setCards(cardRes.value.items ?? [])
        setCardCounts(cardRes.value.counts ?? null)
        setCardsError(null)
      } else {
        setCards([])
        setCardCounts(null)
        setCardsError(isApiError(cardRes.reason) ? cardRes.reason : new ApiError('E_UNKNOWN', errorText(cardRes.reason)))
      }
      setError(null)
    } catch (e) {
      if (!mounted.current) return
      setError(isApiError(e) ? e : new ApiError('E_UNKNOWN', errorText(e)))
    } finally {
      if (mounted.current) setLoading(false)
    }
  }, [pid, demo])

  useEffect(() => {
    void load()
  }, [load])

  // 图片工作流列表只加载一次；供“对应工作流”下拉框使用
  const loadImageWorkflows = useCallback(async () => {
    if (!pid || demo) {
      setImageWorkflows([])
      setWorkflowError(null)
      return
    }
    setWorkflowLoading(true)
    setWorkflowError(null)
    try {
      const list = await listWorkflows()
      const imageItems = list.filter((w) => w.kind === 'image')
      const details = await Promise.all(imageItems.map(async (w) => {
        try {
          return await getWorkflow(w.id)
        } catch {
          return null
        }
      }))
      if (!mounted.current) return
      setImageWorkflows(details.filter((w): w is WorkflowDetail => w !== null))
    } catch (e) {
      if (!mounted.current) return
      setWorkflowError(errorText(e))
      setImageWorkflows([])
    } finally {
      if (mounted.current) setWorkflowLoading(false)
    }
  }, [pid, demo])

  useEffect(() => {
    void loadImageWorkflows()
  }, [loadImageWorkflows])

  useEffect(() => {
    setAssetMode('t2i')
    setKfMode('auto')
    setAssetWorkflowId('')
    setKfWorkflowId('')
    setAssetPrompt('')
    setKfPrompt('')
  }, [pid])

  // 带 ?seg=N 进入时切到关键帧卡片页（同页路由变化时也生效）。
  useEffect(() => {
    if (focusSeg) setTab('keyframes')
  }, [focusSeg])

  const { jobs, activeCount, refresh: refreshJobs } = useProjectJobs(pid && !demo ? pid : null)
  useNewFinishedJobRefresh(jobs, load)

  useShellScope(
    project
      ? {
          profile: project.profile,
          content_rating: project.content_rating,
          style: project.style,
          scopeLabel: tab === 'assets' ? '资产与关键帧 · 资产' : '资产与关键帧 · 关键帧卡片',
        }
      : null,
  )

  const activeJobs = useMemo(() => jobs.filter((j) => ['queued', 'submitting', 'running'].includes(j.status)), [jobs])
  // 仅当某个目标（资产/段+卡片）的最新任务仍是失败时才提示「最近有任务失败」，
  // 避免重试成功或后续任务成功后仍显示旧失败。
  const latestFailed = useMemo(() => {
    const targetKey = (j: Job): string =>
      `${j.stage}|${j.target_type}|${j.target_id}|${String((j.params as Record<string, unknown> | undefined)?.card_id ?? '')}`
    const newestByTarget = new Map<string, Job>()
    for (const j of jobs) {
      const k = targetKey(j)
      if (!newestByTarget.has(k)) newestByTarget.set(k, j)
    }
    for (const j of jobs) {
      if (j.status === 'failed' && newestByTarget.get(targetKey(j))?.id === j.id) return j
    }
    return undefined
  }, [jobs])
  // 已被重试过的失败任务：不再重复出现在「重试失败」里（新任务失败后会再次出现）。
  const retriedJobIds = useMemo(
    () => new Set(jobs.map((j) => String((j as { retry_of?: unknown }).retry_of ?? '')).filter(Boolean)),
    [jobs],
  )

  // 任务列表每 2.5s 轮询即可更新转圈；数据只在“有任务结束”时刷新，
  // 避免边生成边每 2.6s 重取资产/关键帧造成的整页重绘。
  const activeJobIds = useMemo(() => activeJobs.map((j) => j.id), [activeJobs])
  const prevActiveJobIds = useRef<string[]>([])
  useEffect(() => {
    const prev = prevActiveJobIds.current
    prevActiveJobIds.current = activeJobIds
    if (prev.some((id) => !activeJobIds.includes(id))) void load()
  }, [activeJobIds, load])

  const assetWorkflow = imageWorkflows.find((w) => w.id === assetWorkflowId) ?? null
  const kfWorkflow = imageWorkflows.find((w) => w.id === kfWorkflowId) ?? null
  const assetWfBindings = assetWorkflow ? workflowImageBindings(assetWorkflow) : []
  const kfWfBindings = kfWorkflow ? workflowImageBindings(kfWorkflow) : []
  const assetWfRequired = assetWfBindings.filter((b) => b.required).length
  const kfWfRequired = kfWfBindings.filter((b) => b.required).length
  const selectedAssetImageCount = assets.filter((a) => Boolean(a.selected_version?.image_path)).length
  const workflowModeFor = (wf: WorkflowDetail | null): 't2i' | 'i2i' => {
    if (!wf) return 't2i'
    return workflowImageBindings(wf).length ? 'i2i' : 't2i'
  }
  const changeAssetWorkflow = (id: string): void => {
    setAssetWorkflowId(id)
    if (!id) {
      setAssetMode('t2i')
      return
    }
    setAssetMode(workflowModeFor(imageWorkflows.find((w) => w.id === id) ?? null))
  }
  const changeKfWorkflow = (id: string): void => {
    setKfWorkflowId(id)
    if (!id) {
      setKfMode('auto')
      return
    }
    setKfMode(workflowModeFor(imageWorkflows.find((w) => w.id === id) ?? null))
  }

  /* ---------------------------------------------- 关键帧任务 ↔ 卡片匹配 */
  // 卡片级关键帧任务的 target 仍是 segment，params.card_id 标明归属卡片；
  // 旧版段级任务没有 card_id，回退按段归属（仅用于展示/取消/重试）。
  const jobCardId = (j: Job): string => String((j.params as Record<string, unknown> | undefined)?.card_id ?? '')
  const cardJobMatches = (j: Job, card: KeyframeCard): boolean => {
    if (j.stage !== 'keyframes') return false
    const cid = jobCardId(j)
    if (cid) return cid === card.id
    return Boolean(card.segment_id) && j.target_type === 'segment' && j.target_id === card.segment_id
  }
  const latestJobForCard = (card: KeyframeCard): Job | undefined => jobs.find((j) => cardJobMatches(j, card))
  const activeJobForCard = (card: KeyframeCard): Job | undefined => jobs.find((j) => isActiveJob(j) && cardJobMatches(j, card))
  const failedJobForCard = (card: KeyframeCard): Job | undefined => {
    const latest = latestJobForCard(card)
    if (!latest || !isFailedJob(latest) || retriedJobIds.has(latest.id)) return undefined
    return latest
  }
  const failedJobsForCards = (list: KeyframeCard[]): Job[] => {
    const seen = new Set<string>()
    const out: Job[] = []
    for (const card of list) {
      const j = failedJobForCard(card)
      if (j && !seen.has(j.id)) {
        seen.add(j.id)
        out.push(j)
      }
    }
    return out
  }
  const activeJobsForCards = (list: KeyframeCard[]): Job[] => {
    const seen = new Set<string>()
    const out: Job[] = []
    for (const card of list) {
      for (const j of jobs) {
        if (isActiveJob(j) && cardJobMatches(j, card) && !seen.has(j.id)) {
          seen.add(j.id)
          out.push(j)
        }
      }
    }
    return out
  }
  const batchErrorsText = (errors: unknown, limit = 3): string => {
    if (!Array.isArray(errors)) return ''
    return errors
      .slice(0, limit)
      .map((e) => {
        const o = (e ?? {}) as Record<string, unknown>
        const key = String(o.card_id ?? o.image_id ?? o.job_id ?? '')
        const msg = String(o.error ?? o)
        return key ? `${key.slice(-8)}: ${msg}` : msg
      })
      .join('；')
  }
  const segOfCard = (card: KeyframeCard): SegmentView | null =>
    segments.find((s) => s.id === card.segment_id) ?? null
  const isCardImageCurrent = (card: KeyframeCard, image?: Keyframe | null): boolean => {
    const seg = segOfCard(card)
    const img = image ?? card.image
    return Boolean(seg && img && seg.selected?.keyframe_id === img.id)
  }

  const toastErr = (title: string, e: unknown) => {
    const err = isApiError(e) ? e : new ApiError('E_UNKNOWN', errorText(e))
    app.toast(title, {
      tone: 'danger',
      detail: `${err.code}：${err.message}${err.fix ? ` · ${err.fix}` : ''}`,
    })
  }

  const afterEnqueue = async (res: EnqueueResp, what: string) => {
    const jobsN = res.job_ids?.length ?? 0
    app.toast(`已受理：${what}`, {
      tone: 'success',
      detail: `${res.message ?? `${jobsN} 个任务已入队`}${res.reused ? '（复用已有任务）' : ''} · 旧版保留`,
      scope: res.run_id ? `run ${res.run_id}` : undefined,
    })
    await refreshJobs()
    await app.refreshQueue()
    await load()
  }

  const doCancelJob = async (job: Job) => {
    if (cancelBusy) return
    setCancelBusy(job.id)
    try {
      await cancelJob(job.id)
      app.toast('已请求取消任务', {
        tone: 'info',
        detail: `${jobProgressLabel(job)} · ${job.id.slice(-8)} · 运行中的任务会等待 ComfyUI 确认停止；已生成文件保留`,
      })
      await refreshJobs()
      await app.refreshQueue()
    } catch (e) {
      toastErr('取消失败', e)
    } finally {
      setCancelBusy(null)
    }
  }

  const doStopAll = async () => {
    if (cancelBusy || activeJobs.length === 0) return
    const n = activeJobs.length
    if (!window.confirm(`停止当前项目的全部 ${n} 个进行中任务？\n\n运行中的任务会中断 ComfyUI 并等待确认；已生成文件保留。`)) return
    setCancelBusy('all')
    try {
      const res = await cancelProjectJobs(pid, true)
      const total = Number(res?.cancelled ?? 0)
      const requested = Number(res?.requested ?? 0)
      app.toast(`已请求停止 ${total} 个任务`, {
        tone: 'info',
        detail:
          requested > 0
            ? `${requested} 个运行中任务正在中断 ComfyUI 并等待确认；已生成文件保留`
            : '排队任务已取消；已生成文件保留',
      })
      await refreshJobs()
      await app.refreshQueue()
    } catch (e) {
      toastErr('停止全部任务失败', e)
    } finally {
      setCancelBusy(null)
    }
  }

  const runContinue = async () => {
    if (busy) return
    setBusy('continue')
    try {
      const res = await continueProduction(pid, {
        confirm: true,
        force: false,
        asset_mode: assetMode,
        asset_workflow_id: assetMode === 't2i' && assetWorkflowId ? assetWorkflowId : undefined,
        asset_prompt: assetMode === 't2i' ? (assetPrompt.trim() || undefined) : undefined,
        keyframe_mode: kfMode,
        keyframe_workflow_id: kfWorkflowId || undefined,
        keyframe_prompt: kfPrompt.trim() || undefined,
      })
      if (res.done) {
        app.toast('所选段已完成', { tone: 'success', detail: res.message ?? '可前往成片与运行中心' })
      } else {
        await afterEnqueue(res, res.stage === 'assets' ? '继续生产 · 生成资产' : res.stage === 'keyframes' ? '继续生产 · 生成关键帧' : '继续生产 · 生成视频')
      }
    } catch (e) {
      toastErr('继续生产失败（未提交）', e)
    } finally {
      setBusy(null)
    }
  }

  /* ------------------------------------------------------------ 资产操作 */
  const doGenerateAssets = async (targets: Asset[], force: boolean, promptOverrides?: Record<string, string>): Promise<boolean> => {
    if (assetMode === 'i2i') {
      const missing = targets.filter((a) => !a.selected_version?.image_path)
      if (missing.length) {
        app.toast('图生图需要底图', {
          tone: 'warn',
          detail: `${missing.slice(0, 4).map((a) => a.name).join('、')}${missing.length > 4 ? ` 等 ${missing.length} 个资产` : ''}还没有选中版本；请先生成/选定底图，或切换文生图`,
        })
        return false
      }
    }
    setBusy('assets')
    try {
      const res = await generateAssets(pid, {
        targets: targets.map((a) => {
          const edited = promptOverrides?.[a.id]?.trim()
          return edited ? { asset_id: a.id, prompt: edited } : { asset_id: a.id }
        }),
        force,
        confirm: true,
        mode: assetMode,
        workflow_id: assetWorkflowId || undefined,
        prompt: assetPrompt.trim() || undefined,
      })
      await afterEnqueue(res, `生成 ${targets.length} 个资产（${assetMode === 'i2i' ? '图生图' : '文生图'}${assetWorkflow ? ` · ${assetWorkflow.name}` : ''}）`)
      return true
    } catch (e) {
      toastErr('生成资产失败（未提交）', e)
      return false
    } finally {
      setBusy(null)
    }
  }

  const requestGenerateAssets = (targets: Asset[], force: boolean) => {
    if (!targets.length) {
      app.toast('没有可生成的资产', { tone: 'warn', detail: '先新增资产，或等待已有任务完成' })
      return
    }
    if (targets.length > 3) {
      setConfirm({
        kind: 'assets',
        count: targets.length,
        label: `生成 ${targets.length} 个资产${force ? '（强制重出）' : ''} · ${assetMode === 'i2i' ? '图生图' : '文生图'}${assetWorkflow ? ` · ${assetWorkflow.name}` : ''}`,
        run: async () => {
          await doGenerateAssets(targets, force)
        },
      })
      return
    }
    void doGenerateAssets(targets, force)
  }

  const openCreateAsset = () => {
    setEditAssetId(null)
    setForm({ kind: 'char', name: '', role: 'portrait', visual: '' })
    setCreateError(null)
    setAssetSaveIntent(null)
    setCreateOpen(true)
  }

  const openEditAsset = (asset: Asset) => {
    setEditAssetId(asset.id)
    const existing = String(asset.meta?.visual ?? '').trim()
    setForm({
      kind: asset.kind,
      name: asset.name,
      role: asset.role || defaultRole(asset.kind),
      // If visual is empty the generator uses its built-in fallback; show that
      // prompt here instead of an empty textarea so "edit prompt" is never blank.
      visual: existing || autoAssetPrompt(asset),
    })
    setCreateError(null)
    setAssetSaveIntent(null)
    setCreateOpen(true)
  }

  const closeAssetModal = () => {
    if (createBusy) return
    setCreateOpen(false)
    setEditAssetId(null)
    setCreateError(null)
    setAssetSaveIntent(null)
  }

  const doSaveAsset = async (regenerate = false) => {
    const name = form.name.trim()
    const visual = form.visual.trim()
    if (!name) {
      setCreateError(new ApiError('E_VALIDATION', '资产名称不能为空'))
      return
    }
    setCreateBusy(true)
    setAssetSaveIntent(regenerate ? 'regenerate' : 'save')
    setCreateError(null)
    try {
      if (editAssetId) {
        const target = assets.find((a) => a.id === editAssetId) ?? null
        await updateAsset(editAssetId, { name, role: form.role || defaultRole(form.kind), visual })
        setCreateOpen(false)
        setEditAssetId(null)
        setForm({ kind: 'char', name: '', role: 'portrait', visual: '' })
        await load()
        if (regenerate && target) {
          if (assetMode === 'i2i' && !target.selected_version?.image_path) {
            app.toast(`已保存资产「${name}」，但未能自动重抽`, {
              tone: 'warn',
              detail: '图生图需要该资产已有选中底图；请先生成/选定底图，或切换文生图后再重抽',
            })
          } else {
            const queued = await doGenerateAssets([target], true, visual ? { [target.id]: visual } : undefined)
            if (!queued) {
              app.toast(`已保存资产「${name}」，但重抽未提交`, { tone: 'warn', detail: '请查看上方提示；旧图保留' })
            }
          }
        } else {
          app.toast(`已保存资产「${name}」`, { tone: 'success', detail: '提示词已保存；可随时在卡片上重抽' })
        }
      } else {
        await createAsset(pid, {
          kind: form.kind,
          name,
          role: form.role || defaultRole(form.kind),
          visual: visual || undefined,
        })
        app.toast(`已新增资产「${name}」`, { tone: 'success', detail: `${KIND_LABEL[form.kind] ?? form.kind} · 下一步可生成出图` })
        setCreateOpen(false)
        setEditAssetId(null)
        setForm({ kind: 'char', name: '', role: 'portrait', visual: '' })
        await load()
      }
    } catch (e) {
      setCreateError(isApiError(e) ? e : new ApiError('E_UNKNOWN', errorText(e)))
    } finally {
      setCreateBusy(false)
      setAssetSaveIntent(null)
    }
  }

  const doSelectAsset = async (asset: Asset, version: AssetVersion) => {
    setBusy(`select-${asset.id}`)
    try {
      await selectAssetVersion(asset.id, version.id)
      app.toast(`已选定 ${asset.name} · v${version.version}`, { tone: 'success', detail: '下游关键帧/视频将使用该版本；旧版本保留' })
      setPreviewAsset(null)
      await load()
    } catch (e) {
      toastErr('选定资产版本失败', e)
    } finally {
      setBusy(null)
    }
  }

  /* ---------------------------------------------------- 关键帧卡片（资料）操作 */
  // 一卡一图：生成/重抽都按 card_ids 提交，每张卡片只有一张图片；重抽原地替换（旧图归档）。
  const enqueueCards = async (
    targets: KeyframeCard[],
    force: boolean,
  ): Promise<{ jobIds: string[]; runId?: string; reused: boolean; reusedActive: boolean }> => {
    const res = (await generateKeyframeCards(pid, targets.map((c) => c.id), {
      force,
      mode: kfMode,
      workflow_id: kfWorkflowId || undefined,
      prompt: kfPrompt.trim() || undefined,
    })) as {
      run_id?: string
      job_ids?: string[]
      reused?: boolean
      reused_jobs?: Array<{ id?: string; status?: string }>
    }
    const reusedJobs = Array.isArray(res.reused_jobs) ? res.reused_jobs : []
    const reusedActive = reusedJobs.some((j) => ['queued', 'submitting', 'running'].includes(String(j.status ?? '')))
    return {
      jobIds: res.job_ids ?? [],
      runId: res.run_id ?? undefined,
      reused: Boolean(res.reused),
      reusedActive,
    }
  }

  const doGenerateCards = async (targets: KeyframeCard[], force: boolean, opts: { smart?: boolean } = {}): Promise<boolean> => {
    const assigned = targets.filter((c) => Boolean(c.segment_id))
    if (!assigned.length) {
      app.toast('没有可生成图片的卡片', {
        tone: 'warn',
        detail: targets.length ? '卡片尚未关联段：请先在「编辑资料」选择所属段' : '先新增关键帧卡片',
      })
      return false
    }
    // 正在生成的卡片跳过，避免 force=true 时对同一卡片重复入队。
    const idle = assigned.filter((c) => !activeJobForCard(c))
    const busyCount = assigned.length - idle.length
    if (busyCount) {
      app.toast(`已跳过 ${busyCount} 张正在生成的卡片`, { tone: 'warn', detail: '请等待当前任务结束，或先「批量取消生成」后再重试' })
    }
    if (!idle.length) return false
    if (kfMode === 'i2i' || (kfWorkflow && kfWfBindings.length)) {
      if (selectedAssetImageCount === 0) {
        app.toast('图生图需要参考图', {
          tone: 'warn',
          detail: '先在资产页生成/选定至少一张资产图，或切换文生图',
        })
        return false
      }
      if (kfWorkflow && kfWfRequired > selectedAssetImageCount) {
        app.toast('参考图数量不足', {
          tone: 'warn',
          detail: `工作流 ${kfWorkflow.name} 需要 ${kfWfRequired} 张必填参考图，当前只有 ${selectedAssetImageCount} 张已选资产`,
        })
        return false
      }
    }
    setBusy('keyframes')
    try {
      // smart：未生成的卡片用 force=false（缺失补齐），已有图的卡片用 force=true（原地重抽替换）。
      const groups: { cards: KeyframeCard[]; force: boolean }[] = []
      if (opts.smart) {
        const missing = idle.filter((c) => !c.image)
        const existing = idle.filter((c) => Boolean(c.image))
        if (missing.length) groups.push({ cards: missing, force: false })
        if (existing.length) groups.push({ cards: existing, force: true })
      } else {
        groups.push({ cards: idle, force })
      }
      let jobIds: string[] = []
      let runId: string | undefined
      let reused = false
      let forcedFallback = 0
      for (const g of groups) {
        let r = await enqueueCards(g.cards, g.force)
        // 缺失图片的卡片用 force=false 时，若复用了一个「已成功」的旧任务（例如删掉图片后重新生成），
        // 不会产出新图；此时改为 force=true 强制重出。
        if (!g.force && r.reused && !r.reusedActive) {
          r = await enqueueCards(g.cards, true)
          forcedFallback += g.cards.length
        }
        jobIds = jobIds.concat(r.jobIds)
        runId = runId ?? r.runId
        reused = reused || r.reused
      }
      const total = idle.length
      const replaced = groups.filter((g) => g.force).reduce((n, g) => n + g.cards.length, 0) + forcedFallback
      const what =
        replaced === total
          ? `重抽 ${total} 张关键帧卡片图片`
          : replaced > 0
            ? `生成 ${total - replaced} 张 + 重抽 ${replaced} 张关键帧卡片图片`
            : `生成 ${total} 张关键帧卡片图片`
      app.toast(`已受理：${what}`, {
        tone: 'success',
        detail: `${jobIds.length} 个任务已入队${reused ? '（部分复用已有任务）' : ''} · 一卡一图：重抽原地替换图片（旧图归档到 _superseded）`,
        scope: runId ? `run ${runId}` : undefined,
      })
      await refreshJobs()
      await app.refreshQueue()
      await load()
      return true
    } catch (e) {
      toastErr('生成关键帧卡片图片失败（未提交）', e)
      return false
    } finally {
      setBusy(null)
    }
  }

  const requestGenerateCards = (targets: KeyframeCard[], force: boolean, opts: { smart?: boolean } = {}) => {
    const assigned = targets.filter((c) => Boolean(c.segment_id))
    const skippedUnassigned = targets.length - assigned.length
    if (skippedUnassigned) {
      app.toast(`已忽略 ${skippedUnassigned} 张未关联段的卡片`, { tone: 'warn', detail: '请先编辑资料选择所属段后再生成' })
    }
    if (!assigned.length) {
      app.toast('没有可生成的卡片', { tone: 'warn', detail: targets.length ? '选中的卡片尚未关联段' : '先新增关键帧卡片' })
      return
    }
    const idle = assigned.filter((c) => !activeJobForCard(c))
    const skippedActive = assigned.length - idle.length
    if (skippedActive) {
      app.toast(`已跳过 ${skippedActive} 张正在生成的卡片`, { tone: 'warn', detail: '请等待当前任务结束，或先「批量取消生成」后再重试' })
    }
    if (!idle.length) return
    if (idle.length > 3) {
      const label = opts.smart
        ? `生成/重抽 ${idle.length} 张关键帧卡片图片（已有图原地替换）`
        : `${force ? '重抽' : '生成'} ${idle.length} 张关键帧卡片图片`
      setConfirm({
        kind: 'keyframes',
        count: idle.length,
        label,
        run: async () => {
          await doGenerateCards(idle, force, opts)
        },
      })
      return
    }
    void doGenerateCards(idle, force, opts)
  }

  // 卡片资料（标题/所属段/备注/提示词）保存：只 PATCH 卡片，不重抽图片。
  // 注意：资料提示词未改动时不提交 prompt_text——回填卡片 prompt_text 为空但图片有生成提示词，
  // 提交空 prompt_text 不会清空图片记录的生成提示词；只有用户真正改动资料提示词才提交。
  const patchCardMaterial = async (
    card: KeyframeCard,
    draft: { title: string; prompt_text: string; note: string; segment_id: string },
  ): Promise<KeyframeCard> => {
    if (card.segment_id && !draft.segment_id) {
      throw new ApiError('E_VALIDATION', '所属段不能为空', { fix: '请选择该卡片关联的段（生成图片与设为当前都依赖段）' })
    }
    const body: Record<string, unknown> = {
      title: draft.title.trim() || '关键帧卡片',
      note: draft.note.trim(),
    }
    if (draft.segment_id) body.segment_id = draft.segment_id
    if (draft.prompt_text !== String(card.prompt_text ?? '')) body.prompt_text = draft.prompt_text
    return updateKeyframeCard(card.id, body)
  }

  const applyCardDraftFrom = (card: KeyframeCard): void => {
    setCardDraft({
      title: card.title ?? '',
      prompt_text: card.prompt_text ?? '',
      note: card.note ?? '',
      segment_id: card.segment_id ?? '',
    })
    setCardDraftCardId(card.id)
    setCardDraftStamp(String(card.updated_at ?? ''))
  }

  const doSaveCardMaterial = async (regenerate: boolean) => {
    if (!activeCard || cardSaving || busy !== null || demo) return
    if (activeCard.segment_id && !cardDraft.segment_id) {
      setCardSaveError(new ApiError('E_VALIDATION', '所属段不能为空', { fix: '请选择该卡片关联的段' }))
      return
    }
    setCardSaving(regenerate ? 'save-regen' : 'save')
    setCardSaveError(null)
    try {
      const updated = await patchCardMaterial(activeCard, cardDraft)
      applyCardDraftFrom(updated)
      await load()
      if (regenerate) {
        if (!updated.segment_id) {
          app.toast('资料已保存，但无法重抽', { tone: 'warn', detail: '卡片尚未关联段：请先选择所属段再重抽' })
        } else {
          const queued = await doGenerateCards([updated], true)
          if (!queued) app.toast('资料已保存，但重抽未提交', { tone: 'warn', detail: '请查看上方提示；卡片原图片保留' })
        }
      } else {
        app.toast('卡片资料已保存', { tone: 'success', detail: '标题 / 所属段 / 备注 / 资料提示词已更新；保存资料不会重抽图片' })
      }
    } catch (e) {
      setCardSaveError(isApiError(e) ? e : new ApiError('E_UNKNOWN', errorText(e)))
    } finally {
      setCardSaving(null)
    }
  }

  const openCardEditModal = (card: KeyframeCard) => {
    // 资料提示词为空（如回填卡片）时，用当前图片实际生成提示词或段关键帧提示词预填，方便直接编辑；
    // 保存后即成为卡片显式资料提示词（后续生成按它原样提交）。
    const seg = segOfCard(card)
    const fallbackPrompt = String(card.image?.prompt_text ?? '').trim() || String(seg?.keyframe_prompt ?? '').trim()
    setCardEditDraft({
      title: card.title ?? '',
      prompt_text: String(card.prompt_text ?? '').trim() ? String(card.prompt_text ?? '') : fallbackPrompt,
      note: card.note ?? '',
      segment_id: card.segment_id ?? '',
    })
    setCardEditError(null)
    setCardEditOpen(true)
  }

  const closeCardEditModal = () => {
    if (cardEditBusy) return
    setCardEditOpen(false)
    setCardEditError(null)
  }

  const doSaveCardEdit = async (regenerate: boolean) => {
    if (!activeCard || cardEditBusy || demo) return
    if (activeCard.segment_id && !cardEditDraft.segment_id) {
      setCardEditError(new ApiError('E_VALIDATION', '所属段不能为空', { fix: '请选择该卡片关联的段' }))
      return
    }
    setCardEditBusy(regenerate ? 'save-regen' : 'save')
    setCardEditError(null)
    try {
      const updated = await patchCardMaterial(activeCard, cardEditDraft)
      setCardEditOpen(false)
      applyCardDraftFrom(updated)
      await load()
      if (regenerate) {
        if (!updated.segment_id) {
          app.toast('资料已保存，但无法重抽', { tone: 'warn', detail: '卡片尚未关联段：请先选择所属段再重抽' })
        } else {
          const queued = await doGenerateCards([updated], true)
          if (!queued) app.toast('资料已保存，但重抽未提交', { tone: 'warn', detail: '请查看上方提示；卡片原图片保留' })
        }
      } else {
        app.toast('卡片资料已保存', { tone: 'success', detail: '标题 / 所属段 / 备注 / 资料提示词已更新；保存资料不会重抽图片' })
      }
    } catch (e) {
      setCardEditError(isApiError(e) ? e : new ApiError('E_UNKNOWN', errorText(e)))
    } finally {
      setCardEditBusy(null)
    }
  }

  /* ------------------------------------------------------ 卡片增删 / 图片 CRUD */
  const openCreateCard = () => {
    const seg = activeCardSeg ?? segments[0] ?? null
    if (!seg) {
      app.toast('还没有可关联的段', { tone: 'warn', detail: '先到「剧本与分镜」建段表，或导入旧项目' })
      return
    }
    setKfCreateForm({ segment_id: seg.id, title: '', prompt_text: '', note: '' })
    setKfCreateError(null)
    setKfCreateOpen(true)
  }

  const closeCreateCard = () => {
    if (kfCreateBusy) return
    setKfCreateOpen(false)
    setKfCreateError(null)
  }

  const doCreateCard = async (generate: boolean) => {
    if (kfCreateBusy || demo) return
    if (!kfCreateForm.segment_id) {
      setKfCreateError(new ApiError('E_VALIDATION', '请选择所属段', { fix: '关键帧卡片需要关联到一个段' }))
      return
    }
    setKfCreateBusy(generate ? 'create-gen' : 'create')
    setKfCreateError(null)
    try {
      const seg = segments.find((s) => s.id === kfCreateForm.segment_id)
      const created = await createKeyframeCard(pid, {
        segment_id: kfCreateForm.segment_id,
        title: kfCreateForm.title.trim() || `${seg?.code ?? ''} · ${seg?.title || '关键帧'}`.trim(),
        prompt_text: kfCreateForm.prompt_text,
        note: kfCreateForm.note.trim(),
      })
      setKfCreateOpen(false)
      app.toast('已新增关键帧卡片', {
        tone: 'success',
        detail: `${created.title || '未命名'} · 一卡一图；可生成图片或手动添加图片`,
      })
      await load()
      // 列表刷新后再选中新卡片（避免刷新前 activeCardId 被旧列表回退到第一张）。
      setActiveCardId(created.id)
      if (generate) {
        const queued = await doGenerateCards([created], false)
        if (!queued) app.toast('卡片已创建，但生成未提交', { tone: 'warn', detail: '请查看上方提示；可稍后在卡片上点「生成图片」' })
      }
    } catch (e) {
      setKfCreateError(isApiError(e) ? e : new ApiError('E_UNKNOWN', errorText(e)))
    } finally {
      setKfCreateBusy(null)
    }
  }

  /* ------------------------------------------- 批量新增卡片（按段各建一张） */
  const openBatchCreateCards = () => {
    if (!segments.length) {
      app.toast('还没有可关联的段', { tone: 'warn', detail: '先到「剧本与分镜」建段表，或导入旧项目' })
      return
    }
    const missing = segments.filter((s) => !cards.some((c) => c.segment_id === s.id))
    // Pre-select only segments that do not have a card yet; if every segment
    // already has one, start empty so the owner explicitly picks extra cards.
    setKfBatchCreateSegs(new Set(missing.map((s) => s.id)))
    setKfBatchCreateForm({ title: '', prompt_text: '', note: '' })
    setKfBatchCreateError(null)
    setKfBatchCreateOpen(true)
  }

  const closeBatchCreateCards = () => {
    if (kfBatchCreateBusy) return
    setKfBatchCreateOpen(false)
    setKfBatchCreateError(null)
  }

  const doBatchCreateCards = async () => {
    if (kfBatchCreateBusy || demo) return
    const chosen = segments.filter((s) => kfBatchCreateSegs.has(s.id))
    if (!chosen.length) {
      setKfBatchCreateError(new ApiError('E_VALIDATION', '请至少选择一个段', { fix: '勾选要新增卡片的段' }))
      return
    }
    setKfBatchCreateBusy(true)
    setKfBatchCreateError(null)
    try {
      const items = chosen.map((seg) => ({
        segment_id: seg.id,
        title: kfBatchCreateForm.title.trim() || `${seg.code} · ${seg.title || '关键帧'}`,
        prompt_text: kfBatchCreateForm.prompt_text,
        note: kfBatchCreateForm.note.trim(),
      }))
      const res = await batchKeyframeCards(pid, { action: 'create', items })
      const ok = Number(res.ok ?? 0)
      const failed = Number(res.failed ?? 0)
      const errs = Array.isArray(res.errors) ? (res.errors as Array<{ error?: string }>) : []
      app.toast(`批量新增卡片：成功 ${ok} 张${failed ? `，失败 ${failed} 张` : ''}`, {
        tone: failed ? 'warn' : 'success',
        detail: failed
          ? errs.slice(0, 3).map((e) => e.error || '失败').join('；')
          : `已为 ${ok} 个段各新增 1 张资料卡片（一卡一图）；可继续批量生成图片`,
      })
      setKfBatchCreateOpen(false)
      await load()
      const results = Array.isArray(res.results) ? (res.results as Array<{ id?: string }>) : []
      if (results[0]?.id) setActiveCardId(String(results[0].id))
    } catch (e) {
      setKfBatchCreateError(isApiError(e) ? e : new ApiError('E_UNKNOWN', errorText(e)))
    } finally {
      setKfBatchCreateBusy(false)
    }
  }

  const doSelectImage = async (card: KeyframeCard, image: Keyframe, seg?: SegmentView | null) => {
    const targetSeg = seg ?? segOfCard(card)
    if (!targetSeg) {
      app.toast('卡片尚未关联段', { tone: 'warn', detail: '请先编辑资料选择所属段，再设为段首帧' })
      return
    }
    setBusy(`kf-${image.id}`)
    try {
      await selectKeyframe(image.id, targetSeg.id)
      app.toast(`已将 ${targetSeg.code} 首帧设为「${card.title || '关键帧'}」的图片 v${image.version ?? '?'}`, {
        tone: 'success',
        detail: '后续视频生成将使用该首帧；其他卡片图片保留为备选',
      })
      setPreviewKf(null)
      await load()
    } catch (e) {
      toastErr('设为首帧失败', e)
    } finally {
      setBusy(null)
    }
  }

  const doDeleteImage = async (card: KeyframeCard, image: Keyframe) => {
    if (demo || busy) return
    const seg = segOfCard(card)
    const activeJob = activeJobForCard(card)
    const activeNote = activeJob
      ? `\n\n注意：该卡片有任务正在生成（${jobProgressLabel(activeJob)}）；删除后任务结果可能重新写入图片，建议先「停止生成」。`
      : ''
    if (
      !window.confirm(
        `删除卡片「${card.title || seg?.code || '关键帧'}」的图片 v${image.version ?? '?'}？\n\n只删除图片文件与引用；卡片资料保留（仍可重新生成或手动添加图片）。若它是当前首帧，会自动回退到同段其他卡片图片或清除，相关视频/成片标记为待重跑。不可恢复。${activeNote}`,
      )
    )
      return
    setBusy(`delete-kf-${image.id}`)
    try {
      await deleteKeyframe(image.id, true)
      app.toast('已删除卡片图片', { tone: 'success', detail: '图片文件和引用已删除；卡片资料保留，可重新生成或手动添加图片' })
      setPreviewKf(null)
      await load()
    } catch (e) {
      toastErr('删除图片失败', e)
    } finally {
      setBusy(null)
    }
  }

  const doDeleteCard = async (card: KeyframeCard) => {
    if (demo || busy) return
    const seg = segOfCard(card)
    const img = card.image
    const activeJob = activeJobForCard(card)
    const activeNote = activeJob
      ? `\n\n注意：该卡片有任务正在生成（${jobProgressLabel(activeJob)}）；删除后任务结果可能写入同段其他卡片，建议先「停止生成」。`
      : ''
    const msg = `删除关键帧卡片「${card.title || seg?.code || '关键帧'}」${img ? `及其图片 v${img.version ?? '?'}` : '（当前无图片）'}？\n\n卡片资料${img ? '和图片文件' : ''}会被删除，不可恢复。${img ? '若图片是该段当前首帧，会自动回退到同段其他卡片图片或清除；相关视频/成片标为待重跑。' : ''}${activeNote}`
    if (!window.confirm(msg)) return
    setBusy(`delete-card-${card.id}`)
    try {
      await deleteKeyframeCard(card.id, true)
      app.toast('已删除关键帧卡片', { tone: 'success', detail: img ? '卡片资料与图片文件已删除' : '卡片资料已删除' })
      setPreviewKf(null)
      await load()
    } catch (e) {
      toastErr('删除卡片失败', e)
    } finally {
      setBusy(null)
    }
  }

  const openCardImageModal = (card: KeyframeCard) => {
    const segId = card.segment_id ?? activeCardSeg?.id ?? ''
    if (!segId) {
      app.toast('请先为卡片选择所属段', { tone: 'warn', detail: '手动添加图片需要关联段；点「编辑资料」选择所属段' })
      return
    }
    const candidates = allCardImages.filter((x) => x.card.id !== card.id)
    const assetOpt = kfAssetOptions[0] ?? null
    const mode: 'copy' | 'asset' = candidates.length ? 'copy' : assetOpt ? 'asset' : 'copy'
    const src = candidates[0] ?? null
    setKfImageForm({
      mode,
      source_kf_id: src?.image.id ?? '',
      asset_vid: assetOpt?.key ?? '',
      prompt_text: mode === 'copy' ? String(src?.image.prompt_text ?? '') : String(assetOpt?.asset.meta?.visual ?? assetOpt?.asset.name ?? ''),
      note: '',
      select: card.image ? isCardImageCurrent(card, card.image) : true,
      segment_id: segId,
    })
    setKfImageError(null)
    setKfImageOpen(true)
  }

  const closeCardImageModal = () => {
    if (kfImageBusy) return
    setKfImageOpen(false)
    setKfImageError(null)
  }

  const changeKfImageMode = (mode: 'copy' | 'asset') => {
    setKfImageForm((prev) => {
      if (mode === 'copy') {
        const src = allCardImages.find((x) => x.image.id === prev.source_kf_id) ?? null
        return { ...prev, mode, prompt_text: src ? String(src.image.prompt_text ?? '') : prev.prompt_text }
      }
      const opt = kfAssetOptions.find((o) => o.key === prev.asset_vid) ?? kfAssetOptions[0] ?? null
      return { ...prev, mode, asset_vid: opt?.key ?? '', prompt_text: opt ? String(opt.asset.meta?.visual ?? opt.asset.name ?? '') : prev.prompt_text }
    })
  }

  const changeKfImageSource = (kid: string) => {
    const src = allCardImages.find((x) => x.image.id === kid) ?? null
    setKfImageForm((prev) => ({ ...prev, source_kf_id: kid, prompt_text: src ? String(src.image.prompt_text ?? '') : prev.prompt_text }))
  }

  const changeKfImageAsset = (key: string) => {
    const opt = kfAssetOptions.find((o) => o.key === key) ?? null
    setKfImageForm((prev) => ({ ...prev, asset_vid: key, prompt_text: opt ? String(opt.asset.meta?.visual ?? opt.asset.name ?? '') : prev.prompt_text }))
  }

  const doAddCardImage = async () => {
    if (!activeCard || kfImageBusy || demo) return
    const segId = kfImageForm.segment_id || activeCard.segment_id || ''
    if (!segId) {
      setKfImageError(new ApiError('E_VALIDATION', '请选择所属段', { fix: '图片需要关联到一个段' }))
      return
    }
    if (kfImageForm.mode === 'copy' && !kfImageForm.source_kf_id) {
      setKfImageError(new ApiError('E_VALIDATION', '请选择要复制的来源图片', { fix: '改用「从资产图复制」，或先在别的卡片生成图片' }))
      return
    }
    if (kfImageForm.mode === 'asset' && !kfImageForm.asset_vid) {
      setKfImageError(new ApiError('E_VALIDATION', '请选择资产版本图', { fix: '先在资产页生成/选定资产版本' }))
      return
    }
    const assetOpt = kfImageForm.mode === 'asset' ? kfAssetOptions.find((o) => o.key === kfImageForm.asset_vid) ?? null : null
    if (kfImageForm.mode === 'asset' && !assetOpt) {
      setKfImageError(new ApiError('E_VALIDATION', '资产版本图不存在或已失效', { fix: '重新选择资产版本图' }))
      return
    }
    const hadImage = Boolean(activeCard.image)
    setKfImageBusy(true)
    setKfImageError(null)
    try {
      const body: Record<string, unknown> = {
        segment_id: segId,
        prompt_text: kfImageForm.prompt_text,
        note: kfImageForm.note.trim(),
        select: kfImageForm.select,
      }
      if (kfImageForm.mode === 'copy') body.source_keyframe_id = kfImageForm.source_kf_id
      else if (assetOpt) body.asset_version_id = assetOpt.version.id
      const kf = await addKeyframeCardImage(pid, activeCard.id, body)
      setKfImageOpen(false)
      app.toast(hadImage ? '已替换卡片图片' : '已为卡片添加图片', {
        tone: 'success',
        detail: `v${kf.version ?? '?'} · ${kf.engine ?? 'manual'}${kfImageForm.select ? ' · 已设为段首帧' : ' · 未改段首帧'}${hadImage ? ' · 旧图已删除（原地替换）' : ' · 一卡一图'}`,
      })
      await load()
    } catch (e) {
      setKfImageError(isApiError(e) ? e : new ApiError('E_UNKNOWN', errorText(e)))
    } finally {
      setKfImageBusy(false)
    }
  }

  // 卡片资料提示词编辑器：编辑 card.prompt_text（材料），不是多候选；保存/重抽按原样提交。
  const openKfPromptEditor = async (card: KeyframeCard) => {
    const seg = segOfCard(card)
    const req = ++kfPromptReqSeq.current
    const ownPrompt = String(card.prompt_text ?? '')
    const imagePrompt = String(card.image?.prompt_text ?? '').trim()
    setKfPromptOpen(true)
    setKfPromptCardId(card.id)
    setKfPromptLoading(Boolean(seg))
    setKfPromptError(null)
    setKfPromptBusy(null)
    setKfPromptCtx(null)
    // 卡片资料提示词优先；资料为空时用当前图片实际生成提示词预填（方便直接编辑），
    // 没有图片提示词时再回退到参考图接口返回的当前生效提示词。
    setKfPromptDraft(ownPrompt.trim() ? ownPrompt : imagePrompt)
    setKfPromptFromImage(!ownPrompt.trim() && Boolean(imagePrompt))
    if (!seg) return
    try {
      const data = await getKeyframeRefOptions(seg.id, {
        mode: kfMode,
        workflow_id: kfWorkflowId || undefined,
        prompt: kfPrompt.trim() || undefined,
      })
      if (!mounted.current || req !== kfPromptReqSeq.current) return
      setKfPromptCtx(data)
      if (!ownPrompt.trim() && !imagePrompt && typeof data.prompt === 'string' && data.prompt.trim()) {
        setKfPromptDraft(data.prompt)
      }
    } catch (e) {
      if (!mounted.current || req !== kfPromptReqSeq.current) return
      setKfPromptError(isApiError(e) ? e : new ApiError('E_UNKNOWN', errorText(e)))
    } finally {
      if (mounted.current && req === kfPromptReqSeq.current) setKfPromptLoading(false)
    }
  }

  const closeKfPromptEditor = () => {
    if (kfPromptBusy) return
    kfPromptReqSeq.current += 1
    setKfPromptOpen(false)
    setKfPromptLoading(false)
    setKfPromptError(null)
  }

  const insertKfPromptToken = (token: string) => {
    if (!token) return
    const el = kfPromptTextareaRef.current
    const current = kfPromptDraft
    const start = el ? el.selectionStart : current.length
    const end = el ? el.selectionEnd : current.length
    const next = current.slice(0, start) + token + current.slice(end)
    setKfPromptDraft(next)
    setKfPromptError(null)
    window.requestAnimationFrame(() => {
      const node = kfPromptTextareaRef.current
      if (!node) return
      node.focus()
      const pos = start + token.length
      node.setSelectionRange(pos, pos)
    })
  }

  const kfPromptTagError = (text: string): ApiError | null => {
    if (!kfPromptCtx || kfPromptCtx.refs_mode !== 'i2i' || kfPromptCtx.engine === 'workflow') return null
    const count = kfPromptCtx.placeholders?.length ?? 0
    if (!count) return null
    if (kfPromptCtx.placeholder_style === 'h3') {
      const tags = Array.from(text.matchAll(/<Picture\s+(\d+)>/g), (m) => Number(m[1]))
      const max = tags.length ? Math.max(...tags) : 0
      if (max > count) {
        return new ApiError('E_VALIDATION', `引用了 <Picture ${max}>，但本段只有 ${count} 张参考图`, { fix: '修正编号，或先在右上「参考图」里补图' })
      }
      if (!tags.includes(1)) {
        return new ApiError('E_VALIDATION', 'H3 关键帧提示词缺少 <Picture 1>', { fix: '点上方「图1」按钮插入 <Picture 1>（被编辑底图），或手动补齐后再重抽' })
      }
    } else if (kfPromptCtx.placeholder_style === 'qwen') {
      const tags = Array.from(text.matchAll(/<image\s*(\d+)>/gi), (m) => Number(m[1]))
      const max = tags.length ? Math.max(...tags) : 0
      if (max > count) {
        return new ApiError('E_VALIDATION', `引用了 <image${max}>，但本段只有 ${count} 张参考图`, { fix: '修正编号，或先在右上「参考图」里补图' })
      }
    }
    return null
  }

  const doSaveKfPrompt = async (card: KeyframeCard, regenerate: boolean) => {
    if (kfPromptLoading || kfPromptBusy || demo) return
    const text = kfPromptDraft.trim()
    if (regenerate && text) {
      const issue = kfPromptTagError(text)
      if (issue) {
        setKfPromptError(issue)
        return
      }
    }
    if (regenerate && !card.segment_id) {
      setKfPromptError(new ApiError('E_VALIDATION', '卡片尚未关联段，无法重抽', { fix: '先在「编辑资料」选择所属段' }))
      return
    }
    setKfPromptBusy(regenerate ? 'regenerate' : 'save')
    setKfPromptError(null)
    try {
      const updated = await updateKeyframeCard(card.id, { prompt_text: text })
      setKfPromptOpen(false)
      if (activeCard && activeCard.id === updated.id) applyCardDraftFrom(updated)
      await load()
      if (regenerate) {
        const queued = await doGenerateCards([updated], true)
        if (!queued) {
          app.toast('卡片提示词已保存，但重抽未提交', { tone: 'warn', detail: '请查看上方提示；卡片原图片保留' })
        }
      } else {
        app.toast('卡片资料提示词已保存', {
          tone: 'success',
          detail: text
            ? '保存的提示词会作为卡片资料原样提交（优先于统一提示词）；视频提示词版本不变'
            : '已清空卡片资料提示词，生成时回退统一提示词或自动推导；视频提示词版本不变',
        })
      }
    } catch (e) {
      setKfPromptError(isApiError(e) ? e : new ApiError('E_UNKNOWN', errorText(e)))
    } finally {
      setKfPromptBusy(null)
    }
  }

  /* ------------------------------------------------------ 关键帧参考图弹窗 */
  const openKfRefEditor = async (seg: SegmentView, cardId?: string) => {
    const req = ++kfRefReqSeq.current
    setKfRefSegId(seg.id)
    setKfRefCardId(cardId ?? '')
    setKfRefOpen(true)
    setKfRefData(null)
    setKfRefOrder([])
    setKfRefResetAuto(false)
    setKfRefError(null)
    setKfRefBusy(null)
    setKfRefLoading(true)
    try {
      const data = await getKeyframeRefOptions(seg.id, {
        mode: kfMode,
        workflow_id: kfWorkflowId || undefined,
        prompt: kfPrompt.trim() || undefined,
      })
      if (!mounted.current || req !== kfRefReqSeq.current) return
      setKfRefData(data)
      setKfRefOrder(Array.isArray(data.effective_refs) ? data.effective_refs : [])
      setKfRefResetAuto(false)
    } catch (e) {
      if (!mounted.current || req !== kfRefReqSeq.current) return
      setKfRefError(isApiError(e) ? e : new ApiError('E_UNKNOWN', errorText(e)))
    } finally {
      if (mounted.current && req === kfRefReqSeq.current) setKfRefLoading(false)
    }
  }

  const closeKfRefEditor = () => {
    if (kfRefBusy || kfRefLoading) return
    kfRefReqSeq.current += 1
    setKfRefOpen(false)
    setKfRefError(null)
  }

  const toggleKfRef = (id: string, checked: boolean) => {
    setKfRefError(null)
    setKfRefResetAuto(false)
    if (checked) {
      if (kfRefOrder.includes(id)) return
      const max = kfRefMaxSelectable
      if (kfRefOrder.length >= max) {
        setKfRefError(new ApiError('E_VALIDATION', `最多选择 ${max} 张参考图`, { fix: '先取消一张再勾选；第一张为图1/base' }))
        return
      }
      setKfRefOrder([...kfRefOrder, id])
      return
    }
    setKfRefOrder(kfRefOrder.filter((x) => x !== id))
  }

  const setKfRefBase = (id: string) => {
    if (!kfRefOrder.includes(id)) return
    setKfRefError(null)
    setKfRefResetAuto(false)
    setKfRefOrder((prev) => [id, ...prev.filter((x) => x !== id)])
  }

  const moveKfRefUp = (id: string) => {
    setKfRefError(null)
    setKfRefResetAuto(false)
    setKfRefOrder((prev) => {
      const i = prev.indexOf(id)
      if (i <= 0) return prev
      const next = [...prev]
      ;[next[i - 1], next[i]] = [next[i], next[i - 1]]
      return next
    })
  }

  const resetKfRefAuto = () => {
    if (!kfRefData) return
    setKfRefError(null)
    setKfRefResetAuto(true)
    setKfRefOrder(Array.isArray(kfRefData.auto_refs) ? kfRefData.auto_refs : [])
  }

  const doSaveKfRefs = async (regenerate: boolean) => {
    if (!kfRefData || kfRefBusy) return
    const seg = segments.find((s) => s.id === kfRefSegId)
    if (!seg) {
      setKfRefError(new ApiError('E_VALIDATION', '未找到当前段', { fix: '关闭弹窗后重试' }))
      return
    }
    // 参考图是段级设置；「保存并重抽」重抽当前卡片（没有指定卡片时取该段第一张卡片）。
    const targetCard =
      (kfRefCardId ? cards.find((c) => c.id === kfRefCardId && c.segment_id === seg.id) : undefined) ??
      cards.find((c) => c.segment_id === seg.id) ??
      null
    const busyJob = targetCard
      ? activeJobForCard(targetCard)
      : activeJobs.find((j) => j.stage === 'keyframes' && j.target_id === kfRefSegId)
    if (regenerate && busyJob) {
      setKfRefError(new ApiError('E_CONFLICT', '该卡片关键帧正在生成', { fix: '请等待任务结束后再重抽；可先「仅保存」' }))
      return
    }
    if (!kfRefOrder.length && !kfRefResetAuto) {
      setKfRefError(new ApiError('E_VALIDATION', '至少选择一张参考图', { fix: '如需按标题/notes 自动选图，请点「恢复自动」' }))
      return
    }
    setKfRefBusy(regenerate ? 'regenerate' : 'save')
    setKfRefError(null)
    try {
      await patchSegment(seg.id, { keyframe_refs: kfRefResetAuto ? [] : kfRefOrder })
      setKfRefOpen(false)
      await load()
      if (regenerate) {
        if (targetCard) {
          const queued = await doGenerateCards([targetCard], true)
          if (!queued) app.toast('参考图已保存，但重抽未提交', { tone: 'warn', detail: '请查看上方提示；卡片原图片保留' })
        } else {
          // 兜底：该段还没有卡片（正常列表会 ensure_cards 自动建卡），走段级生成。
          try {
            const res = await generateKeyframes(pid, {
              segs: [{ ep: seg.ep, seg: seg.idx }],
              force: true,
              confirm: true,
              mode: kfMode,
              workflow_id: kfWorkflowId || undefined,
              prompt: kfPrompt.trim() || undefined,
            })
            await afterEnqueue(res, `按新参考图重抽 ${seg.code} 关键帧`)
          } catch (e) {
            toastErr('参考图已保存，但重抽未提交', e)
          }
        }
      } else {
        app.toast('关键帧参考图已保存', {
          tone: 'success',
          detail: kfRefResetAuto ? '已清除本段覆盖，恢复自动选图' : `已选 ${kfRefOrder.length} 张；下次生成/重抽此段卡片时生效`,
        })
      }
    } catch (e) {
      setKfRefError(isApiError(e) ? e : new ApiError('E_UNKNOWN', errorText(e)))
    } finally {
      setKfRefBusy(null)
    }
  }

  const doDeleteAsset = async (asset: Asset) => {
    if (demo) return
    if (!window.confirm(`删除资产「${asset.name}」及其全部生成图版本？\n\n该操作会删除图片文件；关键帧/视频不会自动删除，但会标记为待重跑。`)) return
    setBusy(`delete-asset-${asset.id}`)
    try {
      await deleteAsset(asset.id, true)
      app.toast(`已删除资产「${asset.name}」`, { tone: 'success', detail: '生成图版本和文件已删除' })
      setPreviewAsset(null)
      await load()
    } catch (e) {
      toastErr('删除资产失败', e)
    } finally {
      setBusy(null)
    }
  }

  const doDeleteAssetVersion = async (asset: Asset, version: AssetVersion) => {
    if (demo) return
    if (!window.confirm(`删除「${asset.name}」的 v${version.version} 生成图？\n\n若它是当前选中版本，会自动切到最新剩余版本；关键帧/视频会标记为待重跑。`)) return
    setBusy(`delete-version-${version.id}`)
    try {
      await deleteAssetVersion(asset.id, version.id, true)
      app.toast(`已删除「${asset.name}」v${version.version}`, { tone: 'success', detail: '图片文件已删除' })
      setPreviewAsset(null)
      await load()
    } catch (e) {
      toastErr('删除资产版本失败', e)
    } finally {
      setBusy(null)
    }
  }

  const doDeleteSelectedAssets = async () => {
    if (demo || busy) return
    const chosen = assets.filter((a) => assetSel.selected.has(a.id))
    if (!chosen.length) return
    if (!window.confirm(`批量删除选中的 ${chosen.length} 个资产及全部生成图版本？\n\n${chosen.map((a) => a.name).join('、')}\n\n图片文件会删除；关键帧/视频保留但标为待重跑。不可恢复。`)) return
    setBusy('delete-assets-batch')
    let ok = 0
    const errors: string[] = []
    try {
      for (const a of chosen) {
        try {
          await deleteAsset(a.id, true)
          ok += 1
        } catch (e) {
          errors.push(`${a.name}: ${errorText(e)}`)
        }
      }
      app.toast(`批量删除资产：成功 ${ok}，失败 ${errors.length}`, {
        tone: errors.length ? 'warn' : 'success',
        detail: errors.length ? errors.slice(0, 3).join('；') : '生成图版本和文件已删除',
      })
      assetSel.clear()
      await load()
    } finally {
      setBusy(null)
    }
  }

  /* ------------------------------------------------------ 批量任务取消 / 重试 */
  const doCancelAssetJobs = async (jobList: Job[]) => {
    const jobIds = jobList.map((j) => j.id)
    if (!jobIds.length || busy) return
    const running = jobList.filter((j) => j.status === 'running' || j.status === 'submitting').length
    if (running && !window.confirm(`取消选中的 ${jobIds.length} 个资产任务？\n\n${running} 个运行中任务会中断 ComfyUI 并等待确认；已生成文件保留。`)) return
    setBusy('assets-batch-cancel')
    try {
      const res = await cancelJobsBatch(jobIds, { confirm: true })
      app.toast(`已请求取消 ${res.cancelled} 个资产任务`, {
        tone: 'info',
        detail: res.requested > 0 ? `${res.requested} 个运行中任务正在中断 ComfyUI 并等待确认；已生成文件保留` : '排队任务已取消；已生成文件保留',
      })
      await refreshJobs()
      await app.refreshQueue()
      await load()
    } catch (e) {
      toastErr('批量取消资产任务失败', e)
    } finally {
      setBusy(null)
    }
  }

  const doRetryAssetJobs = async (jobList: Job[]) => {
    const jobIds = jobList.map((j) => j.id)
    if (!jobIds.length || busy) return
    setBusy('assets-batch-retry')
    try {
      const res = await retryJobsBatch(jobIds, { confirm: true })
      app.toast(`已重试 ${res.retried} 个资产任务`, {
        tone: res.retried ? 'success' : 'warn',
        detail: res.errors.length ? batchErrorsText(res.errors) : '失败任务已作为新任务重新入队（旧任务记录保留）',
      })
      await refreshJobs()
      await app.refreshQueue()
      await load()
    } catch (e) {
      toastErr('批量重试资产任务失败', e)
    } finally {
      setBusy(null)
    }
  }

  const doCancelKfJobs = async (jobList: Job[]) => {
    const jobIds = jobList.map((j) => j.id)
    if (!jobIds.length || busy) return
    const running = jobList.filter((j) => j.status === 'running' || j.status === 'submitting').length
    if (running && !window.confirm(`取消选中的 ${jobIds.length} 个关键帧任务？\n\n${running} 个运行中任务会中断 ComfyUI 并等待确认；已生成图片保留。`)) return
    setBusy('kf-batch-cancel')
    try {
      const res = await cancelJobsBatch(jobIds, { confirm: true })
      app.toast(`已请求取消 ${res.cancelled} 个关键帧任务`, {
        tone: 'info',
        detail: res.requested > 0 ? `${res.requested} 个运行中任务正在中断 ComfyUI 并等待确认；已生成图片保留` : '排队任务已取消；已生成图片保留',
      })
      await refreshJobs()
      await app.refreshQueue()
      await load()
    } catch (e) {
      toastErr('批量取消关键帧任务失败', e)
    } finally {
      setBusy(null)
    }
  }

  const doRetryKfJobs = async (jobList: Job[]) => {
    const jobIds = jobList.map((j) => j.id)
    if (!jobIds.length || busy) return
    setBusy('kf-batch-retry')
    try {
      const res = await retryJobsBatch(jobIds, { confirm: true })
      app.toast(`已重试 ${res.retried} 个关键帧任务`, {
        tone: res.retried ? 'success' : 'warn',
        detail: res.errors.length ? batchErrorsText(res.errors) : '失败任务已作为新任务重新入队（旧任务记录保留）',
      })
      await refreshJobs()
      await app.refreshQueue()
      await load()
    } catch (e) {
      toastErr('批量重试关键帧任务失败', e)
    } finally {
      setBusy(null)
    }
  }

  /* ------------------------------------------------ 卡片批量（资料）操作 */
  const doBatchDeleteCards = async () => {
    if (demo || busy) return
    const chosen = cards.filter((c) => cardSel.selected.has(c.id))
    if (!chosen.length) return
    const withImg = chosen.filter((c) => Boolean(c.image)).length
    const activeCount = activeJobsForCards(chosen).length
    const names = chosen.slice(0, 8).map((c) => c.title || c.segment?.code || c.id.slice(-6)).join('、')
    if (
      !window.confirm(
        `批量删除选中的 ${chosen.length} 张关键帧卡片？\n\n${names}${chosen.length > 8 ? ` 等 ${chosen.length} 张` : ''}\n\n将同时删除卡片资料${withImg ? `和 ${withImg} 张图片文件` : ''}，不可恢复。若删除的图片是该段当前首帧，会自动回退到同段其他卡片图片或清除；相关视频/成片标为待重跑。${activeCount ? `\n\n注意：其中 ${activeCount} 个关键帧任务正在进行；删除后任务结果可能写入同段其他卡片，建议先「批量取消生成」。` : ''}`,
      )
    )
      return
    setBusy('kf-batch-delete-cards')
    try {
      const res = await batchKeyframeCards(pid, { action: 'delete', card_ids: chosen.map((c) => c.id), confirm: true })
      const ok = Number(res.ok ?? 0)
      const failed = Number(res.failed ?? 0)
      app.toast(`批量删除卡片：成功 ${ok}，失败 ${failed}`, {
        tone: failed ? 'warn' : 'success',
        detail: failed ? batchErrorsText(res.errors) : '卡片资料与图片文件已删除',
      })
      cardSel.clear()
      setPreviewKf(null)
      await load()
    } catch (e) {
      toastErr('批量删除卡片失败', e)
    } finally {
      setBusy(null)
    }
  }

  const doBatchSelectCards = async () => {
    if (demo || busy) return
    const all = cards.filter((c) => cardSel.selected.has(c.id))
    const chosen = all.filter((c) => Boolean(c.image) && Boolean(c.segment_id))
    const skipped = all.length - chosen.length
    if (!chosen.length) {
      app.toast('选中的卡片没有可设为当前的图片', { tone: 'warn', detail: '未生成图片或未关联段的卡片无法设为段首帧' })
      return
    }
    const segIds = new Set(chosen.map((c) => c.segment_id))
    const conflict = chosen.length > segIds.size
    if (
      !window.confirm(
        `将选中的 ${chosen.length} 张卡片图片设为各自所属段的当前首帧？${skipped ? `\n\n已跳过 ${skipped} 张未生成图片/未关联段的卡片。` : ''}${conflict ? '\n\n注意：同一段有多张选中时，只有最后处理的一张会成为该段当前首帧。' : ''}\n\n已有视频/成片的段会标为待重跑。`,
      )
    )
      return
    setBusy('kf-batch-select-cards')
    try {
      const res = await batchKeyframeCards(pid, { action: 'select', card_ids: chosen.map((c) => c.id) })
      const ok = Number(res.ok ?? 0)
      const failed = Number(res.failed ?? 0)
      app.toast(`批量设为当前：成功 ${ok}，失败 ${failed}`, {
        tone: failed ? 'warn' : 'success',
        detail: failed ? batchErrorsText(res.errors) : `已设为 ${segIds.size} 个段的当前首帧${conflict ? '（同段多张时最后一张生效）' : ''}`,
      })
      setPreviewKf(null)
      await load()
    } catch (e) {
      toastErr('批量设为当前失败', e)
    } finally {
      setBusy(null)
    }
  }

  /* ------------------------------------------------ 图片批量操作（卡片下的唯一图片） */
  const doBatchDeleteImages = async () => {
    if (demo || busy) return
    const chosen = cards.filter((c) => c.image && imageSel.selected.has(c.image.id))
    if (!chosen.length) return
    const activeCount = activeJobsForCards(chosen).length
    const names = chosen.slice(0, 8).map((c) => `${c.segment?.code ?? ''} ${c.title || '关键帧'}`.trim()).join('、')
    if (
      !window.confirm(
        `批量删除选中的 ${chosen.length} 张关键帧图片？\n\n${names}${chosen.length > 8 ? ` 等 ${chosen.length} 张` : ''}\n\n只删除图片文件与引用；对应卡片资料保留（仍可重新生成或手动加图）。若删除的图片是当前首帧，会自动回退到同段其他卡片图片或清除；相关视频/成片标为待重跑。不可恢复。${activeCount ? `\n\n注意：其中 ${activeCount} 个关键帧任务正在进行；删除后任务结果可能重新写入图片，建议先「批量取消生成」。` : ''}`,
      )
    )
      return
    setBusy('kf-batch-delete-images')
    try {
      const res = await batchKeyframes(pid, {
        action: 'delete',
        image_ids: chosen.map((c) => c.image!.id),
        confirm: true,
      })
      const ok = Number(res.ok ?? 0)
      const failed = Number(res.failed ?? 0)
      app.toast(`批量删除图片：成功 ${ok}，失败 ${failed}`, {
        tone: failed ? 'warn' : 'success',
        detail: failed ? batchErrorsText(res.errors) : '图片文件和引用已删除；卡片资料保留',
      })
      imageSel.clear()
      setPreviewKf(null)
      await load()
    } catch (e) {
      toastErr('批量删除图片失败', e)
    } finally {
      setBusy(null)
    }
  }

  const doBatchSelectImages = async () => {
    if (demo || busy) return
    const all = cards.filter((c) => c.image && imageSel.selected.has(c.image.id))
    const chosen = all.filter((c) => Boolean(c.segment_id))
    const skipped = all.length - chosen.length
    if (!chosen.length) {
      app.toast('选中的图片没有关联段', { tone: 'warn', detail: '请先编辑卡片资料选择所属段，再设为当前首帧' })
      return
    }
    const segIds = new Set(chosen.map((c) => c.segment_id))
    const conflict = chosen.length > segIds.size
    if (
      !window.confirm(
        `将选中的 ${chosen.length} 张图片设为各自所属段的当前首帧？${skipped ? `\n\n已跳过 ${skipped} 张未关联段的图片。` : ''}${conflict ? '\n\n注意：同一段有多张选中时，只有最后处理的一张会成为该段当前首帧。' : ''}\n\n已有视频/成片的段会标为待重跑。`,
      )
    )
      return
    setBusy('kf-batch-select-images')
    try {
      const res = await batchKeyframes(pid, { action: 'select', image_ids: chosen.map((c) => c.image!.id) })
      const ok = Number(res.ok ?? 0)
      const failed = Number(res.failed ?? 0)
      app.toast(`批量设为当前：成功 ${ok}，失败 ${failed}`, {
        tone: failed ? 'warn' : 'success',
        detail: failed ? batchErrorsText(res.errors) : `已设为 ${segIds.size} 个段的当前首帧${conflict ? '（同段多张时最后一张生效）' : ''}`,
      })
      setPreviewKf(null)
      await load()
    } catch (e) {
      toastErr('批量设为当前失败', e)
    } finally {
      setBusy(null)
    }
  }

  /* ------------------------------------------------ 卡片批量编辑资料 / 移动到段 */
  const openBatchEditCards = () => {
    if (!cardSel.selected.size) return
    setKfBatchEditForm({ title_on: false, title: '', prompt_on: false, prompt_text: '', note_on: false, note: '' })
    setKfBatchEditError(null)
    setKfBatchEditOpen(true)
  }

  const closeBatchEditCards = () => {
    if (kfBatchEditBusy) return
    setKfBatchEditOpen(false)
    setKfBatchEditError(null)
  }

  const doBatchEditCards = async () => {
    if (kfBatchEditBusy || demo) return
    const ids = cards.filter((c) => cardSel.selected.has(c.id)).map((c) => c.id)
    if (!ids.length) return
    const fields: Record<string, unknown> = {}
    const labels: string[] = []
    if (kfBatchEditForm.title_on) {
      fields.title = kfBatchEditForm.title.trim() || '关键帧卡片'
      labels.push('标题')
    }
    if (kfBatchEditForm.prompt_on) {
      fields.prompt_text = kfBatchEditForm.prompt_text
      labels.push('资料提示词')
    }
    if (kfBatchEditForm.note_on) {
      fields.note = kfBatchEditForm.note.trim()
      labels.push('备注')
    }
    if (!Object.keys(fields).length) {
      setKfBatchEditError(new ApiError('E_VALIDATION', '请至少勾选一个要修改的字段'))
      return
    }
    setKfBatchEditBusy(true)
    setKfBatchEditError(null)
    try {
      const res = await batchKeyframeCards(pid, { action: 'update', card_ids: ids, fields })
      const ok = Number(res.ok ?? 0)
      const failed = Number(res.failed ?? 0)
      setKfBatchEditOpen(false)
      app.toast(`批量编辑资料：成功 ${ok}，失败 ${failed}`, {
        tone: failed ? 'warn' : 'success',
        detail: failed ? batchErrorsText(res.errors) : `已更新 ${labels.join(' / ')}；不会重抽图片`,
      })
      await load()
    } catch (e) {
      setKfBatchEditError(isApiError(e) ? e : new ApiError('E_UNKNOWN', errorText(e)))
    } finally {
      setKfBatchEditBusy(false)
    }
  }

  const openBatchMoveCards = () => {
    if (!cardSel.selected.size) return
    const first = cards.find((c) => cardSel.selected.has(c.id))
    setKfBatchMoveSegId(first?.segment_id ?? segments[0]?.id ?? '')
    setKfBatchMoveSelect(false)
    setKfBatchMoveError(null)
    setKfBatchMoveOpen(true)
  }

  const closeBatchMoveCards = () => {
    if (kfBatchMoveBusy) return
    setKfBatchMoveOpen(false)
    setKfBatchMoveError(null)
  }

  const doBatchMoveCards = async () => {
    if (kfBatchMoveBusy || demo) return
    const ids = cards.filter((c) => cardSel.selected.has(c.id)).map((c) => c.id)
    if (!ids.length) return
    if (!kfBatchMoveSegId) {
      setKfBatchMoveError(new ApiError('E_VALIDATION', '请选择目标段'))
      return
    }
    setKfBatchMoveBusy(true)
    setKfBatchMoveError(null)
    try {
      const res = await batchKeyframeCards(pid, {
        action: 'move',
        card_ids: ids,
        segment_id: kfBatchMoveSegId,
        select: kfBatchMoveSelect,
      })
      const ok = Number(res.ok ?? 0)
      const failed = Number(res.failed ?? 0)
      const target = segments.find((s) => s.id === kfBatchMoveSegId)
      setKfBatchMoveOpen(false)
      app.toast(`批量移动到段：成功 ${ok}，失败 ${failed}`, {
        tone: failed ? 'warn' : 'success',
        detail: failed
          ? batchErrorsText(res.errors)
          : `已移动到 ${target?.code ?? '目标段'}${kfBatchMoveSelect ? '；有图卡片已设为该段当前首帧（同段多张时最后一张生效）' : '；未改变段首帧'}`,
      })
      await load()
    } catch (e) {
      setKfBatchMoveError(isApiError(e) ? e : new ApiError('E_UNKNOWN', errorText(e)))
    } finally {
      setKfBatchMoveBusy(false)
    }
  }

  /* ------------------------------------------------------------ 渲染 */
  if (demo) {
    return (
      <div className="page assets-page">
        <div className="page-head">
          <div>
            <div className="eyebrow">
              <Icon name="image" size={13} /> 资产与关键帧
            </div>
            <h1 className="page-title">资产与关键帧</h1>
            <div className="page-sub">演示项目为只读演示数据；真实项目可管理资产、生成/选定版本、管理关键帧卡片（卡片=资料，一卡一图；重抽替换图片）。</div>
          </div>
          <div className="page-head__actions">
            <Button size="sm" variant="secondary" icon="arrowLeft" onClick={() => navigate('/')}>
              项目列表
            </Button>
            <Button size="sm" variant="primary" icon="upload" onClick={() => navigate('/')}>
              去导入旧项目
            </Button>
          </div>
        </div>
        <div className="card">
          <EmptyState
            icon="image"
            title="演示项目不含真实资产/关键帧文件"
            description="请打开真实项目（新建或导入旧项目）体验：新增资产 → 生成（>3 需确认）→ 选版本 → 关键帧卡片（卡片=资料，一卡一图；重抽替换图片）→ 继续生产。"
            action={
              <Button variant="primary" icon="folder" onClick={() => navigate('/')}>
                返回项目列表
              </Button>
            }
            secondary={
              <Button variant="secondary" icon="home" onClick={() => navigate('/p/p_dusk_archive')}>
                回演示项目总览
              </Button>
            }
          />
        </div>
      </div>
    )
  }

  if (loading) {
    return (
      <div className="page assets-page">
        <div className="page-head">
          <div>
            <Skeleton width={140} height={12} />
            <div style={{ height: 8 }} />
            <Skeleton width={260} height={30} />
          </div>
        </div>
        <Skeleton height={56} radius={12} />
        <div style={{ height: 12 }} />
        <div className="assets-grid">
          <Skeleton height={240} radius={12} />
          <Skeleton height={240} radius={12} />
          <Skeleton height={240} radius={12} />
        </div>
      </div>
    )
  }

  if (error || !project) {
    return (
      <div className="page">
        <ErrorCard
          title="无法加载资产与关键帧"
          error={error ?? { message: '项目数据缺失' }}
          onRetry={() => void load()}
          actions={
            <Button size="sm" variant="ghost" icon="arrowLeft" onClick={() => navigate('/')}>
              返回项目列表
            </Button>
          }
        />
      </div>
    )
  }

  const pendingAssets = assets.filter((a) => !a.selected_version_id)
  const allAssetsTargets = pendingAssets.length ? pendingAssets : assets
  const missingImageCards = cards.filter((c) => !c.image)
  const allCardTargets = missingImageCards.length ? missingImageCards : cards
  const editingAsset = editAssetId ? assets.find((a) => a.id === editAssetId) ?? null : null
  const editingAssetActiveJob = editingAsset
    ? activeJobs.find((j) => j.stage === 'assets' && j.target_type === 'asset' && j.target_id === editingAsset.id)
    : undefined
  const kfRefSeg = kfRefSegId ? segments.find((s) => s.id === kfRefSegId) ?? null : null
  const kfRefTargetCard =
    (kfRefCardId ? cards.find((c) => c.id === kfRefCardId) ?? null : null) ??
    (kfRefSeg ? cards.find((c) => c.segment_id === kfRefSeg.id) ?? null : null)
  const kfRefActiveJob = kfRefTargetCard
    ? activeJobForCard(kfRefTargetCard)
    : kfRefSeg
      ? activeJobs.find((j) => j.stage === 'keyframes' && j.target_type === 'segment' && j.target_id === kfRefSeg.id)
      : undefined
  const kfPromptCard = kfPromptCardId ? cards.find((c) => c.id === kfPromptCardId) ?? null : null
  const kfPromptSeg = kfPromptCard?.segment_id ? segments.find((s) => s.id === kfPromptCard.segment_id) ?? null : null
  const kfPromptJob = kfPromptCard ? activeJobForCard(kfPromptCard) : undefined
  const activeCardJob = activeCard ? activeJobForCard(activeCard) : undefined
  const activeCardFailedJob = activeCard ? failedJobForCard(activeCard) : undefined
  const previewKfCard = previewKf ? cards.find((c) => c.id === previewKf.card.id) ?? null : null
  const previewKfImage = previewKfCard ? previewKfCard.image : null
  const previewKfSeg = previewKfCard?.segment_id ? segments.find((s) => s.id === previewKfCard.segment_id) ?? null : null
  const previewKfCurrent = Boolean(previewKfImage && previewKfSeg?.selected?.keyframe_id === previewKfImage.id)

  // 批量选择派生（卡片一套 / 图片一套 / 资产一套）
  const selectedAssetList = assets.filter((a) => assetSel.selected.has(a.id))
  const selectedAssetActiveJobs = activeJobs.filter(
    (j) => j.stage === 'assets' && j.target_type === 'asset' && assetSel.selected.has(j.target_id),
  )
  const selectedAssetFailedJobs = (() => {
    const seen = new Set<string>()
    const out: Job[] = []
    for (const a of selectedAssetList) {
      const latest = jobs.find((j) => j.stage === 'assets' && j.target_type === 'asset' && j.target_id === a.id)
      if (latest && isFailedJob(latest) && !retriedJobIds.has(latest.id) && !seen.has(latest.id)) {
        seen.add(latest.id)
        out.push(latest)
      }
    }
    return out
  })()
  const selectedCardList = cards.filter((c) => cardSel.selected.has(c.id))
  const selectedImageCards = cards.filter((c) => c.image && imageSel.selected.has(c.image.id))
  const selectedCardActiveJobs = activeJobsForCards(selectedCardList)
  const selectedCardFailedJobs = failedJobsForCards(selectedCardList)
  const selectedImageActiveJobs = activeJobsForCards(selectedImageCards)
  const selectedImageFailedJobs = failedJobsForCards(selectedImageCards)
  const copyImageCandidates = allCardImages.filter((x) => x.card.id !== activeCard?.id)
  const kfRefItemsById = new Map((kfRefData?.items ?? []).map((it) => [it.id, it]))
  const kfRefSelectedItems = kfRefOrder.map((id) => kfRefItemsById.get(id)).filter((it): it is NonNullable<typeof it> => Boolean(it))
  const kfRefAutoNames = (kfRefData?.auto_refs ?? []).map((id) => kfRefItemsById.get(id)?.name).filter((n): n is string => Boolean(n))
  const kfRefModeUsesRefs = !(kfMode === 't2i' || (kfWorkflow && !kfWfBindings.length))
  const kfRefSlotCap = kfRefModeUsesRefs && kfWorkflow && Number(kfRefData?.workflow_image_slots || 0) > 0
    ? Number(kfRefData?.workflow_image_slots)
    : 0
  const kfRefMaxSelectable = Math.max(1, Math.min(Number(kfRefData?.refs_max || 9), kfRefSlotCap || Number(kfRefData?.refs_max || 9)))
  const kfPromptPlaceholders = kfPromptCtx?.placeholders ?? []
  const kfPromptTokenLabel = kfPromptCtx?.placeholder_style === 'qwen' ? '<imageN>' : '<Picture N>'
  const kfPromptStyleLabel = kfPromptCtx?.engine === 'workflow'
    ? `工作流 · ${kfPromptTokenLabel}`
    : `${kfPromptCtx?.engine === 'h3img_edit' || kfPromptCtx?.engine === 'h3_image_edit' ? 'H3' : 'Qwen'} · ${kfPromptTokenLabel}`
  const kfPromptIsT2i = kfPromptCtx?.refs_mode === 't2i'
  const kfPromptUnified = kfPrompt.trim()
  const kfPromptPrefilledFromImage = Boolean(kfPromptCard && !String(kfPromptCard.prompt_text ?? '').trim() && kfPromptFromImage)
  const kfPromptDraftIssue = kfPromptTagError(kfPromptDraft)

  const assetModeLocked = Boolean(assetWorkflowId)
  const kfModeLocked = Boolean(kfWorkflowId)
  const assetPrimaryDisabled = !assets.length || busy !== null || (assetMode === 'i2i' && pendingAssets.length > 0)
  const assetPrimaryLabel = assetMode === 'i2i'
    ? (pendingAssets.length ? `图生图需先补底图（缺 ${pendingAssets.length}）` : '全部图生图（强制）')
    : (pendingAssets.length ? `生成缺失（${pendingAssets.length}）` : '全部重出（强制）')
  const assetModeOptions = [
    { value: 't2i', label: assetModeLocked ? '文生图（由工作流决定）' : '文生图（按项目 recipe）' },
    { value: 'i2i', label: assetModeLocked ? '图生图（由工作流决定）' : '图生图（用当前选中版本）' },
  ]
  const kfModeOptions = [
    { value: 'auto', label: kfModeLocked ? '自动（由工作流决定）' : '自动（有参考图→图生图，否则文生图）' },
    { value: 'i2i', label: kfModeLocked ? '图生图（由工作流决定）' : '图生图（用已选资产）' },
    { value: 't2i', label: kfModeLocked ? '文生图（由工作流决定）' : '文生图（不参考图）' },
  ]

  const assetWorkflowOptions = [
    { value: '', label: '默认（项目组合 recipe）' },
    ...imageWorkflows.map((wf) => {
      const bindings = workflowImageBindings(wf)
      const required = bindings.filter((b) => b.required).length
      const unsupported = required > 1
      return {
        value: wf.id,
        group: bindings.length ? '图片工作流 · 图生图' : '图片工作流 · 文生图',
        disabled: unsupported,
        label: `${wf.name} · ${bindings.length ? `图生图 ${bindings.length} 图${required ? `（必填 ${required}）` : ''}` : '文生图'}${unsupported ? '（资产页仅支持 1 张底图）' : ''}`,
      }
    }),
  ]
  const kfWorkflowOptions = [
    { value: '', label: '默认（项目组合 recipe）' },
    ...imageWorkflows.map((wf) => {
      const bindings = workflowImageBindings(wf)
      const required = bindings.filter((b) => b.required).length
      return {
        value: wf.id,
        group: bindings.length ? '图片工作流 · 图生图' : '图片工作流 · 文生图',
        label: `${wf.name} · ${bindings.length ? `图生图 ${bindings.length} 图${required ? `（必填 ${required}）` : ''}` : '文生图'}`,
      }
    }),
  ]

  const promptNote = assetWorkflow && !workflowHasPromptBinding(assetWorkflow)
    ? ' 该工作流未识别提示词绑定，统一提示词可能不生效。'
    : ''
  const kfPromptNote = kfWorkflow && !workflowHasPromptBinding(kfWorkflow)
    ? ' 该工作流未识别提示词绑定，统一提示词可能不生效。'
    : ''
  let genHint = ''
  if (tab === 'assets') {
    if (assetWorkflow) {
      if (assetWfBindings.length) {
        genHint = `已选「${assetWorkflow.name}」：图生图，${
          assetWfRequired ? `需要 ${assetWfRequired} 张必填图，` : ''
        }共 ${assetWfBindings.length} 个图片槽位；每个资产用当前选中版本填 image_1。${promptNote}`
      } else {
        genHint = `已选「${assetWorkflow.name}」：文生图，不传入参考图。${promptNote}`
      }
    } else {
      genHint = assetMode === 'i2i'
        ? '图生图：每个资产用当前选中版本作底图；若无选中版本则不可用，默认 recipe 不支持编辑时请选择一个图片工作流。'
        : '文生图：按项目 recipe 从资产视觉描述出图。'
    }
  } else if (kfWorkflow) {
    if (kfWfBindings.length) {
      genHint = `已选「${kfWorkflow.name}」：图生图，按顺序把该段已选资产填入 image_1…；必填 ${
        kfWfRequired
      } 张，当前已选资产图 ${selectedAssetImageCount} 张${
        kfWfRequired > selectedAssetImageCount ? '（数量不足，需先选定更多资产）' : ''
      }。${kfPromptNote}`
    } else {
      genHint = `已选「${kfWorkflow.name}」：文生图，不传入参考图。${kfPromptNote}`
    }
  } else if (kfMode === 'auto') {
    genHint = '自动：有已选资产参考图时图生图，否则回退文生图。'
  } else if (kfMode === 'i2i') {
    genHint = '图生图：用该段已选资产作参考；没有已选资产会报错。'
  } else {
    genHint = '文生图：不注入资产参考图。'
  }
  if (tab === 'assets' && assetMode === 'i2i' && pendingAssets.length) {
    genHint += ` 当前有 ${pendingAssets.length} 个资产还没有选中版本；图生图不可用，请先切回文生图补齐底图。`
  }
  if (tab === 'keyframes') {
    genHint += ' 卡片资料提示词优先于此处统一提示词；卡片未填资料提示词时才会用统一提示词或沿用段关键帧提示词/自动推导。'
  }

  /* ------------------------------------------------------------ 批量操作栏动作 */
  const assetBatchActions: BatchAction[] = [
    {
      key: 'gen',
      label: `批量生成（${selectedAssetList.length}）`,
      icon: 'wand',
      variant: 'primary',
      onClick: () => requestGenerateAssets(selectedAssetList, false),
      loading: busy === 'assets',
      disabled: busy !== null || !selectedAssetList.length,
      title: '为选中资产生成图片（force=false；已有选中版本的会按当前参数复用/补齐；>3 个会二次确认）',
    },
    {
      key: 'regen',
      label: `批量重抽（${selectedAssetList.length}）`,
      icon: 'refresh',
      onClick: () => requestGenerateAssets(selectedAssetList, true),
      loading: busy === 'assets',
      disabled: busy !== null || !selectedAssetList.length,
      title: '强制重抽选中资产（force=true；生成新版本，旧版保留；>3 个会二次确认）',
    },
    {
      key: 'cancel',
      label: `批量取消生成（${selectedAssetActiveJobs.length}）`,
      icon: 'xCircle',
      onClick: () => void doCancelAssetJobs(selectedAssetActiveJobs),
      loading: busy === 'assets-batch-cancel',
      disabled: busy !== null || !selectedAssetActiveJobs.length,
      title: selectedAssetActiveJobs.length
        ? '取消选中资产进行中的生成任务（运行中的会中断 ComfyUI 并等待确认；已生成文件保留）'
        : '选中的资产没有进行中的生成任务',
    },
    {
      key: 'retry',
      label: `批量重试失败（${selectedAssetFailedJobs.length}）`,
      icon: 'rotate',
      onClick: () => void doRetryAssetJobs(selectedAssetFailedJobs),
      loading: busy === 'assets-batch-retry',
      disabled: busy !== null || !selectedAssetFailedJobs.length,
      title: selectedAssetFailedJobs.length
        ? '重试选中资产最近失败的生成任务（每个失败任务生成一个新排队任务）'
        : '选中的资产没有待重试的失败任务',
    },
    {
      key: 'delete',
      label: `批量删除资产（${selectedAssetList.length}）`,
      icon: 'trash',
      variant: 'danger',
      onClick: () => void doDeleteSelectedAssets(),
      loading: busy === 'delete-assets-batch',
      disabled: busy !== null || !selectedAssetList.length,
      title: '删除选中资产及全部生成图版本（不可恢复；关键帧/视频保留但标为待重跑）',
    },
  ]

  const cardBatchActions: BatchAction[] = [
    {
      key: 'gen',
      label: `批量生成图片（${selectedCardList.length}）`,
      icon: 'wand',
      variant: 'primary',
      onClick: () => requestGenerateCards(selectedCardList, false, { smart: true }),
      loading: busy === 'keyframes',
      disabled: busy !== null || !selectedCardList.length,
      title: '为选中卡片生成图片：未生成的按 force=false 补齐，已有图的原地重抽替换；>3 张会二次确认',
    },
    {
      key: 'edit',
      label: '批量编辑资料',
      icon: 'fileText',
      onClick: openBatchEditCards,
      disabled: busy !== null || !selectedCardList.length,
      title: '批量修改选中卡片的标题/资料提示词/备注（不重抽图片）',
    },
    {
      key: 'move',
      label: '批量移动到段',
      icon: 'arrowRight',
      onClick: openBatchMoveCards,
      disabled: busy !== null || !selectedCardList.length,
      title: '把选中卡片移动到目标段（可选设为该段当前首帧）',
    },
    {
      key: 'select',
      label: '批量设为当前',
      icon: 'pin',
      onClick: () => void doBatchSelectCards(),
      loading: busy === 'kf-batch-select-cards',
      disabled: busy !== null || !selectedCardList.some((c) => Boolean(c.image)),
      title: '把选中卡片（有图片的）设为各自所属段的当前首帧',
    },
    {
      key: 'cancel',
      label: `批量取消生成（${selectedCardActiveJobs.length}）`,
      icon: 'xCircle',
      onClick: () => void doCancelKfJobs(selectedCardActiveJobs),
      loading: busy === 'kf-batch-cancel',
      disabled: busy !== null || !selectedCardActiveJobs.length,
      title: selectedCardActiveJobs.length
        ? '取消选中卡片进行中的关键帧任务（运行中的会中断 ComfyUI 并等待确认）'
        : '选中的卡片没有进行中的关键帧任务',
    },
    {
      key: 'retry',
      label: `批量重试失败（${selectedCardFailedJobs.length}）`,
      icon: 'rotate',
      onClick: () => void doRetryKfJobs(selectedCardFailedJobs),
      loading: busy === 'kf-batch-retry',
      disabled: busy !== null || !selectedCardFailedJobs.length,
      title: selectedCardFailedJobs.length
        ? '重试选中卡片最近失败的关键帧任务'
        : '选中的卡片没有待重试的失败任务',
    },
    {
      key: 'delete',
      label: `批量删除卡片（${selectedCardList.length}）`,
      icon: 'trash',
      variant: 'danger',
      onClick: () => void doBatchDeleteCards(),
      loading: busy === 'kf-batch-delete-cards',
      disabled: busy !== null || !selectedCardList.length,
      title: '删除选中卡片及其图片（不可恢复；当前首帧会回退，相关视频/成片标为待重跑）',
    },
  ]

  const imageBatchActions: BatchAction[] = [
    {
      key: 'regen',
      label: `批量重跑/替换图片（${selectedImageCards.length}）`,
      icon: 'refresh',
      variant: 'primary',
      onClick: () => requestGenerateCards(selectedImageCards, true),
      loading: busy === 'keyframes',
      disabled: busy !== null || !selectedImageCards.length,
      title: '按选中图片所在卡片重抽（force=true；原地替换图片，旧图归档；>3 张会二次确认）',
    },
    {
      key: 'select',
      label: '批量设为当前',
      icon: 'pin',
      onClick: () => void doBatchSelectImages(),
      loading: busy === 'kf-batch-select-images',
      disabled: busy !== null || !selectedImageCards.length,
      title: '把选中图片设为各自所属段的当前首帧',
    },
    {
      key: 'cancel',
      label: `批量取消生成（${selectedImageActiveJobs.length}）`,
      icon: 'xCircle',
      onClick: () => void doCancelKfJobs(selectedImageActiveJobs),
      loading: busy === 'kf-batch-cancel',
      disabled: busy !== null || !selectedImageActiveJobs.length,
      title: selectedImageActiveJobs.length
        ? '取消选中图片进行中的关键帧任务（运行中的会中断 ComfyUI 并等待确认）'
        : '选中的图片没有进行中的关键帧任务',
    },
    {
      key: 'retry',
      label: `批量重试失败（${selectedImageFailedJobs.length}）`,
      icon: 'rotate',
      onClick: () => void doRetryKfJobs(selectedImageFailedJobs),
      loading: busy === 'kf-batch-retry',
      disabled: busy !== null || !selectedImageFailedJobs.length,
      title: selectedImageFailedJobs.length
        ? '重试选中图片最近失败的关键帧任务'
        : '选中的图片没有待重试的失败任务',
    },
    {
      key: 'delete',
      label: `批量删除图片（${selectedImageCards.length}）`,
      icon: 'trash',
      variant: 'danger',
      onClick: () => void doBatchDeleteImages(),
      loading: busy === 'kf-batch-delete-images',
      disabled: busy !== null || !selectedImageCards.length,
      title: '只删除选中图片（卡片资料保留；当前首帧会回退，相关视频/成片标为待重跑）',
    },
  ]

  return (
    <div className="page assets-page">
      <div className="page-head">
        <div>
          <div className="eyebrow">
            <Icon name="image" size={13} /> 资产与关键帧
            <span className="eyebrow__sep">/</span>
            {project.title}
          </div>
          <h1 className="page-title">
            资产与关键帧
            <span className="page-title__badges">
              <Badge tone="neutral">{styleLabel(DEMO_STYLES, project.style)}</Badge>
              <Badge tone="neutral">{assets.length} 资产 · {cardTotal} 卡片 / {imageTotal} 图</Badge>
              {activeCount > 0 ? <Badge tone="info" dot>任务 {activeCount} 个进行中</Badge> : null}
              {activeJobs.some((j) => j.progress?.blocked_by_external) ? <Badge tone="warn">等待 ComfyUI 空闲</Badge> : null}
            </span>
          </h1>
          <div className="page-sub">
            资产（角色/场景/道具/RefMod）→ 生成/选定版本 → 关键帧卡片（卡片 = 资料：提示词 / 参考图 / 所属段 / 备注；一卡一图，重抽原地替换图片，备选请新增卡片）→ 继续生产进入视频。图片来自 <code>/api/media/&lt;pid&gt;/…</code>。
          </div>
        </div>
        <div className="page-head__actions">
          <Button size="sm" variant="ghost" icon="refresh" onClick={() => { void load(); void refreshJobs() }}>
            刷新
          </Button>
          <Button size="sm" variant="secondary" icon="home" onClick={() => navigate(`/p/${pid}`)}>
            项目总览
          </Button>
          <Button size="sm" variant="secondary" icon="sparkles" onClick={() => navigate(`/p/${pid}/screenplay`)}>
            剧本与提示词
          </Button>
          <Button size="sm" variant="primary" icon="play" onClick={() => void runContinue()} loading={busy === 'continue'} title="逐阶段补齐：缺失资产用文生图（可用所选文生图工作流），关键帧按段默认卡片与下方生成设置，视频沿用默认">继续生产</Button>
        </div>
      </div>

      {app.queue?.comfy?.online === false ? (
        <InlineNote tone="warn" className="assets-fail-note">
          <strong>ComfyUI 当前离线（127.0.0.1:8188）：</strong> 生成任务会安全排队等待，不会失败；启动 8188 后 Worker 会自动执行（不是生成接口坏了）。当前队列：运行 {app.queue?.counts?.running ?? 0} / 排队 {app.queue?.counts?.queued ?? 0}。
        </InlineNote>
      ) : null}

      {activeJobs.length > 0 ? (
        <div className="job-banner">
          <Spinner size={18} label="任务进行中" />
          <div className="job-banner__body">
            <div className="job-banner__title">
              有 {activeJobs.length} 个任务进行中
              {activeJobs[0] ? <span className="muted"> · {jobProgressLabel(activeJobs[0])}</span> : null}
            </div>
            <div className="job-banner__list">
              {activeJobs.slice(0, 4).map((j) => (
                <span key={j.id} className="job-banner__item">
                  <Badge tone="info" size="sm">{j.stage}</Badge>
                  <span className="mono">{j.id.slice(-8)}</span>
                  <StatusBadge status={j.status} size="sm" label={jobProgressLabel(j)} />
                  <Button
                    size="sm"
                    variant="ghost"
                    icon="x"
                    onClick={() => void doCancelJob(j)}
                    loading={cancelBusy === j.id}
                    disabled={Boolean(cancelBusy) || Boolean(j.cancel_requested_at)}
                  >
                    {j.cancel_requested_at ? '取消中…' : '取消'}
                  </Button>
                </span>
              ))}
            </div>
            <div className="job-banner__hint">任务在后台串行执行（ComfyUI 有外部任务时 Worker 会等待）；任务状态每 2.5s 自动刷新，完成后自动更新图片/版本。运行中的任务取消时会中断 ComfyUI 并等待确认。</div>
          </div>
          <div className="job-banner__actions">
            <Button
              size="sm"
              variant="ghost"
              icon="xCircle"
              onClick={() => void doStopAll()}
              loading={cancelBusy === 'all'}
              disabled={Boolean(cancelBusy)}
              title="停止当前项目的全部排队/运行任务；运行中的任务会中断 ComfyUI 并等待确认"
            >
              停止全部
            </Button>
            <Button size="sm" variant="secondary" icon="list" onClick={() => navigate(`/p/${pid}/finish`)}>
              运行中心
            </Button>
          </div>
        </div>
      ) : null}
      {latestFailed && activeJobs.length === 0 ? (
        <InlineNote tone="warn" className="assets-fail-note">
          <strong>最近有任务失败：</strong> {latestFailed.error_code ?? 'E_JOB'}：{latestFailed.error_message ?? '未知错误'}（{latestFailed.stage} · {latestFailed.id.slice(-8)}）。
          <button type="button" className="link-btn" onClick={() => navigate(`/p/${pid}/finish`)}>
            去运行中心重试 →
          </button>
        </InlineNote>
      ) : null}

      <div className="assets-toolbar">
        <Tabs
          variant="underline"
          ariaLabel="资产/关键帧"
          value={tab}
          onChange={(v) => setTab(v as 'assets' | 'keyframes')}
          items={[
            { key: 'assets', label: '资产', icon: 'users', count: assets.length },
            { key: 'keyframes', label: '关键帧卡片', icon: 'image', count: cardTotal },
          ]}
        />
        {tab === 'assets' ? (
          <div className="assets-toolbar__actions">
            <Checkbox
              checked={assetSel.allSelected}
              indeterminate={assetSel.someSelected && !assetSel.allSelected}
              disabled={!assets.length}
              onChange={(checked) => (checked ? assetSel.selectAll() : assetSel.clear())}
              label={`全选资产（${assets.length}）`}
              ariaLabel="全选资产"
            />
            <Button size="sm" variant="secondary" icon="plus" onClick={openCreateAsset}>
              新增资产
            </Button>
            <Button
              size="sm"
              variant="primary"
              icon="wand"
              onClick={() => requestGenerateAssets(allAssetsTargets, pendingAssets.length === 0)}
              disabled={assetPrimaryDisabled}
              title={assetMode === 'i2i' && pendingAssets.length
                ? '图生图需要每个资产已有选中版本；请先切回文生图补齐缺失资产，或使用上方「继续生产」'
                : assetMode === 'i2i' ? '用每个资产当前选中版本作为底图，重出全部资产' : undefined}
            >
              {assetPrimaryLabel}
            </Button>
          </div>
        ) : (
          <div className="assets-toolbar__actions">
            <Button size="sm" variant="secondary" icon="plus" onClick={openCreateCard} disabled={!segments.length || busy !== null} title="新增一张关键帧卡片（资料）：一卡一图；备选请新增卡片">
              新增卡片
            </Button>
            <Button size="sm" variant="secondary" icon="layers" onClick={openBatchCreateCards} disabled={!segments.length || busy !== null} title="按选中的段各新增一张关键帧卡片（资料）；适合批量补卡，一卡一图">
              批量新增卡片
            </Button>
            <Button
              size="sm"
              variant="primary"
              icon="wand"
              onClick={() => requestGenerateCards(allCardTargets, missingImageCards.length === 0, { smart: true })}
              disabled={!cards.length || busy !== null}
              title={missingImageCards.length
                ? `为 ${missingImageCards.length} 张还没有图片的卡片生成图片`
                : '所有卡片已有图片：将原地重抽全部图片（旧图归档）'}
            >
              {missingImageCards.length ? `生成缺失图片（${missingImageCards.length} 张卡片）` : `全部重抽图片（强制，${cards.length} 张）`}
            </Button>
            <Button size="sm" variant="secondary" icon="sparkles" onClick={() => navigate(`/p/${pid}/video`)}>
              去视频页
            </Button>
          </div>
        )}
      </div>

      <div className="gen-bar" role="group" aria-label="生成设置">
        <div className="gen-bar__row">
          <span className="gen-bar__title">
            <Icon name="sliders" size={13} /> 生成设置
          </span>
          <label className="gen-bar__field">
            <span>生成方式</span>
            <Select
              size="sm"
              value={tab === 'assets' ? assetMode : kfMode}
              options={tab === 'assets' ? assetModeOptions : kfModeOptions}
              onChange={(v) => (tab === 'assets' ? setAssetMode(v as 't2i' | 'i2i') : setKfMode(v as 'auto' | 't2i' | 'i2i'))}
              disabled={tab === 'assets' ? assetModeLocked : kfModeLocked}
              aria-label="生成方式"
            />
          </label>
          <label className="gen-bar__field gen-bar__field--workflow">
            <span>对应工作流</span>
            <Select
              size="sm"
              value={tab === 'assets' ? assetWorkflowId : kfWorkflowId}
              options={tab === 'assets' ? assetWorkflowOptions : kfWorkflowOptions}
              onChange={(v) => (tab === 'assets' ? changeAssetWorkflow(v) : changeKfWorkflow(v))}
              aria-label="对应工作流"
            />
          </label>
          <Button size="sm" variant="ghost" icon="refresh" onClick={() => void loadImageWorkflows()} loading={workflowLoading}>
            刷新工作流
          </Button>
          {workflowError ? <span className="gen-bar__error">图片工作流加载失败：{workflowError}</span> : null}
        </div>
        <div className="gen-bar__row gen-bar__row--prompt">
          <TextInput
            className="gen-bar__prompt"
            value={tab === 'assets' ? assetPrompt : kfPrompt}
            onChange={(e) => (tab === 'assets' ? setAssetPrompt(e.target.value) : setKfPrompt(e.target.value))}
            placeholder={tab === 'assets' ? '统一提示词（可选，留空=按资产自动）' : '统一提示词（可选；卡片资料提示词优先，留空=沿用段提示词/自动）'}
            aria-label="统一提示词"
            spellCheck={false}
          />
          <span className="gen-bar__hint">{genHint}</span>
        </div>
      </div>

      {tab === 'assets' ? (
        assets.length === 0 ? (
          <div className="card">
            <EmptyState
              icon="users"
              title="还没有资产"
              description="新增角色/场景/道具/RefMod 资产（名称 + 视觉描述），再点「生成缺失」出图。若从旧项目导入，资产会随 manifest 自动带入。"
              action={
                <Button variant="primary" icon="plus" onClick={openCreateAsset}>
                  新增第一个资产
                </Button>
              }
              secondary={
                <Button variant="secondary" icon="folder" onClick={() => navigate('/')}>
                  导入旧项目
                </Button>
              }
            />
          </div>
        ) : (
          <div className="assets-grid">
            {assets.map((a) => {
              const checked = assetSel.selected.has(a.id)
              const sel = a.selected_version ?? null
              const img = mediaPath(sel?.image_path, pid)
              const versions = a.versions ?? []
              const activeAssetJob = activeJobs.find((j) => j.stage === 'assets' && j.target_type === 'asset' && j.target_id === a.id)
              return (
                <article key={a.id} className={cls('asset-card', checked && 'is-checked', !sel && 'asset-card--pending', activeAssetJob && 'is-generating')}>
                  <div className="asset-card__media">
                    <button
                      type="button"
                      className="asset-card__imgbtn"
                      onClick={() => {
                        if (sel) setPreviewAsset({ asset: a, version: sel })
                        else if (versions[0]) setPreviewAsset({ asset: a, version: versions[0] })
                      }}
                      title={sel ? '查看/切换版本' : '尚无生成图'}
                    >
                      {img ? (
                        <img src={img} alt={`${a.name} 选中版本`} loading="lazy" className="asset-card__img" />
                      ) : (
                        <span className="asset-card__placeholder">
                          <Icon name={KIND_ICON[a.kind] ?? 'image'} size={28} />
                          <span>{sel ? '图片缺失' : '未生成'}</span>
                        </span>
                      )}
                    </button>
                    <div className="asset-card__badges">
                      <Badge tone="neutral" size="sm">{KIND_LABEL[a.kind] ?? a.kind}</Badge>
                      {sel ? <Badge tone="success" size="sm">v{sel.version} 已选</Badge> : <Badge tone="warn" size="sm">未生成</Badge>}
                      {versions.length > 1 ? <Badge tone="info" size="sm">{versions.length} 版</Badge> : null}
                    </div>
                    <label className="asset-card__check" onClick={(e) => e.stopPropagation()}>
                      <Checkbox
                        checked={checked}
                        onChange={(v) => assetSel.toggle(a.id, v)}
                        ariaLabel={`选择资产 ${a.name}`}
                      />
                    </label>
                    {activeAssetJob ? (
                      <span className="gen-spinner-overlay" role="status" aria-live="polite">
                        <Spinner size={26} label={`${a.name} 生成中`} />
                        <span className="gen-spinner-overlay__label">生成中…</span>
                        <span className="gen-spinner-overlay__sub">{jobProgressLabel(activeAssetJob)}</span>
                      </span>
                    ) : null}
                  </div>
                  <div className="asset-card__body">
                    <div className="asset-card__title-row">
                      <h3 className="asset-card__name" title={a.name}>{a.name}</h3>
                      <span className="asset-card__role">{a.role ?? defaultRole(a.kind)}</span>
                    </div>
                    {a.meta?.visual ? <div className="asset-card__visual" title={String(a.meta.visual)}>{String(a.meta.visual)}</div> : null}
                    <div className="asset-card__meta">
                      {sel ? (
                        <>
                          <span>v{sel.version}</span>
                          <span>·</span>
                          <span>{sel.engine ?? '—'}</span>
                          {sel.seed != null ? (<><span>·</span><span>seed {sel.seed}</span></>) : null}
                          {sel.created_at ? (<><span>·</span><span>{fmtRelative(sel.created_at)}</span></>) : null}
                        </>
                      ) : (
                        <span>尚未生成版本（可生成或继续生产）</span>
                      )}
                    </div>
                    <div className="asset-card__versions">
                      {versions.slice(0, 6).map((v) => (
                        <button
                          key={v.id}
                          type="button"
                          className={cls('asset-ver', v.id === a.selected_version_id && 'is-active')}
                          onClick={() => setPreviewAsset({ asset: a, version: v })}
                          title={`v${v.version} · ${v.engine ?? ''} · 点击预览/选定`}
                        >
                          {v.image_path ? <img src={mediaPath(v.image_path, pid)} alt={`v${v.version}`} loading="lazy" /> : <Icon name="image" size={14} />}
                          <span>v{v.version}</span>
                        </button>
                      ))}
                      {versions.length === 0 ? <span className="muted">无版本</span> : null}
                    </div>
                    <div className="asset-card__actions">
                      <Button
                        size="sm"
                        variant="ghost"
                        icon="fileText"
                        onClick={() => openEditAsset(a)}
                        disabled={busy !== null}
                        title="修改资产名称/角色/视觉提示词；保存后可立即按新提示词重抽（旧版保留）"
                      >
                        编辑提示词
                      </Button>
                      <Button
                        size="sm"
                        variant="secondary"
                        icon="refresh"
                        onClick={() => requestGenerateAssets([a], true)}
                        loading={Boolean(activeAssetJob)}
                        disabled={busy !== null || (assetMode === 'i2i' && !sel?.image_path) || Boolean(activeAssetJob)}
                        title={activeAssetJob
                          ? `正在生成… ${jobProgressLabel(activeAssetJob)}`
                          : assetMode === 'i2i' && !sel?.image_path
                            ? '图生图需要先有选中版本作为底图'
                            : `强制重出该资产（${assetMode === 'i2i' ? '图生图' : '文生图'}，新版本，旧版保留）`}
                      >
                        重抽
                      </Button>
                      {sel ? (
                        <Button size="sm" variant="ghost" icon="eye" onClick={() => setPreviewAsset({ asset: a, version: sel })}>
                          版本/预览
                        </Button>
                      ) : (
                        <Button
                          size="sm"
                          variant="primary"
                          icon="wand"
                          onClick={() => requestGenerateAssets([a], false)}
                          loading={Boolean(activeAssetJob)}
                          disabled={busy !== null || assetMode === 'i2i' || Boolean(activeAssetJob)}
                          title={activeAssetJob
                            ? `正在生成… ${jobProgressLabel(activeAssetJob)}`
                            : assetMode === 'i2i' ? '图生图需要先有选中版本作为底图；请切换文生图或先生成一张' : undefined}
                        >
                          生成
                        </Button>
                      )}
                      {activeAssetJob ? (
                        <Button
                          size="sm"
                          variant="ghost"
                          icon="x"
                          onClick={() => void doCancelJob(activeAssetJob)}
                          loading={cancelBusy === activeAssetJob.id}
                          disabled={Boolean(cancelBusy) || Boolean(activeAssetJob.cancel_requested_at)}
                          title="停止该资产的生成任务；运行中的任务会中断 ComfyUI 并等待确认"
                        >
                          {activeAssetJob.cancel_requested_at ? '取消中…' : '停止生成'}
                        </Button>
                      ) : null}
                      <Button
                        size="sm"
                        variant="danger"
                        icon="trash"
                        onClick={() => void doDeleteAsset(a)}
                        loading={busy === `delete-asset-${a.id}`}
                        disabled={busy !== null}
                        title="删除该资产及全部生成图版本（不可恢复；关键帧/视频保留但标为待重跑）"
                      >
                        删除
                      </Button>
                    </div>
                  </div>
                </article>
              )
            })}
          </div>
        )
      ) : (
        <>
          {cardsError ? (
            <InlineNote tone="warn" className="assets-fail-note">
              <strong>关键帧卡片接口不可用：</strong> {cardsError.code}：{cardsError.message}
              <button type="button" className="link-btn" onClick={() => void load()}>
                重试加载 →
              </button>
            </InlineNote>
          ) : null}

          <div className="kf-layout">
            <div className="kf-list">
              <div className="kf-list__head">
                <TextInput
                  value={kfQuery}
                  onChange={(e) => setKfQuery(e.target.value)}
                  placeholder="搜索卡片：段号/标题/提示词/备注/引擎…"
                  aria-label="搜索关键帧卡片"
                  className="kf-search"
                />
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <Select
                    size="sm"
                    value={kfImageFilter}
                    onChange={(v) => setKfImageFilter(v as 'all' | 'with' | 'without')}
                    options={[
                      { value: 'all', label: '全部卡片' },
                      { value: 'with', label: '已生成图片' },
                      { value: 'without', label: '未生成图片' },
                    ]}
                    aria-label="按图片状态筛选"
                  />
                  <span className="muted kf-search-hint">
                    共 {cardTotal} 张卡片 · {withImageTotal} 已生成 / {imageTotal} 张图片
                    {visibleCards.length !== cards.length ? ` · 当前显示 ${visibleCards.length}` : ''}
                  </span>
                  <Checkbox
                    checked={cardSel.allSelected}
                    indeterminate={cardSel.someSelected && !cardSel.allSelected}
                    disabled={!visibleCardIds.length}
                    onChange={(checked) => (checked ? cardSel.selectAll() : cardSel.clear())}
                    label={`全选卡片（${visibleCardIds.length}）`}
                    ariaLabel="全选当前列表卡片"
                  />
                  <Checkbox
                    checked={imageSel.allSelected}
                    indeterminate={imageSel.someSelected && !imageSel.allSelected}
                    disabled={!visibleImageIds.length}
                    onChange={(checked) => (checked ? imageSel.selectAll() : imageSel.clear())}
                    label={`全选图片（${visibleImageIds.length}）`}
                    ariaLabel="全选当前列表图片"
                  />
                </div>
                {kfQueryNorm || kfImageFilter !== 'all' ? (
                  <div className="muted kf-search-hint">
                    筛选后 {visibleCards.length} 张卡片 / {visibleImageIds.length} 张图片{' '}
                    <button
                      type="button"
                      className="link-btn"
                      onClick={() => {
                        setKfQuery('')
                        setKfImageFilter('all')
                      }}
                    >
                      清除筛选
                    </button>
                  </div>
                ) : null}
              </div>
              {cards.length === 0 ? (
                <div className="card">
                  <EmptyState
                    compact
                    icon={segments.length ? 'image' : 'list'}
                    title={segments.length ? '还没有关键帧卡片' : '还没有段表'}
                    description={
                      segments.length
                        ? '关键帧卡片 = 资料（提示词 / 参考图 / 所属段 / 备注），一卡一图；列表数量 = 卡片数量。可「新增卡片」，或点「继续生产」自动按段补卡。'
                        : '关键帧卡片按段关联；请先到「剧本与分镜」建段表，或导入旧项目。'
                    }
                    action={
                      segments.length ? (
                        <Button size="sm" variant="primary" icon="plus" onClick={openCreateCard}>
                          新增关键帧卡片
                        </Button>
                      ) : (
                        <Button size="sm" variant="primary" icon="book" onClick={() => navigate(`/p/${pid}/screenplay`)}>
                          去剧本与分镜
                        </Button>
                      )
                    }
                    secondary={
                      segments.length ? (
                        <Button size="sm" variant="secondary" icon="users" onClick={() => setTab('assets')}>
                          先去检查资产
                        </Button>
                      ) : undefined
                    }
                  />
                </div>
              ) : visibleCards.length === 0 ? (
                <div className="card">
                  <EmptyState
                    compact
                    icon="search"
                    title="没有匹配的卡片"
                    description="换一个关键词或图片状态筛选。"
                    action={
                      <Button
                        size="sm"
                        variant="ghost"
                        icon="x"
                        onClick={() => {
                          setKfQuery('')
                          setKfImageFilter('all')
                        }}
                      >
                        清除筛选
                      </Button>
                    }
                  />
                </div>
              ) : (
                visibleCards.map((card) => {
                  const segView = card.segment_id ? segments.find((s) => s.id === card.segment_id) ?? null : null
                  const seg = segView ?? card.segment ?? null
                  const img = card.image ?? null
                  const thumb = mediaPath(img?.image_path, pid)
                  const isActive = card.id === activeCardId
                  const cardJob = activeJobForCard(card)
                  const failedJob = failedJobForCard(card)
                  const cardChecked = cardSel.selected.has(card.id)
                  const imgChecked = Boolean(img && imageSel.selected.has(img.id))
                  const isCurrent = isCardImageCurrent(card, img)
                  return (
                    <div key={card.id} className="kf-row-wrap">
                      <Checkbox
                        checked={cardChecked}
                        onChange={(v) => cardSel.toggle(card.id, v)}
                        ariaLabel={`选择卡片 ${card.title || seg?.code || card.id}`}
                      />
                      <div
                        role="button"
                        tabIndex={0}
                        className={cls('kf-row', isActive && 'is-active')}
                        style={{ cursor: 'pointer' }}
                        onClick={() => setActiveCardId(card.id)}
                        onKeyDown={(e) => {
                          // 图片复选框等内部控件自己处理键盘事件，不触发整行切换。
                          if (e.target !== e.currentTarget) return
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault()
                            setActiveCardId(card.id)
                          }
                        }}
                      >
                        <span className="kf-row__thumb">
                          {thumb ? <img src={thumb} alt="" loading="lazy" /> : <Icon name="image" size={18} />}
                          {img ? (
                            <span
                              style={{
                                position: 'absolute',
                                top: 1,
                                left: 1,
                                zIndex: 2,
                                background: 'color-mix(in srgb, var(--surface) 88%, transparent)',
                                borderRadius: 5,
                                padding: '0 2px',
                                boxShadow: 'var(--shadow-sm)',
                              }}
                              onClick={(e) => e.stopPropagation()}
                              title="选择这张图片（图片批量操作）"
                            >
                              <Checkbox
                                checked={imgChecked}
                                onChange={(v) => imageSel.toggle(img.id, v)}
                                ariaLabel={`选择图片：${card.title || seg?.code || card.id}`}
                              />
                            </span>
                          ) : null}
                          {cardJob ? (
                            <span className="gen-spinner-overlay gen-spinner-overlay--thumb" role="status" aria-live="polite">
                              <Spinner size={18} label={`${seg?.code ?? card.title} 生成中`} />
                            </span>
                          ) : null}
                        </span>
                        <span className="kf-row__main">
                          <span className="kf-row__top">
                            <span className="mono kf-row__code">{seg?.code ?? '未关联段'}</span>
                            <span className="kf-row__title">{card.title || seg?.title || '未命名卡片'}</span>
                          </span>
                          <span className="kf-row__meta">
                            {img ? <Badge tone="success" size="sm">已生成 v{img.version ?? '?'}</Badge> : <Badge tone="warn" size="sm">未生成</Badge>}
                            {img?.status === 'legacy_missing' ? <Badge tone="warn" size="sm">图片缺失</Badge> : null}
                            {isCurrent ? <Badge tone="accent" size="sm">当前首帧</Badge> : null}
                            {cardJob ? <StatusBadge status={cardJob.status} size="sm" label={jobProgressLabel(cardJob)} /> : null}
                            {failedJob && !cardJob ? <StatusBadge status={failedJob.status} size="sm" label={jobProgressLabel(failedJob)} /> : null}
                            {img?.engine ? <span className="muted">{img.engine}</span> : null}
                            {seg?.title && card.title && card.title !== seg.title ? (
                              <span className="muted" title={seg.title} style={{ maxWidth: 110, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                段：{seg.title}
                              </span>
                            ) : null}
                            {segView?.motion ? <span className="muted">{motionLabel(segView.motion)}</span> : null}
                          </span>
                          {card.note ? (
                            <span className="kf-card__note" title={card.note}>
                              备注：{card.note}
                            </span>
                          ) : img?.params?.note ? (
                            <span className="kf-card__note" title={String(img.params.note)}>
                              图片备注：{String(img.params.note)}
                            </span>
                          ) : null}
                        </span>
                        <Icon name="chevronRight" size={14} />
                      </div>
                    </div>
                  )
                })
              )}
            </div>

            <div className="card kf-detail">
              {!activeCard ? (
                <EmptyState
                  compact
                  icon="image"
                  title="选择左侧关键帧卡片查看详情"
                  description="卡片 = 资料（提示词 / 参考图 / 所属段 / 备注），每张卡片只对应一张图片；重抽原地替换图片，备选请新增卡片。"
                />
              ) : (
                <>
                  <div className="sp-card-head">
                    <div>
                      <h2>
                        <Icon name="image" size={15} /> {activeCardSeg?.code ?? '未关联段'} · {activeCard.title || activeCardSeg?.title || '未命名卡片'}
                      </h2>
                      <div className="sp-card-sub">
                        {activeCardSeg ? `${activeCardSeg.title || '未命名'} · ${activeCardSeg.effective?.keyframe_recipe ?? 'R-KF-COMPOSE-QWEN'} · ` : '未关联段 · '}
                        {activeCard.image
                          ? `图片 v${activeCard.image.version ?? '?'}${isCardImageCurrent(activeCard, activeCard.image) ? ' · 当前首帧' : ''}`
                          : '尚未生成图片'}
                        {' · 一卡一图'}
                      </div>
                    </div>
                    <div className="kf-detail__actions">
                      <Button
                        size="sm"
                        variant="secondary"
                        icon="layers"
                        onClick={() => activeCardSeg && void openKfRefEditor(activeCardSeg, activeCard.id)}
                        disabled={busy !== null || !activeCardSeg}
                        title={activeCardSeg ? '按段设置关键帧参考图并决定顺序：图1=base；可恢复自动选图；保存后可立即重抽本卡片图片' : '卡片未关联段，无法设置参考图'}
                      >
                        参考图
                      </Button>
                      <Button
                        size="sm"
                        variant="secondary"
                        icon="fileText"
                        onClick={() => void openKfPromptEditor(activeCard)}
                        title="编辑本卡片资料提示词（可插入参考图占位符）；保存/重抽按原样提交；视频提示词版本不变"
                      >
                        编辑提示词
                      </Button>
                      <Button
                        size="sm"
                        variant="secondary"
                        icon="fileText"
                        onClick={() => openCardEditModal(activeCard)}
                        disabled={busy !== null}
                        title="编辑卡片资料：标题、所属段、备注、提示词"
                      >
                        编辑资料
                      </Button>
                      <Button
                        size="sm"
                        variant="primary"
                        icon={activeCard.image ? 'refresh' : 'wand'}
                        onClick={() => void doGenerateCards([activeCard], Boolean(activeCard.image))}
                        loading={busy === 'keyframes' || Boolean(activeCardJob)}
                        disabled={busy !== null || Boolean(activeCardJob) || !activeCardSeg}
                        title={
                          !activeCardSeg
                            ? '卡片未关联段：请先编辑资料选择所属段'
                            : activeCardJob
                              ? `正在生成… ${jobProgressLabel(activeCardJob)}`
                              : activeCard.image
                                ? `重抽本卡片图片（${kfMode === 'i2i' ? '图生图' : kfMode === 't2i' ? '文生图' : '自动'}${kfWorkflow ? ` · ${kfWorkflow.name}` : ''}）；原地替换当前图片，旧图归档`
                                : `按当前生成设置为该卡片生成图片（${kfMode === 'i2i' ? '图生图' : kfMode === 't2i' ? '文生图' : '自动'}${kfWorkflow ? ` · ${kfWorkflow.name}` : ''}）`
                        }
                      >
                        {activeCard.image ? '重抽图片' : '生成图片'}
                      </Button>
                      <Button size="sm" variant="ghost" icon="video" onClick={() => activeCardSeg && navigate(`/p/${pid}/video?seg=${activeCardSeg.idx}`)} disabled={!activeCardSeg}>
                        去视频页
                      </Button>
                    </div>
                  </div>

                  {activeCardJob ? (
                    <div className="kf-progress">
                      <Spinner size={16} label="关键帧生成中" />
                      <span>{activeCard.image ? '重抽中' : '生成中'}… {jobProgressLabel(activeCardJob)}</span>
                      <ProgressBar value={activeCardJob.status === 'running' ? 60 : 20} height={4} tone="info" />
                      <span className="muted mono">{activeCardJob.id.slice(-8)}</span>
                      <Button
                        size="sm"
                        variant="ghost"
                        icon="x"
                        onClick={() => void doCancelJob(activeCardJob)}
                        loading={cancelBusy === activeCardJob.id}
                        disabled={Boolean(cancelBusy) || Boolean(activeCardJob.cancel_requested_at)}
                        title="停止该卡片的关键帧生成；运行中的任务会中断 ComfyUI 并等待确认"
                      >
                        {activeCardJob.cancel_requested_at ? '取消中…' : '停止生成'}
                      </Button>
                    </div>
                  ) : null}

                  {activeCardFailedJob && !activeCardJob ? (
                    <div style={{ padding: '8px 12px 0' }}>
                      <InlineNote tone="warn">
                        {activeCardFailedJob.status === 'cancelled' ? '最近一次生成已取消' : activeCardFailedJob.status === 'interrupted' ? '最近一次生成已中断' : '最近一次生成失败'}：{activeCardFailedJob.error_code ?? 'E_JOB'}：{activeCardFailedJob.error_message ?? '未知错误'}（{activeCardFailedJob.id.slice(-8)}）
                        <button type="button" className="link-btn" onClick={() => void doRetryKfJobs([activeCardFailedJob])}>
                          重试该任务 →
                        </button>
                      </InlineNote>
                    </div>
                  ) : null}

                  {activeCard.image ? (
                    <div className="kf-grid">
                      <article className={cls('kf-card', isCardImageCurrent(activeCard, activeCard.image) && 'is-selected')}>
                        <button
                          type="button"
                          className="kf-card__imgbtn"
                          onClick={() => activeCard.image && setPreviewKf({ card: activeCard, image: activeCard.image })}
                          title="查看大图"
                        >
                          {mediaPath(activeCard.image.image_path, pid) ? (
                            <img src={mediaPath(activeCard.image.image_path, pid)} alt={`${activeCard.title || activeCardSeg?.code || ''} 卡片图片`} loading="lazy" />
                          ) : (
                            <span className="kf-card__ph">
                              <Icon name="image" size={26} />
                              <span>图片文件缺失</span>
                            </span>
                          )}
                        </button>
                        <div className="kf-card__body">
                          <div className="kf-card__top">
                            {isCardImageCurrent(activeCard, activeCard.image) ? (
                              <Badge tone="success" size="sm">当前首帧</Badge>
                            ) : (
                              <Badge tone="neutral" size="sm">卡片图片</Badge>
                            )}
                            <Badge tone="neutral" size="sm">v{activeCard.image.version ?? '?'}</Badge>
                            {activeCard.image.status === 'legacy_missing' ? <Badge tone="warn" size="sm">legacy_missing</Badge> : null}
                            <span className="muted mono">{activeCard.image.id.slice(-8)}</span>
                          </div>
                          <div className="kf-card__meta">
                            <span>{activeCard.image.engine ?? String(activeCard.image.params?.engine ?? '—')}</span>
                            {activeCard.image.seed != null ? (
                              <>
                                <span>·</span>
                                <span>seed {activeCard.image.seed}</span>
                              </>
                            ) : null}
                            {activeCard.image.params?.mode ? (
                              <>
                                <span>·</span>
                                <span>{String(activeCard.image.params.mode) === 'i2i' ? '图生图' : String(activeCard.image.params.mode) === 't2i' ? '文生图' : String(activeCard.image.params.mode)}</span>
                              </>
                            ) : null}
                            {activeCard.image.params?.workflow_name ? (
                              <>
                                <span>·</span>
                                <span>工作流 {String(activeCard.image.params.workflow_name)}</span>
                              </>
                            ) : null}
                            {activeCard.image.created_at ? (
                              <>
                                <span>·</span>
                                <span>{fmtRelative(activeCard.image.created_at)}</span>
                              </>
                            ) : null}
                          </div>
                          <div>
                            <Checkbox
                              checked={imageSel.selected.has(activeCard.image.id)}
                              onChange={(v) => imageSel.toggle(activeCard.image!.id, v)}
                              label="选择这张图片（图片批量操作）"
                            />
                          </div>
                          {activeCard.image.prompt_text ? (
                            <div className="asset-preview__prompt" style={{ margin: 0 }}>
                              <div className="asset-preview__label">生成提示词（实际提交，当前图片）</div>
                              <pre style={{ maxHeight: 160, overflowY: 'auto' }}>{String(activeCard.image.prompt_text)}</pre>
                            </div>
                          ) : (
                            <div className="muted kf-card__note">该图片未记录生成提示词（可能是手动复制/旧数据）。</div>
                          )}
                          {activeCard.image.params?.note ? <div className="kf-card__note">图片备注：{String(activeCard.image.params.note)}</div> : null}
                          <div className="kf-card__actions">
                            <Button
                              size="sm"
                              variant={isCardImageCurrent(activeCard, activeCard.image) ? 'secondary' : 'primary'}
                              icon={isCardImageCurrent(activeCard, activeCard.image) ? 'check' : 'pin'}
                              onClick={() => activeCard.image && void doSelectImage(activeCard, activeCard.image, activeCardSeg)}
                              loading={busy === `kf-${activeCard.image.id}`}
                              disabled={isCardImageCurrent(activeCard, activeCard.image) || busy !== null || !activeCardSeg}
                              title={!activeCardSeg ? '卡片未关联段，无法设为段首帧' : '把这张图片设为该段当前首帧；其他卡片图片保留'}
                            >
                              {isCardImageCurrent(activeCard, activeCard.image) ? '已是段首帧' : '设为段首帧'}
                            </Button>
                            <Button size="sm" variant="secondary" icon="eye" onClick={() => activeCard.image && setPreviewKf({ card: activeCard, image: activeCard.image })}>
                              预览
                            </Button>
                            <Button
                              size="sm"
                              variant="secondary"
                              icon="image"
                              onClick={() => openCardImageModal(activeCard)}
                              disabled={busy !== null || !activeCardSeg}
                              title="手动替换图片：复制其他卡片/关键帧图片，或从资产版本图复制；原地替换当前图片"
                            >
                              替换图片
                            </Button>
                            <Button
                              size="sm"
                              variant="danger"
                              icon="trash"
                              onClick={() => activeCard.image && void doDeleteImage(activeCard, activeCard.image)}
                              loading={busy === `delete-kf-${activeCard.image.id}`}
                              disabled={busy !== null}
                              title="只删除图片文件与引用；卡片资料保留（可再生成或手动加图）"
                            >
                              删除图片
                            </Button>
                          </div>
                        </div>
                      </article>
                    </div>
                  ) : activeCardJob ? (
                    <div className="gen-placeholder" role="status" aria-live="polite" style={{ borderRadius: 'var(--r-md)', margin: '10px 12px' }}>
                      <Spinner size={30} label="关键帧生成中" />
                      <div className="gen-placeholder__title">关键帧图片生成中…</div>
                      <div className="gen-placeholder__sub">
                        {jobProgressLabel(activeCardJob)} · 任务 {activeCardJob.id.slice(-8)}
                      </div>
                    </div>
                  ) : (
                    <div style={{ padding: '10px 12px 0' }}>
                      <EmptyState
                        compact
                        icon="image"
                        title="该卡片还没有图片"
                        description={
                          activeCardSeg
                            ? '点「生成图片」按当前生成设置出图（一卡一图）；也可「手动添加图片」复制其他图片或资产版本图。'
                            : '卡片尚未关联段：请先在下方「卡片资料」选择所属段，再生成或手动添加图片。'
                        }
                        action={
                          <Button
                            size="sm"
                            variant="primary"
                            icon="wand"
                            onClick={() => void doGenerateCards([activeCard], false)}
                            disabled={busy !== null || !activeCardSeg}
                            loading={busy === 'keyframes'}
                          >
                            生成图片
                          </Button>
                        }
                        secondary={
                          <Button
                            size="sm"
                            variant="secondary"
                            icon="image"
                            onClick={() => openCardImageModal(activeCard)}
                            disabled={busy !== null || !activeCardSeg}
                          >
                            手动添加图片
                          </Button>
                        }
                      />
                    </div>
                  )}

                  <div className="asset-form" style={{ padding: '10px 12px 0' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                      <span className="sp-card-sub" style={{ margin: 0, fontWeight: 700, color: 'var(--text)' }}>
                        <Icon name="fileText" size={13} /> 卡片资料（可编辑）
                      </span>
                      {activeCard.updated_at ? <span className="muted">更新于 {fmtRelative(activeCard.updated_at)}</span> : null}
                      <span className="muted mono">{activeCard.id.slice(-8)}</span>
                    </div>
                    {cardSaveError ? (
                      <ErrorCard
                        compact
                        title="保存失败"
                        error={{ code: cardSaveError.code, message: cardSaveError.message, fix: cardSaveError.fix }}
                      />
                    ) : null}
                    <div className="asset-form__grid">
                      <Field label="标题 title" hint="列表与预览显示名">
                        <TextInput
                          value={cardDraft.title}
                          onChange={(e) => setCardDraft((d) => ({ ...d, title: e.target.value }))}
                          placeholder="如：林夏定妆 · A 方案"
                          maxLength={80}
                          disabled={cardSaving !== null}
                        />
                      </Field>
                      <Field
                        label="所属段 segment"
                        required={Boolean(activeCard.segment_id)}
                        hint={activeCard.segment_id ? '改段会把卡片及图片移到新段（有图时默认设为新段首帧）；旧段首帧自动回退' : '生成图片前必须选择所属段'}
                      >
                        <Select
                          options={segments.map((s) => ({ value: s.id, label: `${s.code} · ${s.title || '未命名'}` }))}
                          value={cardDraft.segment_id}
                          onChange={(v) => setCardDraft((d) => ({ ...d, segment_id: v }))}
                          placeholder="选择所属段"
                          disabled={cardSaving !== null}
                        />
                      </Field>
                      <Field label="备注 note" hint="材料备注；不参与生成">
                        <TextInput
                          value={cardDraft.note}
                          onChange={(e) => setCardDraft((d) => ({ ...d, note: e.target.value }))}
                          placeholder="如：A 方案 / 手选 / 备用"
                          maxLength={120}
                          disabled={cardSaving !== null}
                        />
                      </Field>
                    </div>
                    <Field
                      label="资料提示词 prompt_text"
                      hint="卡片资料提示词：非空时生成/重抽优先于统一提示词并原样提交；留空则沿用段关键帧提示词或自动推导（不会改动已生成图片上记录的提示词）。改这里不会重抽图片（点「保存并重抽」才会）"
                    >
                      <Textarea
                        value={cardDraft.prompt_text}
                        onChange={(e) => setCardDraft((d) => ({ ...d, prompt_text: e.target.value }))}
                        rows={6}
                        placeholder="留空 = 沿用段关键帧提示词 / 自动生成（当前生成图提示词见上方图片信息）；也可在此写最终提示词，或用「编辑提示词」插入参考图占位符"
                        spellCheck={false}
                        disabled={cardSaving !== null}
                      />
                    </Field>
                    {!String(activeCard.prompt_text ?? '').trim() ? (
                      <InlineNote tone="info">
                        本卡片未保存资料提示词：生成/重抽会沿用段关键帧提示词（{activeCardSeg?.keyframe_prompt?.trim() ? `当前段提示词：${activeCardSeg.keyframe_prompt.trim().slice(0, 60)}${activeCardSeg.keyframe_prompt.trim().length > 60 ? '…' : ''}` : '本段未设置'}）或自动推导；填写并保存后即成为卡片显式资料提示词，后续生成按它原样提交。
                      </InlineNote>
                    ) : null}
                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                      <Button
                        size="sm"
                        variant="secondary"
                        icon="save"
                        onClick={() => void doSaveCardMaterial(false)}
                        loading={cardSaving === 'save'}
                        disabled={busy !== null || cardSaving !== null || demo}
                      >
                        保存资料
                      </Button>
                      <Button
                        size="sm"
                        variant="primary"
                        icon="refresh"
                        onClick={() => void doSaveCardMaterial(true)}
                        loading={cardSaving === 'save-regen'}
                        disabled={busy !== null || cardSaving !== null || demo || !cardDraft.segment_id || Boolean(activeCardJob)}
                        title={
                          activeCardJob
                            ? `该卡片关键帧正在生成（${jobProgressLabel(activeCardJob)}）；请等待任务结束再重抽`
                            : !cardDraft.segment_id
                              ? '请先选择所属段'
                              : '保存资料后立即按新资料重抽本卡片图片（原地替换，旧图归档）'
                        }
                      >
                        保存并重抽
                      </Button>
                      <span className="muted" style={{ fontSize: 10.5 }}>
                        保存资料不会自动重抽图片；「保存并重抽」会先 PATCH 卡片再生成。
                      </span>
                      <Button
                        size="sm"
                        variant="danger"
                        icon="trash"
                        onClick={() => void doDeleteCard(activeCard)}
                        loading={busy === `delete-card-${activeCard.id}`}
                        disabled={busy !== null || demo}
                        title="删除该卡片及其图片（不可恢复；当前首帧会回退，相关视频/成片标为待重跑）"
                        style={{ marginLeft: 'auto' }}
                      >
                        删除卡片
                      </Button>
                    </div>
                    {!activeCardSeg ? (
                      <InlineNote tone="warn">
                        该卡片尚未关联段：生成图片、设为段首帧、参考图均不可用；请先选择所属段并保存。
                      </InlineNote>
                    ) : null}
                  </div>
                  <InlineNote tone="info">
                    卡片 = 资料（提示词 / 参考图 / 所属段 / 备注），每张卡片只对应一张图片：列表数量 = 卡片数量，不会因为重跑增长。生成/重抽会原地替换该卡片图片（旧图归档到 <code>02_keyframes/_superseded</code>）；想保留备选请「新增卡片」。参考图在右上「参考图」按段设置，第一张作为图1/base；未自选时按标题/notes 自动匹配。图片批量操作（删除 / 设为当前 / 重跑替换）用缩略图左上角的小复选框；卡片批量操作用行首复选框。视频生成需提示词版本（未编译可先到剧本页编译，或「继续生产」自动编译）。
                  </InlineNote>
                </>
              )}
            </div>
          </div>

          {/* 两套批量操作栏：卡片（资料）一套、图片一套；固定在底部，可同时显示并各自全选/清空 */}
          {selectedCardList.length || selectedImageCards.length ? (
            <div
              style={{
                position: 'sticky',
                bottom: 'calc(var(--taskbar-h) + 8px)',
                zIndex: 'var(--z-sticky)',
                display: 'flex',
                flexDirection: 'column',
                gap: 6,
              }}
            >
              {selectedCardList.length ? (
                <BatchBar
                  sticky={false}
                  count={selectedCardList.length}
                  total={visibleCardIds.length}
                  label="张关键帧卡片"
                  names={`${selectedCardList.slice(0, 4).map((c) => c.title || c.segment?.code || c.id.slice(-6)).join('、')}${selectedCardList.length > 4 ? ` 等 ${selectedCardList.length} 张` : ''}`}
                  allSelected={cardSel.allSelected}
                  someSelected={cardSel.someSelected}
                  onSelectAll={cardSel.selectAll}
                  onClear={cardSel.clear}
                  ariaLabel="关键帧卡片批量操作"
                  actions={cardBatchActions}
                  hint="卡片 = 资料（提示词 / 参考图 / 所属段 / 备注），一卡一图：重抽原地替换图片，列表数量不变；备选请新增卡片。已选卡片的进行中/失败任务可一键取消/重试。"
                />
              ) : null}
              {selectedImageCards.length ? (
                <BatchBar
                  sticky={false}
                  count={selectedImageCards.length}
                  total={visibleImageIds.length}
                  label="张图片"
                  names={`${selectedImageCards.slice(0, 4).map((c) => `${c.segment?.code ?? ''} ${c.title || '关键帧'}`.trim()).join('、')}${selectedImageCards.length > 4 ? ` 等 ${selectedImageCards.length} 张` : ''}`}
                  allSelected={imageSel.allSelected}
                  someSelected={imageSel.someSelected}
                  onSelectAll={imageSel.selectAll}
                  onClear={imageSel.clear}
                  ariaLabel="关键帧图片批量操作"
                  actions={imageBatchActions}
                  hint="图片批量操作只作用于卡片下的唯一图片：删除图片后卡片资料保留；重跑/替换会原地替换图片（旧图归档）。缩略图左上角小复选框选图片，行首复选框选卡片。"
                />
              ) : null}
            </div>
          ) : null}
        </>
      )}

      {/* 资产批量操作条（sticky；与关键帧卡片/图片两套批量条独立） */}
      {tab === 'assets' ? (
        <BatchBar
          count={selectedAssetList.length}
          total={assets.length}
          label="个资产"
          names={`${selectedAssetList.slice(0, 4).map((a) => a.name).join('、')}${selectedAssetList.length > 4 ? ` 等 ${selectedAssetList.length} 个` : ''}`}
          allSelected={assetSel.allSelected}
          someSelected={assetSel.someSelected}
          onSelectAll={assetSel.selectAll}
          onClear={assetSel.clear}
          ariaLabel="资产批量操作"
          actions={assetBatchActions}
          hint="勾选资产卡片后批量操作；>3 个生成会二次确认。取消只停止排队/运行任务，已生成文件保留；删除资产会删除全部版本与文件，不可恢复。"
        />
      ) : null}

      {/* 新增 / 编辑资产提示词弹窗 */}
      <Modal
        open={createOpen}
        onClose={closeAssetModal}
        dismissible={!createBusy}
        size="md"
        title={editAssetId ? '编辑资产提示词' : '新增资产'}
        subtitle={editAssetId
          ? '修改名称/角色/视觉提示词；可保存后立即按新提示词重抽（旧版保留）'
          : '角色 / 场景 / 道具 / RefMod；名称 + 视觉描述用于生成提示词与默认出图'}
        icon={editAssetId ? 'fileText' : 'plus'}
        footer={
          <div className="modal-actions">
            <Button variant="ghost" onClick={closeAssetModal} disabled={createBusy}>
              取消
            </Button>
            {editAssetId ? (
              <>
                <Button
                  variant="secondary"
                  icon="save"
                  onClick={() => void doSaveAsset(false)}
                  loading={assetSaveIntent === 'save'}
                  disabled={!form.name.trim() || createBusy}
                >
                  仅保存
                </Button>
                <Button
                  variant="primary"
                  icon="refresh"
                  onClick={() => void doSaveAsset(true)}
                  loading={assetSaveIntent === 'regenerate'}
                  disabled={!form.name.trim() || createBusy || Boolean(editingAssetActiveJob)}
                  title={editingAssetActiveJob ? `该资产正在生成（${jobProgressLabel(editingAssetActiveJob)}）；请等待任务结束再重抽` : '保存新提示词并立即按它重抽；生成新版本，旧版保留'}
                >
                  保存并重抽
                </Button>
              </>
            ) : (
              <Button variant="primary" icon="check" onClick={() => void doSaveAsset(false)} loading={createBusy} disabled={!form.name.trim()}>
                新增资产
              </Button>
            )}
          </div>
        }
      >
        <div className="asset-form">
          {createError ? <ErrorCard compact title={editAssetId ? '保存失败' : '新增失败'} error={{ code: createError.code, message: createError.message, fix: createError.fix }} /> : null}
          {editingAssetActiveJob ? (
            <InlineNote tone="info">
              该资产正在生成（{jobProgressLabel(editingAssetActiveJob)}）；可先保存提示词，等任务结束后再重抽。
            </InlineNote>
          ) : null}
          <div className="asset-form__grid">
            <Field label="类型 kind" required hint={editAssetId ? '编辑时不可改类型' : undefined}>
              <Select
                options={Object.entries(KIND_LABEL).map(([value, label]) => ({ value, label: `${label}（${value}）` }))}
                value={form.kind}
                onChange={(v) => setForm((f) => ({ ...f, kind: v, role: defaultRole(v) }))}
                disabled={Boolean(editAssetId)}
              />
            </Field>
            <Field label="名称 name" required hint="同项目内 kind+name 唯一">
              <TextInput value={form.name} onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))} placeholder="如：林夏 / 档案室 / 旧怀表" data-autofocus="true" maxLength={40} />
            </Field>
            <Field label="角色 role" hint="决定默认出图尺寸与参考用途">
              <Select options={ROLE_OPTIONS} value={form.role} onChange={(v) => setForm((f) => ({ ...f, role: v }))} />
            </Field>
          </div>
          <Field
            label={editAssetId ? '视觉描述 visual（资产提示词）' : '视觉描述 visual（可选）'}
            hint={editAssetId ? '生成资产图时使用的提示词；保存后点「保存并重抽」即可按新提示词生成新版本' : '外貌/服装/场景/道具材质等；生成资产图时作为提示词基础'}
          >
            <Textarea value={form.visual} onChange={(e) => setForm((f) => ({ ...f, visual: e.target.value }))} rows={4} placeholder="如：20 岁女性，黑色长发，米色针织开衫，清冷气质…" />
          </Field>
          {editAssetId ? (
            <InlineNote tone="info">
              旧版本会保留；「保存并重抽」会强制使用这里的 visual（即使上方「统一提示词」非空），生成的新图作为候选版本——已有选中版本不会被覆盖，需在卡片版本/预览里切换选定。仅保存不改图，普通「重抽」仍遵循统一提示词 &gt; 资产提示词的优先级。
            </InlineNote>
          ) : (
            <InlineNote tone="info">新增后不会自动出图；在资产卡片点「生成」或「生成缺失/继续生产」入队。</InlineNote>
          )}
        </div>
      </Modal>

      {/* 关键帧参考图弹窗 */}
      <Modal
        open={kfRefOpen}
        onClose={closeKfRefEditor}
        dismissible={kfRefBusy === null && !kfRefLoading}
        size="lg"
        title={kfRefSeg ? `关键帧参考图 · ${kfRefSeg.code}` : '关键帧参考图'}
        subtitle={kfRefSeg ? `${kfRefSeg.title || '未命名'} · 参考图按段生效（该段所有卡片共用）；勾选顺序即入参顺序；第一张决定 base` : ''}
        icon="layers"
        footer={
          <div className="modal-actions modal-actions--split">
            <div className="modal-actions__hint">
              <Icon name="info" size={12} /> 按顺序填入 image_1…；「恢复自动」后保存 = 清除本段覆盖
            </div>
            <div className="modal-actions__btns">
              <Button variant="ghost" onClick={closeKfRefEditor} disabled={kfRefBusy !== null || kfRefLoading}>
                取消
              </Button>
              <Button variant="ghost" icon="refresh" onClick={resetKfRefAuto} disabled={kfRefLoading || kfRefBusy !== null || !kfRefData}>
                恢复自动
              </Button>
              <Button
                variant="secondary"
                icon="save"
                onClick={() => void doSaveKfRefs(false)}
                loading={kfRefBusy === 'save'}
                disabled={kfRefLoading || kfRefBusy !== null || !kfRefData || (!kfRefOrder.length && !kfRefResetAuto)}
              >
                仅保存
              </Button>
              <Button
                variant="primary"
                icon="refresh"
                onClick={() => void doSaveKfRefs(true)}
                loading={kfRefBusy === 'regenerate'}
                disabled={kfRefLoading || kfRefBusy !== null || !kfRefData || (!kfRefOrder.length && !kfRefResetAuto) || Boolean(kfRefActiveJob)}
                title={kfRefActiveJob ? `关键帧正在生成（${jobProgressLabel(kfRefActiveJob)}）；请等待任务结束再重抽` : `保存参考图并立即重抽${kfRefTargetCard ? `「${kfRefTargetCard.title || '当前卡片'}」` : '该段默认卡片'}的图片（原地替换，旧图归档）`}
              >
                保存并重抽
              </Button>
            </div>
          </div>
        }
      >
        <div className="kf-ref-editor">
          {kfRefError ? <ErrorCard compact title="操作失败" error={{ code: kfRefError.code, message: kfRefError.message, fix: kfRefError.fix }} /> : null}
          {kfRefLoading ? (
            <div className="kf-ref-loading" role="status" aria-live="polite">
              <Spinner size={22} label="加载参考图选项" />
              <span>加载参考图…</span>
            </div>
          ) : !kfRefData ? (
            kfRefSeg ? (
              <ErrorCard compact title="加载参考图失败" error={{ message: '未取得本段参考图选项' }} onRetry={() => void openKfRefEditor(kfRefSeg, kfRefCardId)} />
            ) : null
          ) : (
            <>
              <InlineNote tone="info">
                勾选本段关键帧要用的资产图；勾选顺序即入参顺序（图1→image_1/base，图2→image_2…）。第一张决定 base：场景板→scene_board，角色定妆→character_sheet（道具/其他默认 scene_board）。最多 {kfRefMaxSelectable} 张；未勾选的资产不会传入。
              </InlineNote>
              {kfRefData.workflow_image_slots ? (
                <InlineNote tone={kfRefOrder.length > kfRefData.workflow_image_slots && kfRefModeUsesRefs ? 'warn' : 'info'}>
                  当前工作流绑定 {kfRefData.workflow_image_slots} 个参考图槽位{kfWfRequired ? `（必填 ${kfWfRequired} 张）` : ''}；
                  {kfRefData.workflow_image_slots === 1
                    ? '只有图1 会填入 image_1，其余参考图不会传入。'
                    : `图1…图${Math.min(kfRefOrder.length || kfRefData.workflow_image_slots, kfRefData.workflow_image_slots)} 按顺序填入 image_1…image_${kfRefData.workflow_image_slots}，超出槽位的参考图不会传入。`}
                </InlineNote>
              ) : null}
              {kfRefData.warnings?.length ? (
                <InlineNote tone="warn">
                  {kfRefData.warnings.map((w, i) => <div key={i}>{w}</div>)}
                </InlineNote>
              ) : null}
              {!kfRefModeUsesRefs ? (
                <InlineNote tone="warn">
                  当前生成设置是文生图（不传入参考图）。保存后需切到「自动 / 图生图」才能生效；此处点「保存并重抽」仍会按文生图重抽。
                </InlineNote>
              ) : null}
              {kfRefActiveJob ? (
                <InlineNote tone="info">
                  目标卡片关键帧正在生成（{jobProgressLabel(kfRefActiveJob)}）；可先「仅保存」，等任务结束再重抽。
                </InlineNote>
              ) : null}
              <div className="kf-ref-auto">
                <span className="kf-ref-auto__label"><Icon name="sparkles" size={12} /> 自动默认</span>
                <span>{kfRefAutoNames.length ? kfRefAutoNames.join('、') : '无匹配资产（自动将为文生图）'}</span>
                {kfRefResetAuto ? <Badge tone="warn" size="sm">保存后清除覆盖</Badge> : null}
              </div>
              <div className="kf-ref-order">
                <span className="kf-ref-order__label">当前顺序</span>
                {kfRefSelectedItems.length ? (
                  kfRefSelectedItems.map((it, i) => (
                    <span key={it.id} className={cls('kf-ref-chip', i === 0 && 'is-base')} title={it.name}>
                      <span className="kf-ref-chip__num">{i + 1}</span>
                      {it.name}
                      {i === 0 ? ' · base' : ''}
                    </span>
                  ))
                ) : (
                  <span className="muted">
                    {kfRefResetAuto ? '自动选图为空（将按文生图/无参考图生成）；保存将清除本段覆盖' : '未选择（至少选一张才能保存）'}
                  </span>
                )}
                {kfRefOrder.length > 0 ? <span className="muted kf-ref-order__hint">第一张为 image_1/base</span> : null}
              </div>
              <div className="kf-ref-grid">
                {kfRefData.items.map((item) => {
                  const checked = kfRefOrder.includes(item.id)
                  const order = kfRefOrder.indexOf(item.id) + 1
                  const img = mediaPath(item.path, pid)
                  return (
                    <div key={item.id} className={cls('kf-ref-item', checked && 'is-checked', !item.available && 'is-disabled')}>
                      <div className="kf-ref-item__head">
                        <Checkbox
                          checked={checked}
                          disabled={!item.available || kfRefBusy !== null}
                          onChange={(c) => toggleKfRef(item.id, c)}
                          ariaLabel={`选择参考图 ${item.name}`}
                        />
                        <span className="kf-ref-item__kind">{KIND_LABEL[item.kind] ?? item.kind}</span>
                        {checked ? <Badge tone={order === 1 ? 'accent' : 'neutral'} size="sm">{order === 1 ? '图1 · base' : `图${order}`}</Badge> : null}
                        {!item.available ? <Badge tone="warn" size="sm">未选定版本</Badge> : null}
                      </div>
                      <button
                        type="button"
                        className="kf-ref-item__main"
                        onClick={() => item.available && toggleKfRef(item.id, !checked)}
                        disabled={!item.available || kfRefBusy !== null}
                        aria-pressed={checked}
                      >
                        <span className="kf-ref-item__thumb">{img ? <img src={img} alt="" loading="lazy" /> : <Icon name="image" size={22} />}</span>
                        <span className="kf-ref-item__body">
                          <span className="kf-ref-item__name">{item.name}</span>
                          <span className="kf-ref-item__meta">
                            {item.role || defaultRole(item.kind)}{item.selected_version != null ? ` · v${item.selected_version}` : ''}
                          </span>
                          {checked ? <span className="kf-ref-item__pos">{order === 1 ? '图1 / base（image_1）' : `图${order}（image_${order}）`}</span> : null}
                        </span>
                      </button>
                      {checked && order > 1 ? (
                        <div className="kf-ref-item__actions">
                          <button type="button" className="link-btn" onClick={() => moveKfRefUp(item.id)} disabled={kfRefBusy !== null}>上移</button>
                          <button type="button" className="link-btn" onClick={() => setKfRefBase(item.id)} disabled={kfRefBusy !== null}>设为图1</button>
                        </div>
                      ) : null}
                    </div>
                  )
                })}
              </div>
              <InlineNote tone="info">
                「仅保存」不重抽；「保存并重抽」保存后立即重抽{kfRefTargetCard ? `「${kfRefTargetCard.title || '当前卡片'}」` : '该段默认卡片'}的图片（原地替换，旧图归档）。仅改参考图不会改视频提示词版本。
              </InlineNote>
            </>
          )}
        </div>
      </Modal>

      {/* 关键帧提示词弹窗（编辑卡片资料提示词） */}
      <Modal
        open={kfPromptOpen}
        onClose={closeKfPromptEditor}
        dismissible={kfPromptBusy === null}
        size="xl"
        title={kfPromptCard ? `编辑卡片提示词 · ${kfPromptSeg?.code ?? '未关联段'} · ${kfPromptCard.title || '未命名'}` : '编辑卡片提示词'}
        subtitle={
          kfPromptCard
            ? `${kfPromptSeg?.title || '未命名'} · 编辑框即卡片资料提示词（非多候选）：保存/重抽按原样提交；留空保存 = 恢复沿用段关键帧提示词/自动推导；视频提示词版本不变`
            : ''
        }
        icon="fileText"
        footer={
          <div className="modal-actions">
            <Button variant="ghost" onClick={closeKfPromptEditor} disabled={kfPromptBusy !== null}>
              取消
            </Button>
            <Button
              variant="secondary"
              icon="save"
              onClick={() => kfPromptCard && void doSaveKfPrompt(kfPromptCard, false)}
              loading={kfPromptBusy === 'save'}
              disabled={kfPromptBusy !== null || kfPromptLoading || !kfPromptCard}
            >
              仅保存
            </Button>
            <Button
              variant="primary"
              icon="refresh"
              onClick={() => kfPromptCard && void doSaveKfPrompt(kfPromptCard, true)}
              loading={kfPromptBusy === 'regenerate'}
              disabled={kfPromptBusy !== null || kfPromptLoading || !kfPromptCard || !kfPromptCard.segment_id || Boolean(kfPromptJob)}
              title={
                kfPromptJob
                  ? `该卡片关键帧正在生成（${jobProgressLabel(kfPromptJob)}）；请等待任务结束再重抽`
                  : !kfPromptCard?.segment_id
                    ? '卡片尚未关联段：请先在「编辑资料」选择所属段'
                    : '保存为卡片资料提示词并立即重抽该卡片图片（原地替换，旧图归档）'
              }
            >
              保存并重抽
            </Button>
          </div>
        }
      >
        {kfPromptLoading ? (
          <div className="kf-ref-loading" role="status" aria-live="polite">
            <Spinner size={22} label="加载参考图占位" />
            <span>加载参考图占位与当前生效提示词…</span>
          </div>
        ) : (
          <div className="asset-form">
            {kfPromptError ? (
              <ErrorCard
                compact
                title={kfPromptCtx ? '保存失败' : '参考图/自动提示词加载失败（仍可手写提示词）'}
                error={{ code: kfPromptError.code, message: kfPromptError.message, fix: kfPromptError.fix }}
              />
            ) : null}
            {kfPromptJob ? (
              <InlineNote tone="info">
                该卡片关键帧正在生成（{jobProgressLabel(kfPromptJob)}）；可先保存提示词，等任务结束后再重抽。
              </InlineNote>
            ) : null}
            {kfPromptCard && !String(kfPromptCard.prompt_text ?? '').trim() ? (
              <InlineNote tone="info">
                本卡片尚未保存资料提示词：生成/重抽会沿用段关键帧提示词或自动推导。{kfPromptPrefilledFromImage ? '已按当前图片实际生成提示词预填，方便直接编辑。' : ''}{kfPromptCtx?.prompt_source === 'unified' ? '上方「统一提示词」当前非空，会优先于自动推导。' : ''}直接修改并「保存」即成为卡片显式资料提示词，后续生成按它原样提交；清空后保存 = 恢复沿用段提示词/自动推导。
              </InlineNote>
            ) : kfPromptUnified ? (
              <InlineNote tone="warn">
                本卡片已有资料提示词（优先于上方「统一提示词」原样提交）；修改并保存会覆盖卡片资料提示词。
              </InlineNote>
            ) : null}
            <div className="kf-prompt-refs">
              <div className="kf-prompt-refs__head">
                <span className="kf-prompt-refs__title"><Icon name="layers" size={13} /> 参考图占位</span>
                {kfPromptCtx ? <Badge tone="neutral" size="sm">{kfPromptStyleLabel}</Badge> : null}
                <span className="muted">按「参考图」顺序；点按钮插入到光标处</span>
              </div>
              {kfPromptCtx && kfPromptIsT2i ? (
                <span className="muted">当前为文生图（不传参考图）；切换到自动/图生图后占位符才生效。</span>
              ) : kfPromptPlaceholders.length ? (
                <div className="kf-prompt-refs__list">
                  {kfPromptPlaceholders.map((p) => (
                    <button
                      key={p.asset_id}
                      type="button"
                      className="kf-prompt-ref"
                      onClick={() => insertKfPromptToken(p.token)}
                      title={`插入 ${p.token}（图${p.order} ${p.name}）`}
                    >
                      <span className="kf-prompt-ref__order">{p.order === 1 ? '图1 · base' : `图${p.order}`}</span>
                      {mediaPath(p.path, pid) ? <img className="kf-prompt-ref__thumb" src={mediaPath(p.path, pid) ?? undefined} alt="" loading="lazy" /> : null}
                      <span className="kf-prompt-ref__name">{p.name}</span>
                      <code>{p.token}</code>
                      <Icon name="plus" size={12} />
                    </button>
                  ))}
                </div>
              ) : kfPromptCtx ? (
                <span className="muted">本段还没有可用参考图；关闭弹窗后点右上「参考图」选择，再回来插入占位符。</span>
              ) : (
                <span className="muted">未能加载参考图占位；可直接手写占位符（如 &lt;image1&gt; / &lt;Picture 1&gt;）。</span>
              )}
              {kfPromptCtx?.engine === 'workflow' && kfPromptPlaceholders.length ? (
                <span className="muted">工作流模式：按当前工作流推断的 {kfPromptTokenLabel} 占位；若工作流约定不同请手动改写。</span>
              ) : null}
              {kfPromptPlaceholders.length ? (
                <span className="muted">增删/排序参考图：保存或关闭本弹窗后，用右上「参考图」设置。</span>
              ) : null}
            </div>
            <Field
              label="卡片资料提示词（最终提示词）"
              hint="非空时原样提交给模型（不再自动追加单帧约束、分镜禁令或占位前缀），并优先于统一提示词；留空保存 = 清空卡片资料提示词，生成时沿用段关键帧提示词或自动推导（自动推导仍带单帧约束和占位符）"
            >
              <Textarea
                inputRef={kfPromptTextareaRef}
                value={kfPromptDraft}
                onChange={(e) => setKfPromptDraft(e.target.value)}
                rows={12}
                placeholder="留空 = 沿用段关键帧提示词 / 自动生成（当前生成图提示词见图片信息）；也可直接写最终提示词：画面、人物、动作、构图、光线、风格…；需要引用参考图时点击上方按钮插入占位符"
                data-autofocus="true"
                spellCheck={false}
              />
            </Field>
            {kfPromptDraftIssue && !kfPromptError ? (
              <InlineNote tone="warn">
                {kfPromptDraftIssue.message}。{kfPromptDraftIssue.fix}
              </InlineNote>
            ) : null}
            <InlineNote tone="info">
              {kfPromptCard && String(kfPromptCard.prompt_text ?? '').trim()
                ? '当前显示本卡片资料提示词（生成/重抽按原样提交，优先于统一提示词）。'
                : !kfPromptDraft.trim()
                  ? '当前文本为空：保存后卡片资料提示词为空，生成时沿用段关键帧提示词或自动推导。'
                  : kfPromptPrefilledFromImage
                    ? '本卡片未保存资料提示词；已按当前图片实际生成提示词预填（保存后即成为卡片资料提示词，后续生成按它原样提交）。'
                    : kfPromptCtx?.prompt_source === 'unified'
                      ? '本卡片未保存资料提示词；当前显示上方统一提示词（生成时优先统一提示词）。'
                      : kfPromptCtx?.prompt_source === 'stored'
                        ? '本卡片未保存资料提示词；当前显示本段已保存的关键帧提示词（生成时按段提示词）。'
                        : kfPromptCtx?.prompt_source === 'keyframe'
                          ? '本卡片未保存资料提示词；当前显示最近生成图实际使用的提示词。'
                          : kfPromptCtx
                            ? '本卡片未保存资料提示词；当前显示按本段标题/notes 推导的自动最终提示词（已含单帧约束与占位符）。'
                            : '参考图占位信息未加载；当前文本仍按卡片资料提示词处理。'}
              {' '}「保存并重抽」会把这里的文本保存为卡片资料提示词并立即重抽（原地替换图片）；仅改提示词不会改视频提示词版本。清空后保存 = 恢复沿用段关键帧提示词/自动推导（已生成图片上记录的提示词保留，不会被清空）。
            </InlineNote>
          </div>
        )}
      </Modal>

      {/* 资产版本预览 */}
      <Modal
        open={previewAsset !== null}
        onClose={() => setPreviewAsset(null)}
        size="lg"
        title={previewAsset ? `${previewAsset.asset.name} · v${previewAsset.version.version}` : ''}
        subtitle={previewAsset ? `${KIND_LABEL[previewAsset.asset.kind] ?? previewAsset.asset.kind} · ${
          previewAsset.version.params?.workflow_name
            ? `工作流 ${previewAsset.version.params.workflow_name}`
            : previewAsset.version.engine ?? '—'
        }${previewAsset.version.params?.mode === 'i2i'
          ? ' · 图生图'
          : previewAsset.version.params?.mode === 't2i' ? ' · 文生图' : ''} · seed ${previewAsset.version.seed ?? '—'}` : ''}
        icon="image"
        footer={
          previewAsset ? (
            <div className="modal-actions modal-actions--split">
              <div className="modal-actions__hint">
                <Icon name="info" size={12} /> 可选定或删除该版本；删除当前选中版本会自动切到最新剩余版本。
              </div>
              <div className="modal-actions__btns">
                <Button variant="ghost" onClick={() => setPreviewAsset(null)}>
                  关闭
                </Button>
                <Button
                  variant="danger"
                  icon="trash"
                  onClick={() => void doDeleteAssetVersion(previewAsset.asset, previewAsset.version)}
                  loading={busy === `delete-version-${previewAsset.version.id}`}
                  disabled={busy !== null}
                >
                  删除此版本
                </Button>
                <Button
                  variant="primary"
                  icon="check"
                  onClick={() => void doSelectAsset(previewAsset.asset, previewAsset.version)}
                  loading={busy === `select-${previewAsset.asset.id}`}
                  disabled={previewAsset.asset.selected_version_id === previewAsset.version.id}
                >
                  {previewAsset.asset.selected_version_id === previewAsset.version.id ? '当前已选' : '设为选中版本'}
                </Button>
              </div>
            </div>
          ) : undefined
        }
      >
        {previewAsset ? (
          <div className="asset-preview">
            <div className="asset-preview__stage">
              {mediaPath(previewAsset.version.image_path, pid) ? (
                <img src={mediaPath(previewAsset.version.image_path, pid)} alt={previewAsset.asset.name} title="双击图片可全屏查看" />
              ) : (
                <div className="fourview-placeholder fourview-placeholder--large">
                  <Icon name="image" size={30} />
                  <div className="fourview-placeholder__title">图片文件缺失</div>
                  <div className="fourview-placeholder__desc">版本记录存在但 image_path 不可用（legacy_missing 或文件被移走）；可重抽生成新版本。</div>
                </div>
              )}
            </div>
            <div className="asset-preview__info">
              <div className="asset-preview__versions">
                {(previewAsset.asset.versions ?? []).map((v) => (
                  <button
                    key={v.id}
                    type="button"
                    className={cls('asset-ver', v.id === previewAsset.version.id && 'is-active')}
                    onClick={() => setPreviewAsset({ asset: previewAsset.asset, version: v })}
                  >
                    {v.image_path ? <img src={mediaPath(v.image_path, pid)} alt={`v${v.version}`} /> : <Icon name="image" size={14} />}
                    <span>v{v.version}</span>
                  </button>
                ))}
              </div>
              {previewAsset.version.prompt_text ? (
                <div className="asset-preview__prompt">
                  <div className="asset-preview__label">提示词</div>
                  <pre>{previewAsset.version.prompt_text}</pre>
                </div>
              ) : null}
              <div className="asset-preview__meta">
                <span>版本 v{previewAsset.version.version}</span>
                <span>· {previewAsset.version.engine ?? '—'}</span>
                <span>· seed {previewAsset.version.seed ?? '—'}</span>
                <span>· {fmtRelative(previewAsset.version.created_at)}</span>
              </div>
            </div>
          </div>
        ) : null}
      </Modal>

      {/* 关键帧图片预览 */}
      <Modal
        open={previewKf !== null && previewKfCard !== null && previewKfImage !== null}
        onClose={() => setPreviewKf(null)}
        size="xl"
        className="kf-preview-modal"
        title={previewKfImage ? `关键帧图片 v${previewKfImage.version ?? '?'} · ${previewKfCard?.title || previewKfSeg?.code || previewKfImage.id.slice(-8)}` : ''}
        subtitle={
          previewKfImage
            ? `${previewKfSeg ? `${previewKfSeg.code} · ${previewKfSeg.title || '未命名'}` : previewKfCard?.segment ? `${previewKfCard.segment.code} · ${previewKfCard.segment.title || '未命名'}` : '未关联段'} · ${
                previewKfImage.params?.workflow_name
                  ? `工作流 ${previewKfImage.params.workflow_name}`
                  : previewKfImage.engine ?? '—'
              }${previewKfImage.params?.mode === 'i2i'
                ? ' · 图生图'
                : previewKfImage.params?.mode === 't2i' ? ' · 文生图' : ''} · seed ${previewKfImage.seed ?? '—'}`
            : ''
        }
        icon="image"
        footer={
          previewKfCard && previewKfImage ? (
            <div className="modal-actions modal-actions--split">
              <div className="modal-actions__hint">
                <Icon name="info" size={12} /> 一卡一图：重抽/替换会原地替换该卡片图片（旧图归档）；设为段首帧后后续视频使用此图。
              </div>
              <div className="modal-actions__btns">
                <Button variant="ghost" onClick={() => setPreviewKf(null)}>
                  关闭
                </Button>
                <Button
                  variant="danger"
                  icon="trash"
                  onClick={() => void doDeleteImage(previewKfCard, previewKfImage)}
                  loading={busy === `delete-kf-${previewKfImage.id}`}
                  disabled={busy !== null}
                  title="只删除图片；卡片资料保留"
                >
                  删除图片
                </Button>
                <Button
                  variant="secondary"
                  icon="refresh"
                  onClick={() => {
                    setPreviewKf(null)
                    void doGenerateCards([previewKfCard], true)
                  }}
                  disabled={busy !== null || !previewKfCard.segment_id || Boolean(activeJobForCard(previewKfCard))}
                  title="原地重抽该卡片图片（旧图归档）"
                >
                  重抽图片
                </Button>
                <Button
                  variant="primary"
                  icon="pin"
                  onClick={() => void doSelectImage(previewKfCard, previewKfImage, previewKfSeg)}
                  loading={busy === `kf-${previewKfImage.id}`}
                  disabled={previewKfCurrent || busy !== null || !previewKfSeg}
                  title={!previewKfSeg ? '卡片未关联段，无法设为段首帧' : '设为该段当前首帧'}
                >
                  {previewKfCurrent ? '已是段首帧' : '设为段首帧'}
                </Button>
              </div>
            </div>
          ) : undefined
        }
      >
        {previewKfCard && previewKfImage ? (
          <div className="asset-preview">
            <div className="asset-preview__stage" tabIndex={0} aria-label="关键帧大图（超出可视区域时可滚动查看）">
              {mediaPath(previewKfImage.image_path, pid) ? (
                <img src={mediaPath(previewKfImage.image_path, pid)} alt="关键帧" title="双击图片可全屏查看" />
              ) : (
                <div className="fourview-placeholder fourview-placeholder--large">
                  <Icon name="image" size={30} />
                  <div className="fourview-placeholder__title">图片文件缺失</div>
                  <div className="fourview-placeholder__desc">图片记录存在但文件不可用；可重抽生成新图（原地替换卡片图片）。</div>
                </div>
              )}
            </div>
            <div className="asset-preview__info">
              <div className="kf-preview-links">
                {previewKfCurrent ? <Badge tone="success" size="sm">当前首帧</Badge> : <Badge tone="neutral" size="sm">卡片图片</Badge>}
                <Badge tone="neutral" size="sm">卡片：{previewKfCard.title || '未命名'}</Badge>
                {previewKfImage.status === 'legacy_missing' ? <Badge tone="warn" size="sm">legacy_missing</Badge> : null}
              </div>
              {previewKfCard.prompt_text ? (
                <div className="asset-preview__prompt">
                  <div className="asset-preview__label">卡片资料提示词</div>
                  <pre style={{ overflowY: 'auto' }}>{previewKfCard.prompt_text}</pre>
                </div>
              ) : (
                <div className="muted kf-card__note">卡片未保存资料提示词：生成时沿用段关键帧提示词或自动推导。</div>
              )}
              {previewKfImage.prompt_text ? (
                <div className="asset-preview__prompt">
                  <div className="asset-preview__label">生成提示词（实际提交，当前图片）</div>
                  <pre style={{ overflowY: 'auto' }}>{previewKfImage.prompt_text}</pre>
                </div>
              ) : null}
              {previewKfImage.params?.note ? <div className="kf-card__note">图片备注：{String(previewKfImage.params.note)}</div> : null}
              <div className="asset-preview__meta">
                <span>v{previewKfImage.version ?? '?'}</span>
                <span>· {previewKfImage.engine ?? '—'}</span>
                <span>· seed {previewKfImage.seed ?? '—'}</span>
                <span>· {fmtRelative(previewKfImage.created_at)}</span>
                <span>· 卡片 {previewKfCard.id.slice(-8)}</span>
              </div>
              <div className="kf-preview-links">
                {(previewKfImage.links ?? []).map((l) => (
                  <Badge key={l.segment_id} tone="neutral" size="sm">
                    链接 ep{l.ep}·seg{l.seg} {l.code ?? ''}
                  </Badge>
                ))}
              </div>
            </div>
          </div>
        ) : null}
      </Modal>

      {/* 新增关键帧卡片弹窗 */}
      <Modal
        open={kfCreateOpen}
        onClose={closeCreateCard}
        dismissible={!kfCreateBusy}
        size="md"
        title="新增关键帧卡片"
        subtitle="卡片 = 资料（提示词 / 参考图 / 所属段 / 备注）；一卡一图，新增后列表 +1，不会自动生成图片"
        icon="plus"
        footer={
          <div className="modal-actions">
            <Button variant="ghost" onClick={closeCreateCard} disabled={kfCreateBusy !== null}>
              取消
            </Button>
            <Button
              variant="secondary"
              icon="save"
              onClick={() => void doCreateCard(false)}
              loading={kfCreateBusy === 'create'}
              disabled={kfCreateBusy !== null || !kfCreateForm.segment_id}
            >
              仅新增卡片
            </Button>
            <Button
              variant="primary"
              icon="wand"
              onClick={() => void doCreateCard(true)}
              loading={kfCreateBusy === 'create-gen'}
              disabled={kfCreateBusy !== null || !kfCreateForm.segment_id}
              title="创建卡片后立即按上方生成设置为它生成 1 张图片"
            >
              新增并生成图片
            </Button>
          </div>
        }
      >
        <div className="kf-form">
          {kfCreateError ? (
            <ErrorCard compact title="新增失败" error={{ code: kfCreateError.code, message: kfCreateError.message, fix: kfCreateError.fix }} />
          ) : null}
          <Field label="所属段" required hint="卡片按段关联；生成图片、设为段首帧都依赖所属段">
            <Select
              options={segments.map((s) => ({ value: s.id, label: `${s.code} · ${s.title || '未命名'}` }))}
              value={kfCreateForm.segment_id}
              onChange={(v) => setKfCreateForm((f) => ({ ...f, segment_id: v }))}
              placeholder="选择所属段"
            />
          </Field>
          <Field label="标题（可选）" hint="留空会用「段号 · 段标题」或「关键帧卡片」">
            <TextInput
              value={kfCreateForm.title}
              onChange={(e) => setKfCreateForm((f) => ({ ...f, title: e.target.value }))}
              placeholder="如：林夏定妆 · A 方案"
              maxLength={80}
              data-autofocus="true"
            />
          </Field>
          <Field label="资料提示词（可选）" hint="留空则生成时沿用段关键帧提示词 / 统一提示词 / 自动推导；填写后作为最终提示词原样提交">
            <Textarea
              value={kfCreateForm.prompt_text}
              onChange={(e) => setKfCreateForm((f) => ({ ...f, prompt_text: e.target.value }))}
              rows={6}
              placeholder="画面、人物、动作、构图、光线、风格…"
              spellCheck={false}
            />
          </Field>
          <Field label="备注（可选）">
            <TextInput
              value={kfCreateForm.note}
              onChange={(e) => setKfCreateForm((f) => ({ ...f, note: e.target.value }))}
              placeholder="例如：A 方案 / 手选 / 备用"
              maxLength={120}
            />
          </Field>
          <InlineNote tone="info">
            新增卡片不会自动出图；「新增并生成图片」会按上方「生成设置」入队 1 个关键帧任务。要保留多张备选，请新增多张卡片。
          </InlineNote>
        </div>
      </Modal>

      {/* 批量新增关键帧卡片弹窗 */}
      <Modal
        open={kfBatchCreateOpen}
        onClose={closeBatchCreateCards}
        dismissible={!kfBatchCreateBusy}
        size="lg"
        title="批量新增关键帧卡片"
        subtitle="按选中的段各新增 1 张资料卡片（一卡一图）；默认勾选尚未建卡的段，也可给已有卡的段追加备选卡片"
        icon="layers"
        footer={
          <div className="modal-actions">
            <Button variant="ghost" onClick={closeBatchCreateCards} disabled={kfBatchCreateBusy}>
              取消
            </Button>
            <Button
              variant="primary"
              icon="plus"
              onClick={() => void doBatchCreateCards()}
              loading={kfBatchCreateBusy}
              disabled={kfBatchCreateBusy || kfBatchCreateSegs.size === 0}
            >
              为选中的 {kfBatchCreateSegs.size} 个段各新增 1 张卡片
            </Button>
          </div>
        }
      >
        <div className="kf-form">
          {kfBatchCreateError ? (
            <ErrorCard compact title="批量新增失败" error={{ code: kfBatchCreateError.code, message: kfBatchCreateError.message, fix: kfBatchCreateError.fix }} />
          ) : null}
          <Field
            label={`选择段（已选 ${kfBatchCreateSegs.size} / ${segments.length}）`}
            required
            hint="每选中一个段新增 1 张卡片；不会自动生成图片"
            extra={
              <Button
                size="sm"
                variant="ghost"
                icon={kfBatchCreateSegs.size === segments.length ? 'x' : 'check'}
                onClick={() => setKfBatchCreateSegs(kfBatchCreateSegs.size === segments.length ? new Set() : new Set(segments.map((s) => s.id)))}
              >
                {kfBatchCreateSegs.size === segments.length ? '清空选择' : '全选段'}
              </Button>
            }
          >
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))', gap: 6, maxHeight: 240, overflowY: 'auto', padding: 6, border: '1px solid var(--border)', borderRadius: 8 }}>
              {segments.map((seg) => {
                const hasCard = cards.some((c) => c.segment_id === seg.id)
                return (
                  <label key={seg.id} style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '4px 6px', borderRadius: 6, background: 'var(--surface-1)', cursor: 'pointer' }}>
                    <Checkbox
                      checked={kfBatchCreateSegs.has(seg.id)}
                      onChange={(checked) => {
                        setKfBatchCreateSegs((prev) => {
                          const next = new Set(prev)
                          if (checked) next.add(seg.id)
                          else next.delete(seg.id)
                          return next
                        })
                      }}
                      ariaLabel={`选择段 ${seg.code}`}
                    />
                    <span className="mono">{seg.code}</span>
                    <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{seg.title || '未命名'}</span>
                    {hasCard ? <Badge tone="neutral" size="sm">已有卡</Badge> : <Badge tone="warn" size="sm">未建卡</Badge>}
                  </label>
                )
              })}
            </div>
          </Field>
          <Field label="标题（可选）" hint="留空会用「段号 · 段标题」；追加备选卡时可统一填「备选」等">
            <TextInput
              value={kfBatchCreateForm.title}
              onChange={(e) => setKfBatchCreateForm((f) => ({ ...f, title: e.target.value }))}
              placeholder="留空 = 每段用「段号 · 段标题」"
              maxLength={80}
            />
          </Field>
          <Field label="资料提示词（可选）" hint="留空则生成时沿用段关键帧提示词 / 统一提示词 / 自动推导；填写后每张卡都用它作为最终提示词">
            <Textarea
              value={kfBatchCreateForm.prompt_text}
              onChange={(e) => setKfBatchCreateForm((f) => ({ ...f, prompt_text: e.target.value }))}
              rows={4}
              placeholder="可选：批量建卡时统一填入资料提示词"
              spellCheck={false}
            />
          </Field>
          <Field label="备注（可选）">
            <TextInput
              value={kfBatchCreateForm.note}
              onChange={(e) => setKfBatchCreateForm((f) => ({ ...f, note: e.target.value }))}
              placeholder="例如：批量补卡 / 备选"
              maxLength={120}
            />
          </Field>
          <InlineNote tone="info">
            批量新增只创建资料卡片，不会自动出图；创建后可在列表里勾选卡片点「批量生成图片」。卡片数量 = 资料数量，一卡一图。
          </InlineNote>
        </div>
      </Modal>

      {/* 编辑卡片资料弹窗 */}
      <Modal
        open={cardEditOpen}
        onClose={closeCardEditModal}
        dismissible={!cardEditBusy}
        size="lg"
        title={activeCard ? `编辑卡片资料 · ${activeCard.title || '未命名'}` : '编辑卡片资料'}
        subtitle="修改标题 / 所属段 / 备注 / 资料提示词；PATCH 卡片，不会自动重抽图片"
        icon="fileText"
        footer={
          <div className="modal-actions">
            <Button variant="ghost" onClick={closeCardEditModal} disabled={cardEditBusy !== null}>
              取消
            </Button>
            <Button
              variant="secondary"
              icon="save"
              onClick={() => void doSaveCardEdit(false)}
              loading={cardEditBusy === 'save'}
              disabled={cardEditBusy !== null || !activeCard}
            >
              仅保存
            </Button>
            <Button
              variant="primary"
              icon="refresh"
              onClick={() => void doSaveCardEdit(true)}
              loading={cardEditBusy === 'save-regen'}
              disabled={cardEditBusy !== null || !activeCard || !cardEditDraft.segment_id || Boolean(activeCardJob)}
              title={
                activeCardJob
                  ? `该卡片关键帧正在生成（${jobProgressLabel(activeCardJob)}）；请等待任务结束再重抽`
                  : !cardEditDraft.segment_id
                    ? '请先选择所属段'
                    : '保存资料后立即按新资料重抽本卡片图片（原地替换，旧图归档）'
              }
            >
              保存并重抽
            </Button>
          </div>
        }
      >
        {activeCard ? (
          <div className="kf-form">
            {cardEditError ? (
              <ErrorCard compact title="保存失败" error={{ code: cardEditError.code, message: cardEditError.message, fix: cardEditError.fix }} />
            ) : null}
            {activeCardJob ? (
              <InlineNote tone="info">
                该卡片关键帧正在生成（{jobProgressLabel(activeCardJob)}）；可先保存资料，等任务结束后再重抽。
              </InlineNote>
            ) : null}
            <div className="asset-form__grid">
              <Field label="标题 title" hint="列表与预览显示名">
                <TextInput
                  value={cardEditDraft.title}
                  onChange={(e) => setCardEditDraft((d) => ({ ...d, title: e.target.value }))}
                  placeholder="如：林夏定妆 · A 方案"
                  maxLength={80}
                  data-autofocus="true"
                />
              </Field>
              <Field
                label="所属段 segment"
                required={Boolean(activeCard.segment_id)}
                hint={activeCard.segment_id ? '改段会把卡片及图片移到新段（有图时默认设为新段首帧）；旧段首帧自动回退' : '生成图片前必须选择所属段'}
              >
                <Select
                  options={segments.map((s) => ({ value: s.id, label: `${s.code} · ${s.title || '未命名'}` }))}
                  value={cardEditDraft.segment_id}
                  onChange={(v) => setCardEditDraft((d) => ({ ...d, segment_id: v }))}
                  placeholder="选择所属段"
                />
              </Field>
              <Field label="备注 note" hint="材料备注；不参与生成">
                <TextInput
                  value={cardEditDraft.note}
                  onChange={(e) => setCardEditDraft((d) => ({ ...d, note: e.target.value }))}
                  placeholder="如：A 方案 / 手选 / 备用"
                  maxLength={120}
                />
              </Field>
            </div>
            <Field
              label="资料提示词 prompt_text"
              hint="非空时原样提交并优先于统一提示词；留空 = 沿用段关键帧提示词 / 自动推导。改这里不会重抽图片（点「保存并重抽」才会）"
            >
              <Textarea
                value={cardEditDraft.prompt_text}
                onChange={(e) => setCardEditDraft((d) => ({ ...d, prompt_text: e.target.value }))}
                rows={10}
                placeholder="留空 = 沿用段关键帧提示词 / 自动生成（当前生成图提示词见图片信息）；也可直接写最终提示词：画面、人物、动作、构图、光线、风格…"
                spellCheck={false}
              />
            </Field>
            {!String(activeCard.prompt_text ?? '').trim() && String(cardEditDraft.prompt_text ?? '').trim() ? (
              <InlineNote tone="warn">
                已按当前图片生成提示词 / 段关键帧提示词预填（原卡片资料提示词为空）。直接保存即成为卡片显式资料提示词，后续生成按它原样提交；想继续沿用段提示词 / 自动推导，请清空文本框后再保存。
              </InlineNote>
            ) : !String(activeCard.prompt_text ?? '').trim() ? (
              <InlineNote tone="info">
                本卡片资料提示词为空：生成/重抽会沿用段关键帧提示词或自动推导。填写并保存后即成为卡片显式资料提示词。
              </InlineNote>
            ) : null}
          </div>
        ) : null}
      </Modal>

      {/* 手动新增 / 替换卡片图片弹窗 */}
      <Modal
        open={kfImageOpen}
        onClose={closeCardImageModal}
        dismissible={!kfImageBusy}
        size="md"
        title={activeCard ? `${activeCard.image ? '替换' : '添加'}卡片图片 · ${activeCard.title || '未命名'}` : '添加卡片图片'}
        subtitle="一卡一图：手动添加/替换会原地替换当前图片（旧图删除，版本号 +1）；不调用模型"
        icon="image"
        footer={
          <div className="modal-actions">
            <Button variant="ghost" onClick={closeCardImageModal} disabled={kfImageBusy}>
              取消
            </Button>
            <Button
              variant="primary"
              icon="image"
              onClick={() => void doAddCardImage()}
              loading={kfImageBusy}
              disabled={kfImageBusy || !kfImageForm.segment_id || Boolean(activeCardJob)}
              title={activeCardJob ? `该卡片关键帧正在生成（${jobProgressLabel(activeCardJob)}）；请等待任务结束或先停止生成，再手动添加/替换图片` : undefined}
            >
              {activeCard?.image ? '替换图片' : '添加图片'}
            </Button>
          </div>
        }
      >
        <div className="kf-form">
          {kfImageError ? (
            <ErrorCard compact title="操作失败" error={{ code: kfImageError.code, message: kfImageError.message, fix: kfImageError.fix }} />
          ) : null}
          {activeCardJob ? (
            <InlineNote tone="warn">
              该卡片关键帧正在生成（{jobProgressLabel(activeCardJob)}）：请等待任务结束或先「停止生成」，再手动添加/替换图片，避免生成结果覆盖手选图片。
            </InlineNote>
          ) : null}
          {activeCard?.image ? (
            <InlineNote tone="warn">
              该卡片已有图片 v{activeCard.image.version ?? '?'}：替换会删除旧图片（原地替换，版本号 +1），不可恢复；如需保留旧图请先「新增卡片」再添加。
            </InlineNote>
          ) : null}
          <Field label="所属段" required hint="图片会关联到该段；默认用卡片的所属段">
            <Select
              options={segments.map((s) => ({ value: s.id, label: `${s.code} · ${s.title || '未命名'}` }))}
              value={kfImageForm.segment_id}
              onChange={(v) => setKfImageForm((f) => ({ ...f, segment_id: v }))}
              placeholder="选择所属段"
            />
          </Field>
          <Field label="图片来源" hint="复制其他卡片/关键帧图片（保留提示词），或从资产版本图复制（自动带出资产视觉描述）">
            <Select
              options={[
                { value: 'copy', label: '复制已有图片/关键帧' },
                { value: 'asset', label: '从资产图复制' },
              ]}
              value={kfImageForm.mode}
              onChange={(v) => changeKfImageMode(v as 'copy' | 'asset')}
            />
          </Field>
          {kfImageForm.mode === 'copy' ? (
            <Field
              label="来源图片"
              hint={copyImageCandidates.length === 0 ? '没有其他卡片/关键帧图片可复制；可改用「从资产图复制」' : '复制该图片文件与提示词参数；原卡片不受影响'}
            >
              <Select
                options={copyImageCandidates.map(({ card, image }) => ({
                  value: image.id,
                  label: `${card.segment?.code ?? '未关联'} · ${card.title || '关键帧'} · v${image.version ?? '?'} · ${image.engine ?? '—'}`,
                }))}
                value={kfImageForm.source_kf_id}
                onChange={changeKfImageSource}
                placeholder={copyImageCandidates.length ? '选择来源图片' : '暂无来源图片'}
                disabled={!copyImageCandidates.length}
              />
            </Field>
          ) : (
            <Field label="资产版本图" hint={kfAssetOptions.length === 0 ? '没有可用资产图；请先在资产页生成/选定资产版本' : '选择要复制为关键帧图片的资产版本'}>
              <Select
                options={kfAssetOptions.map((o) => ({
                  value: o.key,
                  label: `${o.asset.name} · v${o.version.version ?? '?'} · ${o.version.engine ?? '—'}`,
                }))}
                value={kfImageForm.asset_vid}
                onChange={changeKfImageAsset}
                placeholder={kfAssetOptions.length ? '选择资产版本' : '暂无资产图'}
                disabled={!kfAssetOptions.length}
              />
            </Field>
          )}
          <Field label="提示词（可编辑）" hint="原样保存到卡片资料与图片记录；不重新生成图片">
            <Textarea
              value={kfImageForm.prompt_text}
              onChange={(e) => setKfImageForm((f) => ({ ...f, prompt_text: e.target.value }))}
              rows={5}
              spellCheck={false}
            />
          </Field>
          <Field label="备注（可选）">
            <TextInput
              value={kfImageForm.note}
              onChange={(e) => setKfImageForm((f) => ({ ...f, note: e.target.value }))}
              placeholder="例如：A 方案 / 手选 / 备用"
              maxLength={120}
            />
          </Field>
          <Checkbox
            checked={kfImageForm.select}
            onChange={(v) => setKfImageForm((f) => ({ ...f, select: v }))}
            label="保存后设为该段当前首帧"
            hint={
              activeCard?.image
                ? '若旧图是当前首帧且不勾选，段首帧会回退到同段其他卡片图片或清除'
                : '取消勾选则仅保存为卡片图片，不改变段首帧'
            }
          />
        </div>
      </Modal>

      {/* 批量编辑卡片资料弹窗 */}
      <Modal
        open={kfBatchEditOpen}
        onClose={closeBatchEditCards}
        dismissible={!kfBatchEditBusy}
        size="md"
        title="批量编辑卡片资料"
        subtitle={`已选 ${selectedCardList.length} 张卡片；只修改勾选的字段，不会重抽图片`}
        icon="fileText"
        footer={
          <div className="modal-actions">
            <Button variant="ghost" onClick={closeBatchEditCards} disabled={kfBatchEditBusy}>
              取消
            </Button>
            <Button
              variant="primary"
              icon="check"
              onClick={() => void doBatchEditCards()}
              loading={kfBatchEditBusy}
              disabled={kfBatchEditBusy || (!kfBatchEditForm.title_on && !kfBatchEditForm.prompt_on && !kfBatchEditForm.note_on)}
            >
              应用到 {selectedCardList.length} 张卡片
            </Button>
          </div>
        }
      >
        <div className="kf-form">
          {kfBatchEditError ? (
            <ErrorCard compact title="批量编辑失败" error={{ code: kfBatchEditError.code, message: kfBatchEditError.message, fix: kfBatchEditError.fix }} />
          ) : null}
          <InlineNote tone="info">
            勾选要批量修改的字段；未勾选的字段保持不变。批量编辑只改卡片资料，不会重抽图片；留空保存会清空对应字段（提示词清空后生成时回退段提示词/自动推导，已生成图片上记录的提示词保留）。
          </InlineNote>
          <div className="field">
            <div className="field__head">
              <Checkbox
                checked={kfBatchEditForm.title_on}
                onChange={(v) => setKfBatchEditForm((f) => ({ ...f, title_on: v }))}
                label="修改标题"
              />
            </div>
            <TextInput
              value={kfBatchEditForm.title}
              onChange={(e) => setKfBatchEditForm((f) => ({ ...f, title: e.target.value }))}
              placeholder="新的标题（留空会用「关键帧卡片」）"
              disabled={!kfBatchEditForm.title_on}
              maxLength={80}
            />
          </div>
          <div className="field">
            <div className="field__head">
              <Checkbox
                checked={kfBatchEditForm.prompt_on}
                onChange={(v) => setKfBatchEditForm((f) => ({ ...f, prompt_on: v }))}
                label="修改资料提示词"
              />
            </div>
            <Textarea
              value={kfBatchEditForm.prompt_text}
              onChange={(e) => setKfBatchEditForm((f) => ({ ...f, prompt_text: e.target.value }))}
              rows={6}
              placeholder="新的资料提示词（留空 = 清空这些卡片的资料提示词，生成时沿用段提示词/自动推导）"
              disabled={!kfBatchEditForm.prompt_on}
              spellCheck={false}
            />
          </div>
          <div className="field">
            <div className="field__head">
              <Checkbox
                checked={kfBatchEditForm.note_on}
                onChange={(v) => setKfBatchEditForm((f) => ({ ...f, note_on: v }))}
                label="修改备注"
              />
            </div>
            <TextInput
              value={kfBatchEditForm.note}
              onChange={(e) => setKfBatchEditForm((f) => ({ ...f, note: e.target.value }))}
              placeholder="新的备注（留空 = 清空备注）"
              disabled={!kfBatchEditForm.note_on}
              maxLength={120}
            />
          </div>
        </div>
      </Modal>

      {/* 批量移动到段弹窗 */}
      <Modal
        open={kfBatchMoveOpen}
        onClose={closeBatchMoveCards}
        dismissible={!kfBatchMoveBusy}
        size="sm"
        title="批量移动到段"
        subtitle={`已选 ${selectedCardList.length} 张卡片`}
        icon="arrowRight"
        footer={
          <div className="modal-actions">
            <Button variant="ghost" onClick={closeBatchMoveCards} disabled={kfBatchMoveBusy}>
              取消
            </Button>
            <Button
              variant="primary"
              icon="check"
              onClick={() => void doBatchMoveCards()}
              loading={kfBatchMoveBusy}
              disabled={kfBatchMoveBusy || !kfBatchMoveSegId}
            >
              移动到该段
            </Button>
          </div>
        }
      >
        <div className="kf-form">
          {kfBatchMoveError ? (
            <ErrorCard compact title="移动失败" error={{ code: kfBatchMoveError.code, message: kfBatchMoveError.message, fix: kfBatchMoveError.fix }} />
          ) : null}
          <Field label="目标段" required hint="卡片及其图片会移到该段；旧段当前首帧会自动回退到同段其他卡片图片或清除">
            <Select
              options={segments.map((s) => ({ value: s.id, label: `${s.code} · ${s.title || '未命名'}` }))}
              value={kfBatchMoveSegId}
              onChange={setKfBatchMoveSegId}
              placeholder="选择目标段"
            />
          </Field>
          <Checkbox
            checked={kfBatchMoveSelect}
            onChange={setKfBatchMoveSelect}
            label="移动后设为目标段当前首帧"
            hint="只对有图片的卡片生效；多张卡片移到同一段时只有最后处理的一张会成为该段当前首帧"
          />
          <InlineNote tone="info">
            移动不会重抽图片；若目标段已有当前首帧，勾选后会改选为本批最后一张有图卡片，相关视频/成片标为待重跑。
          </InlineNote>
        </div>
      </Modal>

      {/* >3 确认弹窗 */}
      <Modal
        open={confirm !== null}
        onClose={() => (busy ? undefined : setConfirm(null))}
        dismissible={busy === null}
        size="sm"
        title="批量生成确认"
        subtitle={confirm ? `${confirm.label} · 超过自动确认上限 3` : ''}
        icon="alertTriangle"
        tone="warn"
        footer={
          <div className="modal-actions">
            <Button variant="ghost" onClick={() => setConfirm(null)} disabled={busy !== null}>
              取消
            </Button>
            <Button
              variant="primary"
              icon="play"
              loading={busy !== null}
              onClick={() => {
                const c = confirm
                setConfirm(null)
                if (c) void c.run()
              }}
            >
              {confirm?.label ?? '确认生成'}
            </Button>
          </div>
        }
      >
        <div className="confirm-batch">
          <div className="confirm-batch__impact">
            <div>
              <Icon name="alertTriangle" size={13} /> 本次将处理 {confirm?.count ?? 0} 项（超过自动上限 3），需确认后入队。
            </div>
            <div>
              <Icon name="info" size={13} />{' '}
              {confirm?.kind === 'keyframes'
                ? '一卡一图：已有图片的卡片会原地重抽替换（旧图归档到 _superseded），列表数量不变；ComfyUI 有外部任务时 Worker 会等待，不抢占。'
                : '单卡串行；ComfyUI 有外部任务时 Worker 会等待，不抢占；生成新版本，旧版保留。'}
            </div>
            <div>
              <Icon name="shield" size={13} /> 生成失败有错误码/修复建议，可在运行中心或批量栏重试；不会静默降级。
            </div>
          </div>
        </div>
      </Modal>
    </div>
  )
}
