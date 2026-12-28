import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ApiError, errorText, isApiError, sseUrl } from '../api/client'
import {
  DEMO_RECIPES,
  DEMO_STYLES,
  demoPlanForScope,
  demoPlanSummary,
  demoProjectById,
  demoProjectSegments,
  isDemoProjectId,
} from '../api/demoData'
import {
  compilePrompts,
  continueProduction,
  deleteSegment,
  generateKeyframes,
  getPlan,
  getPlanSummary,
  getProject,
  listProjectEvents,
  listProjectJobs,
  listRecipes,
  listSegments,
  listStyles,
  patchSegment,
  generateSegmentVideo,
  generateVideo,
  cancelJob,
  retryJob,
} from '../api/endpoints'
import { cancelJobsBatch, retryJobsBatch } from '../api/batch'
import type {
  EffectivePlan,
  EventItem,
  Job,
  PlanSummaryResponse,
  ProjectSummary,
  Recipe,
  SegmentView,
  Style,
} from '../api/types'
import { useApp } from '../state/AppContext'
import { useRoute, navigate } from '../lib/router'
import {
  AUTO_CONFIRM_MAX_SEGS,
  findRecipe,
  scopeLabel,
} from '../lib/planEngine'
import { ACTIVE_JOB_STATUSES, jobErrorText, jobProgressLabel, jobStageLabel, segmentRuntime, useNewFinishedJobRefresh, useProjectJobs } from '../lib/jobs'
import {
  cls,
  completionClock,
  fmtEta,
  fmtRelative,
  motionLabel,
  PROFILE_LABELS,
  RATING_LABELS,
  recipeLabel,
  STAGE_LABELS,
  STAGE_ORDER,
  styleLabel,
} from '../lib/format'
import { useShellScope } from '../components/AppShell'
import { BatchBar } from '../components/BatchBar'
import { DemoBanner } from '../components/common'
import { SegmentInspector, SegmentTable, type SegAction } from '../components/SegmentTable'
import {
  Badge,
  Button,
  EmptyState,
  ErrorCard,
  InlineNote,
  Modal,
  ProgressBar,
  Skeleton,
  StatusBadge,
  Tabs,
} from '../components/ui/ui'
import { Icon, type IconName } from '../components/ui/Icon'

type FilterKey = 'all' | 'todo' | 'stale' | 'failed' | 'done'

interface NextStep {
  key: string
  text: string
  detail?: string
  icon: IconName
  action: 'retry' | 'select_keyframe' | 'rerun' | 'generate' | 'finish' | 'open_combo' | 'none'
  seg?: SegmentView
}

interface ConfirmState {
  kind: 'rerun' | 'continue' | 'approve' | 'generate' | 'cancel' | 'retry'
  segs: SegmentView[]
  steps?: NextStep[]
  etaSeconds?: number
  /** 批量生成缺失：缺关键帧 / 已有首帧但缺视频 */
  missingKf?: SegmentView[]
  missingVideo?: SegmentView[]
  /** 批量取消 / 重试：目标任务 */
  jobs?: Job[]
}

const STAGE_ICONS: Record<string, IconName> = {
  prompts: 'fileText',
  assets: 'users',
  keyframes: 'image',
  video: 'video',
  finish: 'clapper',
}

export function OverviewPage(): JSX.Element {
  const route = useRoute()
  const app = useApp()
  const pid = route.segments[1] ?? ''
  const ep = Number(route.query.get('ep') || '1') || 1

  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<ApiError | null>(null)
  const [demo, setDemo] = useState(false)
  const [project, setProject] = useState<ProjectSummary | null>(null)
  const [segments, setSegments] = useState<SegmentView[]>([])
  const [summary, setSummary] = useState<PlanSummaryResponse | null>(null)
  const [summaryError, setSummaryError] = useState<string | null>(null)
  const [plan, setPlan] = useState<EffectivePlan | null>(null)
  const [styles, setStyles] = useState<Style[]>(DEMO_STYLES)
  const [recipes, setRecipes] = useState<Recipe[]>(DEMO_RECIPES)

  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [activeId, setActiveId] = useState<string | null>(null)
  const [inspectorOpen, setInspectorOpen] = useState(false)
  const [filter, setFilter] = useState<FilterKey>('all')
  const [busy, setBusy] = useState(false)
  const [confirm, setConfirm] = useState<ConfirmState | null>(null)
  const [events, setEvents] = useState<EventItem[] | null>(null)
  const [eventsError, setEventsError] = useState<string | null>(null)
  const reloadTimer = useRef<number | null>(null)
  const { jobs, activeCount, refresh: refreshJobs } = useProjectJobs(isDemoProjectId(pid) ? null : pid)

  const load = useCallback(async (opts?: { full?: boolean }) => {
    const full = opts?.full === true
    if (full) {
      setLoading(true)
      setError(null)
      setSummaryError(null)
    }

    if (isDemoProjectId(pid)) {
      const p = demoProjectById(pid)
      if (!p) {
        setError(new ApiError('E_NOT_FOUND', '演示项目不存在'))
        setLoading(false)
        return
      }
      const segs = demoProjectSegments(pid)
      const active = segs.find((s) => s.status === 'stale' || s.status === 'failed') ?? segs[0] ?? null
      setDemo(true)
      setProject(p)
      setSegments(segs)
      setStyles(DEMO_STYLES)
      setRecipes(DEMO_RECIPES)
      setSummary(demoPlanSummary(pid))
      setPlan(demoPlanForScope(pid, { kind: 'project' }))
      if (full) {
        setSelected(new Set())
        setActiveId(active?.id ?? null)
        setInspectorOpen(false)
        setFilter('all')
      }
      setEvents(null)
      setEventsError(null)
      setLoading(false)
      return
    }

    try {
      const [projRes, segRes, sumRes, planRes, evRes, styleRes, recipeRes] = await Promise.allSettled([
        getProject(pid),
        listSegments(pid),
        getPlanSummary(pid),
        getPlan(pid),
        listProjectEvents(pid, { limit: 120 }),
        full ? listStyles() : Promise.resolve(null),
        full ? listRecipes() : Promise.resolve(null),
      ])
      if (projRes.status === 'rejected') throw projRes.reason
      const detail = projRes.value
      const proj: ProjectSummary =
        detail.project ??
        ({ id: pid, title: (detail as { title?: string }).title ?? pid, profile: 'red', content_rating: 'sfw', style: 'd25_c' } as ProjectSummary)
      if (segRes.status === 'rejected') throw segRes.reason
      const segs = segRes.value
      setDemo(false)
      setProject(proj)
      setSegments(segs)
      if (styleRes.status === 'fulfilled' && styleRes.value?.length) setStyles(styleRes.value)
      if (recipeRes.status === 'fulfilled' && recipeRes.value?.length) setRecipes(recipeRes.value)
      if (sumRes.status === 'fulfilled') {
        setSummary(sumRes.value)
        setSummaryError(null)
      } else {
        setSummary(null)
        setSummaryError(errorText(sumRes.reason))
      }
      if (planRes.status === 'fulfilled') setPlan(planRes.value.plan)
      else setPlan(null)
      if (evRes.status === 'fulfilled') {
        setEvents(evRes.value)
        setEventsError(null)
      } else {
        setEvents(null)
        setEventsError(errorText(evRes.reason))
      }
      if (full) {
        const active = segs.find((s) => s.status === 'stale' || s.status === 'failed') ?? segs[0] ?? null
        setSelected(new Set())
        setActiveId(active?.id ?? null)
        setInspectorOpen(false)
        setFilter('all')
      } else {
        // Background poll/SSE refresh: keep the user's selection, active row,
        // inspector, and filter untouched so the page never "resets" every few
        // seconds while jobs are running.
        const ids = new Set(segs.map((s) => s.id))
        setSelected((prev) => {
          const next = new Set<string>()
          for (const id of prev) if (ids.has(id)) next.add(id)
          return next.size === prev.size ? prev : next
        })
        setActiveId((prev) => {
          if (prev && ids.has(prev)) return prev
          return segs.find((s) => s.status === 'stale' || s.status === 'failed')?.id ?? segs[0]?.id ?? null
        })
      }
      setError(null)
    } catch (e) {
      // Only a full (initial/manual) load replaces the page with an error card;
      // a transient background refresh failure leaves the current view intact.
      if (full) setError(isApiError(e) ? e : new ApiError('E_UNKNOWN', errorText(e)))
    } finally {
      if (full) setLoading(false)
    }
  }, [pid])

  useEffect(() => {
    void load({ full: true })
  }, [load])

  useNewFinishedJobRefresh(jobs, load)

  /* 实时事件：SSE /api/events（query token；断线由浏览器自动重连）；?sse=0 可关闭（调试/截图） */
  useEffect(() => {
    if (demo || !pid || !app.backendOnline) return
    if (route.query.get('sse') === '0') return
    if (typeof EventSource === 'undefined') return
    const es = new EventSource(sseUrl(pid))
    const merge = (incoming: EventItem[]) => {
      if (!incoming.length) return
      setEvents((prev) => {
        const map = new Map<number, EventItem>()
        for (const e of prev ?? []) map.set(e.id, e)
        for (const e of incoming) map.set(e.id, e)
        return Array.from(map.values()).sort((a, b) => a.id - b.id).slice(-200)
      })
    }
    const onEvent = (type: string) => (raw: Event) => {
      try {
        const data = JSON.parse((raw as MessageEvent).data) as EventItem
        if (data && typeof data.id === 'number') {
          merge([{ ...data, type: data.type ?? type }])
          if (['plan.switched', 'run.created', 'segments.added', 'segment.updated', 'project.updated', 'project.imported', 'job.finished'].includes(type)) {
            if (reloadTimer.current) window.clearTimeout(reloadTimer.current)
            reloadTimer.current = window.setTimeout(() => {
              reloadTimer.current = null
              void load()
            }, 700)
          }
        }
      } catch {
        /* ignore malformed event */
      }
    }
    const types = ['project.created', 'project.updated', 'episode.added', 'segments.added', 'segment.updated', 'plan.switched', 'run.created', 'project.imported', 'job.updated', 'job.finished']
    const handlers: [string, EventListener][] = types.map((t) => [t, onEvent(t) as EventListener])
    for (const [t, h] of handlers) es.addEventListener(t, h)
    return () => {
      for (const [t, h] of handlers) es.removeEventListener(t, h)
      es.close()
      if (reloadTimer.current) {
        window.clearTimeout(reloadTimer.current)
        reloadTimer.current = null
      }
    }
  }, [demo, pid, app.backendOnline, load])

  /* 任务状态叠加 + 轮询（有 queued/running 任务时 2.6s 刷新段表/任务） */
  const prevActive = useRef(0)
  useEffect(() => {
    if (prevActive.current > 0 && activeCount === 0) {
      void load()
      void refreshJobs()
    }
    prevActive.current = activeCount
  }, [activeCount, load, refreshJobs])

  useEffect(() => {
    if (activeCount <= 0) return
    const t = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void load()
        void refreshJobs()
        void app.refreshQueue()
      }
    }, 2600)
    return () => window.clearInterval(t)
  }, [activeCount, load, refreshJobs, app])

  /* ---------------------------------------------------------- 派生数据 */
  const runtimeSegments = useMemo(
    () =>
      segments.map((s) => {
        const rt = segmentRuntime(s, jobs)
        if (rt.status === s.status) return s
        const note =
          rt.status === 'failed'
            ? rt.failedJob
              ? jobErrorText(rt.failedJob) || s.notes
              : s.notes
            : rt.progressText ?? s.notes
        return { ...s, status: rt.status, notes: note }
      }),
    [segments, jobs],
  )

  const epSegments = useMemo(() => {
    const inEp = runtimeSegments.filter((s) => s.ep === ep)
    return inEp.length ? inEp : runtimeSegments.filter((s) => s.ep === 1)
  }, [runtimeSegments, ep])

  const episodes = Number(project?.episodes ?? 1) || 1

  const stageStats = useMemo(
    () =>
      STAGE_ORDER.filter((s) => s !== 'finish').map((stage) => {
        const total = epSegments.length
        const done = epSegments.filter(
          (s) => s.stage_states?.[stage] === 'done' && !(s.stale ?? []).some((x) => x.stage === stage),
        ).length
        const stale = epSegments.filter((s) => (s.stale ?? []).some((x) => x.stage === stage)).length
        const failed = epSegments.filter((s) => s.stage_states?.[stage] === 'failed').length
        const running = epSegments.filter((s) => s.stage_states?.[stage] === 'running').length
        return { stage, total, done, stale, failed, running }
      }),
    [epSegments],
  )

  const failedSegs = useMemo(() => epSegments.filter((s) => s.status === 'failed'), [epSegments])
  const needsKf = useMemo(() => epSegments.filter((s) => s.status === 'needs_keyframe'), [epSegments])
  const staleSegs = useMemo(() => epSegments.filter((s) => s.status === 'stale'), [epSegments])
  const queuedSegs = useMemo(() => epSegments.filter((s) => s.status === 'queued' || s.status === 'running'), [epSegments])
  const pendingSegs = useMemo(() => epSegments.filter((s) => s.status === 'pending'), [epSegments])
  const doneSegs = useMemo(() => epSegments.filter((s) => s.status === 'done'), [epSegments])

  const finishStat = useMemo(() => {
    const allVideoDone = epSegments.length > 0 && epSegments.every((s) => s.stage_states?.video === 'done' && !(s.stale ?? []).some((x) => x.stage === 'video'))
    const done = epSegments.filter((s) => s.stage_states?.finish === 'done').length
    const stale = epSegments.filter((s) => (s.stale ?? []).some((x) => x.stage === 'finish')).length
    return { allVideoDone, done, total: epSegments.length, stale }
  }, [epSegments])

  const nextSteps = useMemo<NextStep[]>(() => {
    const steps: NextStep[] = []
    if (failedSegs.length) {
      const s = failedSegs[0]
      steps.push({
        key: `retry-${s.id}`,
        text: `修复并重试 ${s.code} 视频`,
        detail: s.notes ?? (s.stale?.[0]?.reasons?.[0] ?? '失败'),
        icon: 'rotate',
        action: 'retry',
        seg: s,
      })
    }
    if (needsKf.length) {
      const s = needsKf[0]
      steps.push({
        key: `kf-${s.id}`,
        text: `生成 ${s.code} 关键帧`,
        detail: s.notes ?? '尚未生成关键帧',
        icon: 'image',
        action: 'select_keyframe',
        seg: s,
      })
    }
    for (const s of staleSegs.slice(0, 2)) {
      steps.push({
        key: `rerun-${s.id}`,
        text: `重跑 ${s.code} 视频`,
        detail: s.stale?.[0] ? `${STAGE_LABELS[s.stale[0].stage] ?? s.stale[0].stage}：${s.stale[0].reasons[0]}` : '待重跑 (stale)',
        icon: 'refresh',
        action: 'rerun',
        seg: s,
      })
    }
    for (const s of pendingSegs.slice(0, 2)) {
      steps.push({
        key: `gen-${s.id}`,
        text: `生成 ${s.code} 关键帧与视频`,
        detail: '待做',
        icon: 'play',
        action: 'generate',
        seg: s,
      })
    }
    if (queuedSegs.length) {
      const s = queuedSegs[0]
      steps.push({
        key: `wait-${s.id}`,
        text: `等待 ${s.code} 生成完成`,
        detail: s.notes ?? '排队中',
        icon: 'clock',
        action: 'none',
        seg: s,
      })
    }
    if (epSegments.length > 0 && finishStat.allVideoDone && finishStat.done < finishStat.total) {
      steps.push({
        key: 'finish',
        text: '生成成片（字幕 / 1.25× / 交付）',
        detail: '视频全部完成',
        icon: 'clapper',
        action: 'finish',
      })
    }
    if (steps.length === 0 && epSegments.length > 0) {
      steps.push({ key: 'done', text: '本集全部完成；可去成片与运行中心查看交付', detail: '无待办', icon: 'checkCircle', action: 'finish' })
    }
    return steps
  }, [failedSegs, needsKf, staleSegs, pendingSegs, queuedSegs, epSegments.length, finishStat])

  const etaSeconds = useMemo(() => {
    let eta = 0
    const work = [...failedSegs, ...staleSegs, ...pendingSegs]
    for (const s of work) {
      const rid = s.effective?.video_recipe ?? ''
      const r = findRecipe(recipes, rid)
      eta += r?.estimated_seconds ?? 420
    }
    for (const s of needsKf) {
      const r = findRecipe(recipes, s.effective?.video_recipe ?? '')
      eta += 45 + (r?.estimated_seconds ?? 420)
    }
    if (work.length || needsKf.length) eta += 90
    return eta
  }, [failedSegs, staleSegs, pendingSegs, needsKf, recipes])

  const workSegs = useMemo(() => [...failedSegs, ...staleSegs, ...pendingSegs], [failedSegs, staleSegs, pendingSegs])

  const filtered = useMemo(() => {
    switch (filter) {
      case 'todo':
        return epSegments.filter((s) => ['failed', 'needs_keyframe', 'stale', 'pending', 'queued', 'running'].includes(String(s.status)))
      case 'stale':
        return epSegments.filter((s) => s.status === 'stale')
      case 'failed':
        return epSegments.filter((s) => s.status === 'failed')
      case 'done':
        return epSegments.filter((s) => s.status === 'done')
      default:
        return epSegments
    }
  }, [epSegments, filter])

  const activeSeg = useMemo(
    () => segments.find((s) => s.id === activeId) ?? epSegments.find((s) => s.id === activeId) ?? null,
    [segments, epSegments, activeId],
  )

  const scopePlan = plan ?? (demo ? demoPlanForScope(pid, { kind: 'project' }) : null)
  const styleId = scopePlan?.style ?? project?.style
  const profile = scopePlan?.profile ?? project?.profile
  const rating = scopePlan?.content_rating ?? project?.content_rating
  const motion = scopePlan?.motion ?? 'dialogue'
  const videoRecipe = scopePlan?.video_recipe ?? (demo ? demoPlanForScope(pid, { kind: 'project' }).video_recipe : undefined)

  useShellScope(
    project
      ? {
          profile,
          content_rating: rating,
          style: styleId,
          motion,
          video_recipe: videoRecipe,
          scopeLabel: '项目默认',
          demo,
        }
      : null,
  )

  /* ------------------------------------------------------------ 操作 */
  const toastErr = (title: string, e: unknown) => {
    const err = isApiError(e) ? e : new ApiError('E_UNKNOWN', errorText(e))
    const extraFix =
      err.status === 404
        ? '接口路径无效或后端版本不匹配'
        : err.fix
    app.toast(title, { tone: 'danger', detail: `${err.code}：${err.message}${extraFix ? ` · ${extraFix}` : ''}` })
  }

  const stageName = (stage?: string | null): string => (stage ? jobStageLabel(stage) : '继续生产')

  /** 单段操作：生成（逐阶段推进）/ 重跑 / 重试 */
  const runSegmentAction = async (seg: SegmentView, action: 'rerun' | 'generate' | 'retry') => {
    if (demo) {
      app.toast('演示模式：未调用后端', {
        tone: 'info',
        detail: `将${action === 'rerun' ? '重跑' : action === 'retry' ? '重试' : '生成'} ${seg.code}；旧版保留。`,
        scope: '演示数据不落盘',
      })
      return
    }
    setBusy(true)
    try {
      if (action === 'generate') {
        const res = await continueProduction(pid, { segment_ids: [seg.id], confirm: true })
        if (res.done) {
          app.toast(`${seg.code} 已完成`, { tone: 'success', detail: res.message ?? '可前往视频/成片页' })
        } else {
          app.toast(`已受理：${seg.code} · ${stageName(res.stage)}`, {
            tone: 'success',
            detail: `${res.message ?? `${res.job_ids?.length ?? 0} 个任务已入队`}${res.prompts_compiled ? ` · 自动编译提示词 ${res.prompts_compiled} 段` : ''} · 旧版保留`,
            scope: res.run_id ? `run ${res.run_id}` : undefined,
          })
        }
      } else if (action === 'rerun') {
        const res = await generateSegmentVideo(seg.id, { mode: 'continue', force: true })
        app.toast(`已受理：重跑 ${seg.code} 视频`, {
          tone: 'success',
          detail: `${res.message ?? `${res.job_ids?.length ?? 0} 个任务已入队`} · 旧版保留`,
          scope: res.run_id ? `run ${res.run_id}` : undefined,
        })
      } else {
        // 重试：优先重试该段最近的失败任务；没有则重新提交
        let pj: Awaited<ReturnType<typeof listProjectJobs>> = []
        try {
          pj = await listProjectJobs(pid, { limit: 80 })
        } catch {
          pj = []
        }
        const failedJob = pj
          .filter((j) => j.target_type === 'segment' && j.target_id === seg.id && j.status === 'failed')
          .sort((a, b) => Date.parse(b.created_at ?? '') - Date.parse(a.created_at ?? ''))[0]
        if (failedJob) {
          await retryJob(failedJob.id)
          app.toast(`已重试 ${seg.code} 失败任务`, {
            tone: 'success',
            detail: `job ${failedJob.id.slice(-8)} · 已重新入队 · 旧版保留`,
          })
        } else {
          const res = await generateSegmentVideo(seg.id, { mode: 'continue', force: true })
          app.toast(`已重新提交 ${seg.code}`, { tone: 'success', detail: res.message ?? '已入队；旧版保留' })
        }
      }
      await refreshJobs()
      await app.refreshQueue()
      await load()
    } catch (e) {
      const err = isApiError(e) ? e : new ApiError('E_UNKNOWN', errorText(e))
      if (err.code === 'E_VALIDATION') {
        app.toast(`${seg.code} 操作未提交`, {
          tone: 'warn',
          detail: `${err.message}${err.fix ? ` · ${err.fix}` : ''}。可到剧本页编译提示词/资产页选首帧，或点「继续生产」自动补齐。`,
        })
      } else {
        toastErr(`${action === 'rerun' ? '重跑' : action === 'retry' ? '重试' : '生成'} ${seg.code} 失败（未提交）`, e)
      }
    } finally {
      setBusy(false)
    }
  }

  /** 批量重跑视频（项目级 /video/generate，force=true） */
  const submitBatchVideo = async (targets: SegmentView[]) => {
    if (!targets.length) return
    const codes = targets.map((s) => s.code).join('、')
    if (demo) {
      app.toast('演示模式：未调用后端', {
        tone: 'info',
        detail: `将重跑 ${targets.length} 段视频（${codes}）；旧版保留。`,
        scope: '演示数据不落盘',
      })
      return
    }
    setBusy(true)
    try {
      const res = await generateVideo(pid, {
        segment_ids: targets.map((s) => s.id),
        segments: targets.map((s) => s.code),
        mode: 'continue',
        force: true,
        confirm: true,
      })
      app.toast(`已受理：重跑 ${targets.length} 段视频`, {
        tone: 'success',
        detail: `${codes} · ${res.message ?? `${res.job_ids?.length ?? 0} 个任务已入队`} · 旧版保留`,
        scope: res.run_id ? `run ${res.run_id}` : undefined,
      })
      await refreshJobs()
      await app.refreshQueue()
      await load()
    } catch (e) {
      const err = isApiError(e) ? e : new ApiError('E_UNKNOWN', errorText(e))
      if (err.code === 'E_VALIDATION') {
        app.toast('批量重跑未提交', {
          tone: 'warn',
          detail: `${err.message}${err.fix ? ` · ${err.fix}` : ''}。可到「视频与时间线」逐段生成，或先「继续生产」补齐提示词/首帧。`,
        })
      } else {
        toastErr('重跑失败（未提交）', e)
      }
    } finally {
      setBusy(false)
    }
  }

  const cancelSeg = async (seg: SegmentView) => {
    if (demo) {
      app.toast('演示模式：未调用后端', { tone: 'info', detail: `将取消 ${seg.code} 的排队/生成任务；旧版保留。` })
      return
    }
    setBusy(true)
    try {
      let pj = jobs
      if (!pj.length) {
        try {
          pj = await listProjectJobs(pid, { limit: 80 })
        } catch {
          pj = []
        }
      }
      const active = pj.find(
        (j) => j.target_type === 'segment' && j.target_id === seg.id && ['queued', 'submitting', 'running'].includes(j.status),
      )
      if (!active) {
        app.toast('没有可取消的任务', { tone: 'info', detail: `${seg.code} 当前没有排队/运行中的任务（可能已完成或尚未提交）` })
        return
      }
      await cancelJob(active.id)
      app.toast(`已请求取消 ${seg.code}`, {
        tone: 'success',
        detail: `job ${active.id.slice(-8)} · ${jobProgressLabel(active)} → 取消；旧版保留`,
      })
      await refreshJobs()
      await app.refreshQueue()
      await load()
    } catch (e) {
      toastErr(`取消 ${seg.code} 失败`, e)
    } finally {
      setBusy(false)
    }
  }

  const markApproved = async (targets: SegmentView[]) => {
    if (!targets.length) return
    const codes = targets.map((s) => s.code).join('、')
    if (demo) {
      app.toast('演示模式：未调用后端', { tone: 'info', detail: `将标记通过 ${targets.length} 段（${codes}）；真实环境需验收 gate / 版本选择。` })
      return
    }
    setBusy(true)
    try {
      const results = await Promise.allSettled(targets.map((s) => patchSegment(s.id, { status: 'done', approved: true })))
      const ok = results.filter((r) => r.status === 'fulfilled').length
      const failed = results.length - ok
      if (ok > 0) {
        app.toast(`已标记通过 ${ok} 段`, { tone: 'success', detail: failed ? `${failed} 段失败，请重试失败项` : codes })
        await load()
      } else {
        const first = results.find((r) => r.status === 'rejected') as PromiseRejectedResult | undefined
        toastErr('标记通过失败', first?.reason)
      }
    } catch (e) {
      toastErr('标记通过失败', e)
    } finally {
      setBusy(false)
    }
  }

  const runContinue = async (steps: NextStep[]) => {
    if (demo) {
      app.toast('演示模式：未调用后端', {
        tone: 'info',
        detail: `将继续生产：${steps.map((s) => s.text).join(' → ')}`,
        scope: '演示数据不落盘',
      })
      return
    }
    const targetSegs = epSegments.filter((s) => s.status !== 'done')
    if (!targetSegs.length) {
      app.toast('所选段已完成', { tone: 'info', detail: '没有待推进的段；可前往成片与运行中心' })
      return
    }
    setBusy(true)
    try {
      const res = await continueProduction(pid, {
        segment_ids: targetSegs.map((s) => s.id),
        segments: targetSegs.map((s) => s.code),
        confirm: true,
      })
      if (res.done) {
        app.toast('继续生产：所选段已完成', {
          tone: 'success',
          detail: res.message ?? '可前往成片与运行中心',
        })
      } else {
        app.toast(`已受理继续生产：${stageName(res.stage)}`, {
          tone: 'success',
          detail: `${res.message ?? `${res.job_ids?.length ?? 0} 个任务已入队`}${res.prompts_compiled ? ` · 自动编译提示词 ${res.prompts_compiled} 段` : ''} · 旧版保留`,
          scope: `${res.run_id ? `run ${res.run_id} · ` : ''}逐阶段推进（资产→关键帧→视频），完成后可再次继续`,
        })
      }
      await refreshJobs()
      await app.refreshQueue()
      await load()
    } catch (e) {
      const err = isApiError(e) ? e : new ApiError('E_UNKNOWN', errorText(e))
      if (err.code === 'E_VALIDATION') {
        app.toast('继续生产未提交', {
          tone: 'warn',
          detail: `${err.message}${err.fix ? ` · ${err.fix}` : ''}`,
        })
      } else {
        toastErr('继续生产失败（未提交）', e)
      }
    } finally {
      setBusy(false)
    }
  }

  const handleAction = (seg: SegmentView, action: SegAction) => {
    switch (action) {
      case 'select_keyframe':
        navigate(`/p/${pid}/assets?seg=${seg.idx}&ep=${seg.ep}`)
        break
      case 'combo':
        navigate(`/p/${pid}/combo?scope=seg&seg=${seg.idx}&ep=${seg.ep}`)
        break
      case 'detail':
        setActiveId(seg.id)
        setInspectorOpen(true)
        break
      case 'cancel':
        void cancelSeg(seg)
        break
      case 'rerun':
      case 'retry':
      case 'generate':
        void runSegmentAction(seg, action)
        break
      default:
        break
    }
  }

  const openComboForSeg = (seg: SegmentView) => {
    navigate(`/p/${pid}/combo?scope=seg&seg=${seg.idx}&ep=${seg.ep}`)
  }

  const toggleSelect = (id: string) => {
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const toggleAll = () => {
    const ids = filtered.map((s) => s.id)
    const all = ids.length > 0 && ids.every((id) => selected.has(id))
    setSelected((prev) => {
      const next = new Set(prev)
      if (all) ids.forEach((id) => next.delete(id))
      else ids.forEach((id) => next.add(id))
      return next
    })
  }

  const selectedSegs = useMemo(() => epSegments.filter((s) => selected.has(s.id)), [epSegments, selected])
  const selectedIdSet = useMemo(() => new Set(selectedSegs.map((s) => s.id)), [selectedSegs])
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
  const selectedMissingCount = useMemo(
    () => selectedSegs.filter((s) => !s.selected?.clip_id).length,
    [selectedSegs],
  )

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

  /** 批量编译提示词：有缺失→补齐并复用已有选中版本；全部已有→强制重编（新版本，旧版保留）。 */
  const batchCompile = async () => {
    if (!selectedSegs.length || busy) return
    const targets = selectedSegs
    const codes = targets.map((s) => s.code).join('、')
    if (demo) {
      app.toast('演示模式：未调用后端', {
        tone: 'info',
        detail: `将编译 ${targets.length} 段提示词（缺失补齐；全部已有则强制重编）：${codes}`,
        scope: '演示数据不落盘',
      })
      return
    }
    const allHavePrompt = targets.every((s) => s.selected?.prompt_version != null)
    const force = allHavePrompt
    if (force && targets.some((s) => Boolean(s.selected?.clip_id))) {
      if (
        !window.confirm(
          `选中的 ${targets.length} 段均已有提示词，且部分已有已选视频；将强制重编提示词（新版本自动选中），相关视频/成片会标记为待重跑（旧版保留）。\n\n${codes}\n\n继续？`,
        )
      )
        return
    }
    setBusy(true)
    try {
      const res = await compilePrompts(pid, {
        segs: targets.map((s) => ({ ep: s.ep, seg: s.idx })),
        force,
      })
      const items = res.items ?? []
      const fresh = items.filter((i) => !i.reused).length
      const reused = items.filter((i) => i.reused).length
      const lintErr = items.filter((i) => (i.lint?.errors?.length ?? 0) > 0).length
      const staleN = Number((res as { stale_segments?: number }).stale_segments ?? 0)
      app.toast(force ? `批量强制重编提示词：${items.length} 段` : `批量编译提示词：${items.length} 段`, {
        tone: lintErr ? 'warn' : 'success',
        detail: `${force ? '强制重编' : '缺失补齐'} · 新编译 ${fresh} · 复用 ${reused} · lint 错误 ${lintErr}${staleN ? ` · ${staleN} 段旧视频标待重跑` : ''}；旧版保留`,
        scope: codes,
      })
      await load()
    } catch (e) {
      const err = isApiError(e) ? e : new ApiError('E_UNKNOWN', errorText(e))
      if (err.code === 'E_VALIDATION') {
        app.toast('批量编译提示词失败', { tone: 'warn', detail: `${err.message}${err.fix ? ` · ${err.fix}` : ''}` })
      } else {
        toastErr('批量编译提示词失败', e)
      }
    } finally {
      setBusy(false)
    }
  }

  /** 批量生成缺失：缺关键帧的段先出关键帧；已有首帧但缺视频的段直接出视频。 */
  const runBatchGenerate = async (missingKf: SegmentView[], missingVideo: SegmentView[]) => {
    if (demo) {
      app.toast('演示模式：未调用后端', {
        tone: 'info',
        detail: `将生成缺失：关键帧 ${missingKf.length} 段 / 视频 ${missingVideo.length} 段（旧版保留）`,
        scope: '演示数据不落盘',
      })
      return
    }
    setBusy(true)
    let kfEnqueued = 0
    try {
      const notes: string[] = []
      if (missingKf.length) {
        const body: Parameters<typeof generateKeyframes>[1] & { segment_ids: string[] } = {
          segment_ids: missingKf.map((s) => s.id),
          segs: missingKf.map((s) => ({ ep: s.ep, seg: s.idx })),
          confirm: true,
        }
        const res = await generateKeyframes(pid, body)
        kfEnqueued = res.job_ids?.length ?? 0
        notes.push(`关键帧 ${missingKf.length} 段（${kfEnqueued} 任务）`)
      }
      if (missingVideo.length) {
        const needPrompt = missingVideo.filter((s) => s.selected?.prompt_version == null)
        if (needPrompt.length) {
          const cres = await compilePrompts(pid, {
            segs: needPrompt.map((s) => ({ ep: s.ep, seg: s.idx })),
            force: false,
          })
          const compiled = (cres.items ?? []).filter((i) => !i.reused).length
          notes.push(`自动编译提示词 ${compiled} 段`)
        }
        const res = await generateVideo(pid, {
          segment_ids: missingVideo.map((s) => s.id),
          segments: missingVideo.map((s) => s.code),
          mode: 'continue',
          confirm: true,
        })
        notes.push(`视频 ${missingVideo.length} 段（${res.job_ids?.length ?? 0} 任务）`)
      }
      app.toast('已受理：批量生成缺失', {
        tone: 'success',
        detail: `${notes.join(' · ')}${missingKf.length && !missingVideo.length ? ' · 关键帧完成后可再次生成视频（或点「继续生产」）' : ''} · 旧版保留`,
        scope: missingKf.length && missingVideo.length ? '关键帧/视频分组并行入队；单卡串行' : undefined,
      })
      await refreshJobs()
      await app.refreshQueue()
      await load()
    } catch (e) {
      const err = isApiError(e) ? e : new ApiError('E_UNKNOWN', errorText(e))
      const partial = kfEnqueued > 0 ? `关键帧 ${missingKf.length} 段已入队（${kfEnqueued} 任务）；` : ''
      if (err.code === 'E_VALIDATION') {
        app.toast('批量生成缺失未提交', {
          tone: 'warn',
          detail: `${partial}${err.message}${err.fix ? ` · ${err.fix}` : ''}。可先「批量编译提示词」或到资产页补齐参考图/首帧。`,
        })
      } else {
        toastErr(`${partial ? '部分已入队，其余' : ''}批量生成缺失失败（未提交）`, e)
      }
      if (kfEnqueued > 0) {
        await refreshJobs()
        await app.refreshQueue()
        await load()
      }
    } finally {
      setBusy(false)
    }
  }

  const batchGenerate = async () => {
    if (!selectedSegs.length || busy) return
    if (demo) {
      app.toast('演示模式：未调用后端', {
        tone: 'info',
        detail: `将为选中 ${selectedSegs.length} 段生成缺失的关键帧/视频（旧版保留）`,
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
    const idle = selectedSegs.filter((s) => !activeIds.has(s.id) && !s.selected?.clip_id)
    const missingKf = idle.filter((s) => !s.selected?.keyframe_id)
    const missingVideo = idle.filter((s) => Boolean(s.selected?.keyframe_id))
    const skippedActive = selectedSegs.length - idle.length
    if (!missingKf.length && !missingVideo.length) {
      app.toast('所选段没有缺失视频', {
        tone: 'info',
        detail: `${skippedActive ? `有 ${skippedActive} 段已有视频或正在排队/运行，已跳过；` : ''}可用「重跑视频」生成新版本，或先「批量编译提示词」。`,
      })
      return
    }
    if (missingKf.length + missingVideo.length > AUTO_CONFIRM_MAX_SEGS) {
      setConfirm({ kind: 'generate', segs: selectedSegs, missingKf, missingVideo })
      return
    }
    await runBatchGenerate(missingKf, missingVideo)
  }

  const runBatchCancel = async (targets: Job[]) => {
    if (!targets.length) return
    if (demo) {
      app.toast('演示模式：未调用后端', {
        tone: 'info',
        detail: `将取消 ${targets.length} 个排队/运行中任务（旧版保留）`,
        scope: '演示数据不落盘',
      })
      return
    }
    setBusy(true)
    try {
      const res = await cancelJobsBatch(
        targets.map((j) => j.id),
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
      await load()
    } catch (e) {
      toastErr('批量取消任务失败', e)
    } finally {
      setBusy(false)
    }
  }

  const batchCancel = async () => {
    if (!selectedSegs.length || busy) return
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
    const targets = fresh.filter(
      (j) => j.target_type === 'segment' && ids.has(String(j.target_id)) && ACTIVE_JOB_STATUSES.includes(j.status),
    )
    if (!targets.length) {
      app.toast('没有可取消的任务', {
        tone: 'info',
        detail: `选中 ${selectedSegs.length} 段当前没有排队/提交中/运行中的任务（可能已完成或尚未提交）`,
      })
      await refreshJobs()
      return
    }
    setConfirm({ kind: 'cancel', segs: selectedSegs, jobs: targets })
  }

  const runBatchRetry = async (targets: Job[]) => {
    if (!targets.length) return
    if (demo) {
      app.toast('演示模式：未调用后端', {
        tone: 'info',
        detail: `将重试 ${targets.length} 个失败/中断任务（新 job；旧任务保留）`,
        scope: '演示数据不落盘',
      })
      return
    }
    setBusy(true)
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
      await load()
    } catch (e) {
      toastErr('批量重试失败', e)
    } finally {
      setBusy(false)
    }
  }

  const batchRetry = async () => {
    if (!selectedSegs.length || busy) return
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
    if (targets.length > AUTO_CONFIRM_MAX_SEGS) {
      setConfirm({ kind: 'retry', segs: selectedSegs, jobs: targets })
      return
    }
    await runBatchRetry(targets)
  }

  const batchRerun = () => {
    if (!selectedSegs.length) return
    const needsConfirm = selectedSegs.length > AUTO_CONFIRM_MAX_SEGS || selectedSegs.some((s) => s.status === 'done')
    if (needsConfirm) setConfirm({ kind: 'rerun', segs: selectedSegs })
    else void submitBatchVideo(selectedSegs)
  }

  const batchCombo = () => {
    if (!selectedSegs.length) return
    if (selectedSegs.length === 1) {
      const s = selectedSegs[0]
      navigate(`/p/${pid}/combo?scope=seg&seg=${s.idx}&ep=${s.ep}`)
      return
    }
    const first = [...selectedSegs].sort((a, b) => a.ep - b.ep || a.idx - b.idx)[0]
    navigate(`/p/${pid}/combo?scope=from&from=${first.idx}&ep=${first.ep}`)
    app.toast('已按起段作用域打开 Combo Studio', {
      tone: 'info',
      detail: `多选 ${selectedSegs.length} 段：使用「从 ${first.code} 起」作用域（含之后段）`,
    })
  }

  const batchApprove = () => {
    if (!selectedSegs.length) return
    if (selectedSegs.length > AUTO_CONFIRM_MAX_SEGS) setConfirm({ kind: 'approve', segs: selectedSegs })
    else void markApproved(selectedSegs)
  }

  const batchDeleteSegs = async () => {
    if (!selectedSegs.length || busy) return
    if (!window.confirm(`批量删除选中的 ${selectedSegs.length} 个段？\n\n${selectedSegs.map((s) => s.code).join('、')}\n\n段记录会删除；提示词/关键帧/视频产物按后端规则保留或解绑，可在各自页面继续删除。不可恢复。`)) return
    setBusy(true)
    let ok = 0
    const errors: string[] = []
    try {
      for (const s of selectedSegs) {
        try {
          await deleteSegment(s.id, true)
          ok += 1
        } catch (e) {
          errors.push(`${s.code}: ${errorText(e)}`)
        }
      }
      app.toast(`批量删除段：成功 ${ok}，失败 ${errors.length}`, {
        tone: errors.length ? 'warn' : 'success',
        detail: errors.length ? errors.slice(0, 3).join('；') : '段记录已删除',
      })
      setSelected(new Set())
      await load()
    } finally {
      setBusy(false)
    }
  }

  const confirmAndRun = () => {
    if (!confirm) return
    const c = confirm
    setConfirm(null)
    if (c.kind === 'rerun') void submitBatchVideo(c.segs)
    else if (c.kind === 'approve') void markApproved(c.segs)
    else if (c.kind === 'continue' && c.steps) void runContinue(c.steps)
    else if (c.kind === 'generate' && c.missingKf && c.missingVideo) void runBatchGenerate(c.missingKf, c.missingVideo)
    else if (c.kind === 'cancel' && c.jobs) void runBatchCancel(c.jobs)
    else if (c.kind === 'retry' && c.jobs) void runBatchRetry(c.jobs)
  }

  /* ------------------------------------------------------------ 渲染 */
  if (loading) {
    return (
      <div className="page overview-page">
        <div className="page-head">
          <div>
            <Skeleton width={140} height={12} />
            <div style={{ height: 8 }} />
            <Skeleton width={260} height={30} />
            <div style={{ height: 8 }} />
            <Skeleton width={360} height={13} />
          </div>
          <Skeleton width={220} height={36} radius={8} />
        </div>
        <div className="overview-skeleton">
          <Skeleton height={84} radius={12} />
          <Skeleton height={130} radius={12} />
          <Skeleton height={360} radius={12} />
        </div>
      </div>
    )
  }

  if (error || !project) {
    return (
      <div className="page">
        <ErrorCard
          title="无法加载项目总览"
          error={error ?? { message: '项目数据缺失' }}
          onRetry={() => void load({ full: true })}
          actions={
            <>
              <Button size="sm" variant="ghost" icon="arrowLeft" onClick={() => navigate('/')}>
                返回项目列表
              </Button>
              {!isDemoProjectId(pid) ? (
                <Button size="sm" variant="ghost" icon="sparkles" onClick={() => navigate('/p/p_dusk_archive')}>
                  打开演示项目
                </Button>
              ) : null}
            </>
          }
        />
      </div>
    )
  }

  const finishLabel = finishStat.allVideoDone ? `${finishStat.done}/${finishStat.total}` : '—'
  const projectStatusTone = project.status === 'done' ? 'success' : project.status === 'active' ? 'info' : 'neutral'
  const summaryNote = summaryError
    ? `计划摘要不可用（${summaryError}）；阶段/待办按段表本地推导。`
    : summary?.plan_hash
      ? `计划摘要：${summary.summary?.length ?? epSegments.length} 段 · plan_hash ${String(summary.plan_hash).slice(0, 14)} · revision ${summary.revision ?? '—'}`
      : ''

  return (
    <div className="page overview-page">
      <div className="page-head overview-head">
        <div className="overview-head__main">
          <div className="eyebrow">
            <Icon name="home" size={13} /> 项目总览
            <span className="eyebrow__sep">/</span>
            {episodes > 1 ? `第 ${Math.min(ep, episodes)} 集` : '第 1 集'}
            {demo ? <Badge tone="violet" size="sm">演示</Badge> : null}
          </div>
          <h1 className="page-title">
            {project.title}
            <span className="page-title__badges">
              <Badge tone={projectStatusTone as never} dot>
                {project.status === 'done' ? '已完成' : project.status === 'active' ? '进行中' : '草稿'}
              </Badge>
              {project.content_rating === 'adult' ? <Badge tone="danger">18+</Badge> : null}
              {project.type ? <Badge tone="neutral">{project.type}</Badge> : null}
            </span>
          </h1>
          <div className="overview-meta">
            <span>
              <Icon name="sparkles" size={12} /> {styleLabel(styles, styleId)}
            </span>
            <span>
              <Icon name="shield" size={12} /> {PROFILE_LABELS[profile ?? ''] ?? profile} · {RATING_LABELS[rating ?? ''] ?? rating}
            </span>
            <span>
              <Icon name="film" size={12} /> {motionLabel(motion)}
            </span>
            <span>
              <Icon name="layers" size={12} /> {videoRecipe ? recipeLabel(recipes, videoRecipe) : '—'}
            </span>
            <span>
              <Icon name="clock" size={12} /> 更新 {fmtRelative(project.updated_at)}
            </span>
            {app.queue?.comfy?.external_busy ? (
              <span className="text-warn" title="ComfyUI 有外部任务；Worker 会等待空闲，不抢占">
                <Icon name="alertTriangle" size={12} /> ComfyUI 外部占用
              </span>
            ) : app.queue?.comfy?.own_busy ? (
              <span title="当前平台任务正在占用 ComfyUI">
                <Icon name="loader" size={12} className="spin" /> ComfyUI 平台任务运行中
              </span>
            ) : null}
          </div>
        </div>
        <div className="page-head__actions">
          <Button size="sm" variant="ghost" icon="refresh" onClick={() => void load({ full: true })} disabled={busy} title="刷新项目/段表/计划摘要">
            刷新
          </Button>
          <Button size="sm" variant="secondary" icon="sliders" onClick={() => navigate(`/p/${pid}/combo`)}>
            打开 Combo Studio
          </Button>
          <Button
            size="sm"
            variant="primary"
            icon="play"
            onClick={() => setConfirm({ kind: 'continue', segs: workSegs, steps: nextSteps, etaSeconds })}
            disabled={busy || nextSteps.length === 0 || epSegments.length === 0}
            title="按待办顺序继续生产（先失败→待选→待重跑→待生成）"
          >
            继续生产
          </Button>
        </div>
      </div>

      {demo ? (
        <DemoBanner
          title="演示项目 · 本地数据"
          description={
            <>
              「{project.title}」为本地演示数据，写操作（重跑/继续生产/标记通过）不会调用后端；可查看总览、段表、Inspector 与 Combo Studio 的完整交互。
              {pid === 'p_dusk_archive' ? ' seg04 含旧段覆盖（TURBO + Pika），可点段行「详情」或组合芯片进入 Combo Studio 演示 C01 修复/迁移。' : ''}
            </>
          }
          onRetry={() => void load({ full: true })}
          onSettings={() => navigate('/settings')}
        />
      ) : null}

      {/* 阶段条 */}
      <section className="overview-stages" aria-label="阶段进度">
        {stageStats.map((st) => {
          const pct = st.total > 0 ? Math.round((st.done / st.total) * 100) : 0
          return (
            <div key={st.stage} className={cls('stage-card', st.stale > 0 && 'has-stale', st.failed > 0 && 'has-failed')}>
              <div className="stage-card__top">
                <span className="stage-card__icon">
                  <Icon name={STAGE_ICONS[st.stage] ?? 'circle'} size={14} />
                </span>
                <span className="stage-card__label">{STAGE_LABELS[st.stage]}</span>
                <span className="stage-card__count">
                  {st.done}/{st.total}
                </span>
              </div>
              <ProgressBar value={pct} height={4} tone={st.failed > 0 ? 'danger' : st.stale > 0 ? 'stale' : st.done === st.total && st.total > 0 ? 'success' : 'accent'} />
              <div className="stage-card__foot">
                {st.failed > 0 ? <Badge tone="danger" size="sm">失败 {st.failed}</Badge> : null}
                {st.stale > 0 ? <Badge tone="stale" size="sm">待重跑 {st.stale}</Badge> : null}
                {st.running > 0 ? <Badge tone="info" size="sm">进行中 {st.running}</Badge> : null}
                {st.failed === 0 && st.stale === 0 && st.running === 0 ? (
                  <span className="muted">{st.total > 0 && st.done === st.total ? '全部完成' : st.done === 0 ? '未开始' : '进行中'}</span>
                ) : null}
              </div>
            </div>
          )
        })}
        <div className={cls('stage-card', finishStat.stale > 0 && 'has-stale')}>
          <div className="stage-card__top">
            <span className="stage-card__icon">
              <Icon name="clapper" size={14} />
            </span>
            <span className="stage-card__label">成片</span>
            <span className="stage-card__count">{finishLabel}</span>
          </div>
          <ProgressBar value={finishStat.allVideoDone ? Math.round((finishStat.done / Math.max(1, finishStat.total)) * 100) : 0} height={4} tone={finishStat.done === finishStat.total && finishStat.total > 0 ? 'success' : 'accent'} />
          <div className="stage-card__foot">
            {finishStat.stale > 0 ? <Badge tone="stale" size="sm">待重跑 {finishStat.stale}</Badge> : null}
            <span className="muted">{finishStat.allVideoDone ? (finishStat.done === finishStat.total ? '已生成' : '待生成') : '待视频完成'}</span>
          </div>
        </div>
        <div className="stage-card stage-card--delivery">
          <div className="stage-card__top">
            <span className="stage-card__icon">
              <Icon name="flag" size={14} />
            </span>
            <span className="stage-card__label">交付</span>
            <span className="stage-card__count">—</span>
          </div>
          <ProgressBar value={finishStat.allVideoDone && finishStat.done === finishStat.total && finishStat.total > 0 ? 100 : 0} height={4} tone="violet" />
          <div className="stage-card__foot">
            <span className="muted">{finishStat.allVideoDone && finishStat.done === finishStat.total && finishStat.total > 0 ? '可交付（四档 + 清单）' : '待成片完成'}</span>
          </div>
        </div>
      </section>

      {/* 下一步 + 待办 */}
      <section className="next-card">
        <div className="next-card__left">
          <div className="next-card__eyebrow">
            <Icon name="flag" size={13} /> 下一步
            {nextSteps.length > 0 ? <Badge tone="accent" size="sm">{nextSteps.length} 项</Badge> : null}
          </div>
          {epSegments.length === 0 ? (
            <div className="next-card__empty">
              <div className="next-card__empty-title">还没有段表</div>
              <div className="muted">先到「剧本与分镜」导入原文/剧本并解析段表，或让 DSH 助手生成分镜；也可以先在 Combo Studio 预设画风与组合。</div>
              <div className="next-card__empty-actions">
                <Button size="sm" variant="secondary" icon="book" onClick={() => navigate(`/p/${pid}/screenplay`)}>
                  去剧本与分镜
                </Button>
                <Button size="sm" variant="primary" icon="sliders" onClick={() => navigate(`/p/${pid}/combo`)}>
                  打开 Combo Studio
                </Button>
              </div>
            </div>
          ) : (
            <ol className="next-list">
              {nextSteps.slice(0, 4).map((step, i) => (
                <li key={step.key} className="next-item">
                  <span className="next-item__num">{i + 1}</span>
                  <span className="next-item__body">
                    <span className="next-item__text">{step.text}</span>
                    {step.detail ? <span className="next-item__detail">{step.detail}</span> : null}
                  </span>
                  {step.action !== 'none' ? (
                    <Button
                      size="sm"
                      variant={i === 0 ? 'secondary' : 'ghost'}
                      icon={step.icon}
                      onClick={() => {
                        if (step.action === 'finish') navigate(`/p/${pid}/finish`)
                        else if (step.action === 'open_combo') navigate(`/p/${pid}/combo`)
                        else if (step.seg) handleAction(step.seg, step.action === 'select_keyframe' ? 'select_keyframe' : step.action === 'retry' ? 'retry' : step.action === 'rerun' ? 'rerun' : 'generate')
                      }}
                    >
                      {step.action === 'retry' ? '重试' : step.action === 'select_keyframe' ? '去选' : step.action === 'rerun' ? '重跑' : step.action === 'generate' ? '生成' : '去成片'}
                    </Button>
                  ) : null}
                </li>
              ))}
            </ol>
          )}
        </div>
        <div className="next-card__right">
          <div className="todo-head">
            <span className="todo-head__title">待办</span>
            {etaSeconds > 0 ? (
              <span className="todo-head__eta">
                <Icon name="clock" size={12} /> 预计 {fmtEta(etaSeconds)}（串行估算）
              </span>
            ) : (
              <span className="muted">无待办</span>
            )}
          </div>
          <div className="todo-chips">
            <button type="button" className={cls('todo-chip', 'todo-chip--danger', filter === 'failed' && 'is-active')} onClick={() => setFilter(filter === 'failed' ? 'all' : 'failed')} disabled={failedSegs.length === 0}>
              <span className="todo-chip__n">{failedSegs.length}</span> 失败
            </button>
            <button type="button" className={cls('todo-chip', 'todo-chip--warn', filter === 'todo' && 'is-active')} onClick={() => setFilter(filter === 'todo' ? 'all' : 'todo')}>
              <span className="todo-chip__n">{needsKf.length}</span> 待生成关键帧
            </button>
            <button type="button" className={cls('todo-chip', 'todo-chip--stale', filter === 'stale' && 'is-active')} onClick={() => setFilter(filter === 'stale' ? 'all' : 'stale')} disabled={staleSegs.length === 0}>
              <span className="todo-chip__n">{staleSegs.length}</span> 待重跑
            </button>
            <button type="button" className={cls('todo-chip', 'todo-chip--info')} onClick={() => setFilter('all')}>
              <span className="todo-chip__n">{queuedSegs.length}</span> 排队/进行中
            </button>
            <button type="button" className={cls('todo-chip', 'todo-chip--neutral')} onClick={() => setFilter('todo')}>
              <span className="todo-chip__n">{pendingSegs.length}</span> 待生成
            </button>
          </div>
          <div className="todo-foot">
            {etaSeconds > 0 ? (
              <span>
                <Icon name="clock" size={12} /> 预计完成 {completionClock(etaSeconds)}（串行估算）
              </span>
            ) : (
              <span className="muted">所有段已完成；可去成片与运行中心。</span>
            )}
          </div>
        </div>
      </section>

      {/* 段表 + Inspector */}
      <div className="overview__body">
        <div className="overview__main">
          <div className="card table-card">
            <div className="table-card__head">
              <div className="table-card__title">
                <h2>
                  段表
                  <span className="table-card__sub">
                    {episodes > 1 ? `第 ${Math.min(ep, episodes)} 集` : '第 1 集'} · {epSegments.length} 段
                  </span>
                </h2>
                {summaryNote ? <div className="table-card__note">{summaryNote}</div> : null}
              </div>
              <Tabs
                variant="underline"
                ariaLabel="筛选段"
                value={filter}
                onChange={(v) => setFilter(v as FilterKey)}
                items={[
                  { key: 'all', label: '全部', count: epSegments.length },
                  {
                    key: 'todo',
                    label: '待处理',
                    count: epSegments.filter((s) => ['failed', 'needs_keyframe', 'stale', 'pending', 'queued', 'running'].includes(String(s.status))).length,
                  },
                  { key: 'stale', label: '待重跑', count: staleSegs.length },
                  { key: 'failed', label: '失败', count: failedSegs.length },
                  { key: 'done', label: '完成', count: doneSegs.length },
                ]}
              />
            </div>

            {summaryError ? (
              <InlineNote tone="warn" className="table-card__banner">
                计划摘要（/plan/summary）不可用：{summaryError}。阶段/待办按段表本地推导；组合与影响请到 Combo Studio 预览。
              </InlineNote>
            ) : null}

            {epSegments.length === 0 ? (
              <EmptyState
                icon="book"
                title="还没有段表"
                description="段表由剧本/分镜解析生成。也可以先打开 Combo Studio 预设画风与组合；或到设置检查后端连接。"
                action={
                  <Button variant="primary" icon="sliders" onClick={() => navigate(`/p/${pid}/combo`)}>
                    打开 Combo Studio
                  </Button>
                }
                secondary={
                  <Button variant="secondary" icon="book" onClick={() => navigate(`/p/${pid}/screenplay`)}>
                    去剧本与分镜
                  </Button>
                }
              />
            ) : filtered.length === 0 ? (
              <EmptyState
                compact
                icon="search"
                title="当前筛选下没有段"
                description="切换筛选条件或查看全部段。"
                action={
                  <Button size="sm" variant="secondary" onClick={() => setFilter('all')}>
                    查看全部
                  </Button>
                }
              />
            ) : (
              <SegmentTable
                segments={filtered}
                recipes={recipes}
                selected={selected}
                activeId={activeId}
                onToggle={toggleSelect}
                onToggleAll={toggleAll}
                onRowClick={(seg) => {
                  setActiveId(seg.id)
                  setInspectorOpen(true)
                }}
                onAction={handleAction}
                showEp={episodes > 1}
              />
            )}

            <div className="table-card__foot">
              <span>
                <Icon name="info" size={12} /> 点击行查看 Inspector；组合芯片打开 Combo Studio（作用域=当前段）；stale 原因随行展示。
              </span>
              <span className="muted">自动确认上限 {AUTO_CONFIRM_MAX_SEGS} 段 · 旧版保留 · 单卡串行</span>
            </div>
          </div>

          <BatchBar
            count={selectedSegs.length}
            total={epSegments.length}
            label="段"
            names={selectedSegs.map((s) => s.code).join('、')}
            onClear={() => setSelected(new Set())}
            onSelectAll={() => setSelected(new Set(epSegments.map((s) => s.id)))}
            allSelected={epSegments.length > 0 && selectedSegs.length === epSegments.length}
            someSelected={selectedSegs.length > 0}
            ariaLabel="总览批量操作"
            actions={[
              {
                key: 'generate',
                label: `批量生成缺失${selectedMissingCount ? `（${selectedMissingCount}）` : ''}`,
                icon: 'play',
                variant: 'primary',
                onClick: () => void batchGenerate(),
                disabled: busy,
                title: `缺关键帧的段先出关键帧；已有首帧但缺视频的段直接出视频；>${AUTO_CONFIRM_MAX_SEGS} 段先确认；跳过排队/运行中的段`,
              },
              {
                key: 'rerun',
                label: `重跑视频 ${selectedSegs.length} 段`,
                icon: 'refresh',
                onClick: batchRerun,
                disabled: busy,
                title: 'force=true 重跑选中段视频（旧版保留）；含已生成段或超过自动上限会确认',
              },
              {
                key: 'compile',
                label: '批量编译提示词',
                icon: 'sparkles',
                onClick: () => void batchCompile(),
                disabled: busy,
                title: '为选中段编译提示词：缺失补齐；全部已有选中版本时强制重编（新版本；旧版保留；相关视频标待重跑）',
              },
              {
                key: 'combo',
                label: '换组合',
                icon: 'sliders',
                onClick: batchCombo,
                disabled: busy,
                title: '打开 Combo Studio：单段用单段作用域，多段用起段作用域',
              },
              {
                key: 'approve',
                label: '标记通过',
                icon: 'checkCircle',
                onClick: batchApprove,
                disabled: busy,
                title: 'PATCH approved=true/status=done（清除 stale；不占 GPU）；超过自动上限会确认',
              },
              {
                key: 'cancel',
                label: `取消生成${selectedActiveJobs.length ? `（${selectedActiveJobs.length}）` : ''}`,
                icon: 'x',
                onClick: () => void batchCancel(),
                disabled: busy,
                title: '取消选中段当前排队/提交中/运行中的任务（跨阶段；需确认；旧版保留）',
              },
              {
                key: 'retry',
                label: `重试失败${selectedRetryableJobs.length ? `（${selectedRetryableJobs.length}）` : ''}`,
                icon: 'rotate',
                onClick: () => void batchRetry(),
                disabled: busy,
                title: `重试选中段 failed/interrupted 任务（新 job；>${AUTO_CONFIRM_MAX_SEGS} 个先确认；旧任务保留）`,
              },
              {
                key: 'delete',
                label: '删除选中段',
                icon: 'trash',
                variant: 'danger',
                onClick: () => void batchDeleteSegs(),
                disabled: busy,
                title: '删除选中段记录（需确认；提示词/关键帧/视频产物按后端规则保留或解绑；不可恢复）',
              },
            ]}
            hint={
              <>
                {app.queue?.comfy?.external_busy ? <Badge tone="warn" size="sm">ComfyUI 外部占用</Badge> : null}
                {selectedActiveJobs.length ? <span>选中段有 {selectedActiveJobs.length} 个排队/运行中任务可取消；</span> : null}
                {selectedRetryableJobs.length ? <span>有 {selectedRetryableJobs.length} 个失败/中断任务可重试；</span> : null}
                {selectedMissingCount ? <span>{selectedMissingCount} 段缺视频可生成；</span> : null}
                {selectedSegs.length > AUTO_CONFIRM_MAX_SEGS || selectedSegs.some((s) => s.status === 'done')
                  ? `重跑/标记超过自动上限 ${AUTO_CONFIRM_MAX_SEGS} 段或含已生成段：将弹确认`
                  : `重跑/标记 ≤${AUTO_CONFIRM_MAX_SEGS} 段：直接执行（旧版保留）`}
                {' '}· 取消/生成缺失/重试失败（&gt;3）/删除均先确认或提示。
              </>
            }
          />
        </div>

        <div className={cls('overview__inspector', inspectorOpen && 'is-open')}>
          <SegmentInspector
            seg={activeSeg}
            recipes={recipes}
            styles={styles}
            project={project}
            demo={demo}
            events={demo ? null : events}
            eventsError={demo ? null : eventsError}
            drawer
            onClose={() => setInspectorOpen(false)}
            onAction={handleAction}
            onOpenCombo={openComboForSeg}
          />
        </div>
      </div>

      {/* 批量/继续生产确认弹窗 */}
      <Modal
        open={confirm !== null}
        onClose={() => (busy ? undefined : setConfirm(null))}
        dismissible={!busy}
        size="md"
        title={
          confirm?.kind === 'rerun'
            ? `重跑 ${confirm.segs.length} 段视频？`
            : confirm?.kind === 'approve'
              ? `标记通过 ${confirm.segs.length} 段？`
              : confirm?.kind === 'generate'
                ? `批量生成缺失：${(confirm.missingKf?.length ?? 0) + (confirm.missingVideo?.length ?? 0)} 项？`
                : confirm?.kind === 'cancel'
                  ? `取消 ${confirm.jobs?.length ?? 0} 个排队/运行中任务？`
                  : confirm?.kind === 'retry'
                    ? `重试 ${confirm.jobs?.length ?? 0} 个失败/中断任务？`
                    : '继续生产 · 确认下一步'
        }
        subtitle={
          confirm?.kind === 'continue'
            ? '按待办顺序执行；旧版保留；单卡串行'
            : confirm?.kind === 'generate'
              ? `选中 ${confirm.segs.length} 段 · 缺关键帧先出关键帧，已有首帧的缺视频段直接出视频 · 旧版保留`
              : confirm?.kind === 'cancel'
                ? '取消选中段的排队/提交中/运行中任务；旧版保留'
                : confirm?.kind === 'retry'
                  ? '每个失败/中断任务新建 queued job；旧任务/旧版保留；单卡串行'
                  : `作用域：${confirm?.segs.length ? scopeLabel({ kind: 'segment', ep: confirm.segs[0].ep, seg: confirm.segs[0].idx }) : ''}${confirm && confirm.segs.length > 1 ? ` 等 ${confirm.segs.length} 段` : ''} · 旧版保留`
        }
        icon={
          confirm?.kind === 'continue' || confirm?.kind === 'generate'
            ? 'play'
            : confirm?.kind === 'approve'
              ? 'checkCircle'
              : confirm?.kind === 'cancel'
                ? 'x'
                : confirm?.kind === 'retry'
                  ? 'rotate'
                  : 'refresh'
        }
        footer={
          <div className="modal-actions modal-actions--split">
            <div className="modal-actions__hint">
              {confirm?.kind === 'rerun' && confirm.segs.length > AUTO_CONFIRM_MAX_SEGS ? (
                <span className="text-warn">
                  <Icon name="alertTriangle" size={13} /> 本次 {confirm.segs.length} 段，超过自动确认上限 {AUTO_CONFIRM_MAX_SEGS} 段
                </span>
              ) : confirm?.kind === 'rerun' && confirm.segs.some((s) => s.status === 'done') ? (
                <span className="text-warn">
                  <Icon name="alertTriangle" size={13} /> 含已生成段：重跑将产生新版本，旧版保留
                </span>
              ) : confirm?.kind === 'generate' ? (
                <span className="text-warn">
                  <Icon name="alertTriangle" size={13} /> 关键帧 {confirm.missingKf?.length ?? 0} 段 / 视频 {confirm.missingVideo?.length ?? 0} 段 · 旧版保留
                </span>
              ) : confirm?.kind === 'cancel' ? (
                <span className="text-warn">
                  <Icon name="alertTriangle" size={13} /> 排队任务立即取消；运行中任务会请求中断 ComfyUI；旧版保留
                </span>
              ) : confirm?.kind === 'retry' ? (
                <span className="text-warn">
                  <Icon name="alertTriangle" size={13} /> 将新建 {confirm.jobs?.length ?? 0} 个 queued job；旧任务保留
                </span>
              ) : (
                <span className="muted">
                  <Icon name="shield" size={12} /> 旧版保留 · 不删除任何版本
                </span>
              )}
            </div>
            <div className="modal-actions__btns">
              <Button variant="ghost" onClick={() => setConfirm(null)} disabled={busy}>
                取消
              </Button>
              <Button
                variant={confirm?.kind === 'approve' ? 'secondary' : confirm?.kind === 'cancel' ? 'danger' : 'primary'}
                icon={
                  confirm?.kind === 'continue' || confirm?.kind === 'generate'
                    ? 'play'
                    : confirm?.kind === 'approve'
                      ? 'checkCircle'
                      : confirm?.kind === 'cancel'
                        ? 'x'
                        : confirm?.kind === 'retry'
                          ? 'rotate'
                          : 'refresh'
                }
                onClick={confirmAndRun}
                loading={busy}
              >
                {confirm?.kind === 'rerun'
                  ? `重跑 ${confirm.segs.length} 段视频`
                  : confirm?.kind === 'approve'
                    ? `标记通过 ${confirm.segs.length} 段`
                    : confirm?.kind === 'generate'
                      ? `生成缺失（${(confirm.missingKf?.length ?? 0) + (confirm.missingVideo?.length ?? 0)} 项）`
                      : confirm?.kind === 'cancel'
                        ? `取消 ${confirm.jobs?.length ?? 0} 个任务`
                        : confirm?.kind === 'retry'
                          ? `重试 ${confirm.jobs?.length ?? 0} 个任务`
                          : `继续生产（${confirm?.steps?.length ?? 0} 项）`}
              </Button>
            </div>
          </div>
        }
      >
        {confirm?.kind === 'continue' ? (
          <div className="confirm-continue">
            <div className="confirm-continue__steps">
              <div className="confirm-continue__title">将按顺序执行</div>
              <ol>
                {confirm.steps?.map((s, i) => (
                  <li key={s.key}>
                    <span className="confirm-continue__num">{i + 1}</span>
                    <span>{s.text}</span>
                    {s.detail ? <span className="muted">（{s.detail}）</span> : null}
                  </li>
                ))}
              </ol>
            </div>
            <div className="confirm-continue__impact">
              <div className="confirm-continue__row">
                <span>作用域</span>
                <span>{confirm.segs.length ? `${confirm.segs.map((s) => s.code).join('、')}（${confirm.segs.length} 段）` : '成片'}</span>
              </div>
              <div className="confirm-continue__row">
                <span>预计耗时（串行，估算）</span>
                <span>{confirm.etaSeconds ? `${fmtEta(confirm.etaSeconds)} · 预计完成 ${completionClock(confirm.etaSeconds)}` : '—'}</span>
              </div>
              <div className="confirm-continue__row">
                <span>保留</span>
                <span>旧版保留；范围外段、已通过阶段不动；失败有错误码/修复建议</span>
              </div>
              {demo ? (
                <InlineNote tone="violet">演示模式：确认后仅展示交互，不会调用后端；真实环境将调用 /continue（回退 /video/generate）。</InlineNote>
              ) : null}
            </div>
          </div>
        ) : confirm?.kind === 'generate' ? (
          <div className="confirm-batch">
            <div className="confirm-batch__segs">
              {confirm.missingKf?.map((s) => (
                <span key={`kf-${s.id}`} className="confirm-batch__seg">
                  <span className="mono">{s.code}</span>
                  <span>{s.title ?? ''}</span>
                  <Badge tone="warn" size="sm">缺关键帧</Badge>
                </span>
              ))}
              {confirm.missingVideo?.map((s) => (
                <span key={`video-${s.id}`} className="confirm-batch__seg">
                  <span className="mono">{s.code}</span>
                  <span>{s.title ?? ''}</span>
                  <Badge tone="accent" size="sm">缺视频</Badge>
                </span>
              ))}
            </div>
            <div className="confirm-batch__impact">
              <div>
                <Icon name="play" size={13} /> 入队：关键帧 {confirm.missingKf?.length ?? 0} 段 / 视频 {confirm.missingVideo?.length ?? 0} 段
              </div>
              <div>
                <Icon name="shield" size={13} /> 保留：旧版关键帧/视频；范围外段不动
              </div>
              <div>
                <Icon name="info" size={13} /> 缺关键帧的段先生成关键帧；完成后可再次点「批量生成缺失」出视频（或点「继续生产」）。缺提示词的视频段会先自动编译。
              </div>
              {demo ? <InlineNote tone="violet">演示模式：确认后不会调用后端；用于展示确认阈值与影响。</InlineNote> : null}
            </div>
          </div>
        ) : confirm?.kind === 'cancel' || confirm?.kind === 'retry' ? (
          <div className="confirm-batch">
            <div className="confirm-batch__segs">
              {confirm.jobs?.map((j) => (
                <span key={j.id} className="confirm-batch__seg">
                  <span className="mono">{segCodeForJob(j)}</span>
                  <span>{jobStageLabel(j.stage)}</span>
                  <Badge tone={confirm.kind === 'cancel' ? 'warn' : 'danger'} size="sm">
                    {jobProgressLabel(j)}
                  </Badge>
                </span>
              ))}
            </div>
            <div className="confirm-batch__impact">
              {confirm.kind === 'cancel' ? (
                <div>
                  <Icon name="x" size={13} /> 取消 {confirm.jobs?.length ?? 0} 个任务：排队任务立即取消；运行中任务请求中断 ComfyUI（需等待确认）
                </div>
              ) : (
                <div>
                  <Icon name="rotate" size={13} /> 新建 {confirm.jobs?.length ?? 0} 个 queued job；旧任务/旧版保留
                </div>
              )}
              <div>
                <Icon name="shield" size={13} /> 保留：范围外段/任务；旧版视频保留
              </div>
              <div>
                <Icon name="info" size={13} /> 取消/重试只针对选中段当前的排队/提交中/运行中任务或 failed/interrupted 任务。
              </div>
              {demo ? <InlineNote tone="violet">演示模式：确认后不会调用后端；用于展示确认阈值与影响。</InlineNote> : null}
            </div>
          </div>
        ) : (
          <div className="confirm-batch">
            <div className="confirm-batch__segs">
              {confirm?.segs.map((s) => (
                <span key={s.id} className="confirm-batch__seg">
                  <span className="mono">{s.code}</span>
                  <span>{s.title ?? ''}</span>
                  <StatusBadge status={s.status} size="sm" />
                </span>
              ))}
            </div>
            <div className="confirm-batch__impact">
              <div>
                <Icon name="play" size={13} /> 重做：{confirm?.kind === 'rerun' ? `${confirm.segs.length} 段视频 + 成片` : '标记通过（不占 GPU）'}
              </div>
              <div>
                <Icon name="shield" size={13} /> 保留：其他段、关键帧、资产；旧版视频保留
              </div>
              <div>
                <Icon name="clock" size={13} /> 预计耗时：
                {confirm?.kind === 'rerun'
                  ? (() => {
                      let eta = 0
                      for (const s of confirm.segs) {
                        const r = findRecipe(recipes, s.effective?.video_recipe ?? '')
                        eta += r?.estimated_seconds ?? 420
                      }
                      return `${fmtEta(eta + 90)}（串行估算）`
                    })()
                  : '—'}
              </div>
              {demo ? <InlineNote tone="violet">演示模式：确认后不会调用后端；用于展示确认阈值与影响。</InlineNote> : null}
            </div>
          </div>
        )}
      </Modal>
    </div>
  )
}
